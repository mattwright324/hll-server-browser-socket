import net from 'node:net';
import {readFile, writeFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DEFAULT_WHOIS_TIMEOUT_MS = 15000;
const DEFAULT_HTTP_TIMEOUT_MS = 20000;
const DEFAULT_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RIPESTAT_ANNOUNCED_PREFIXES = 'https://stat.ripe.net/data/announced-prefixes/data.json';
const IPV4_CIDR_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
const INETNUM_RE = /^inetnum:\s*(\d{1,3}(?:\.\d{1,3}){3})\s*-\s*(\d{1,3}(?:\.\d{1,3}){3})/gim;

export function ipToLong(ip) {
    const parts = String(ip ?? '').trim().split('.');
    if (parts.length !== 4) return null;
    let value = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const octet = Number(part);
        if (octet > 255) return null;
        value = value * 256 + octet;
    }
    return value;
}

/** Match an IPv4 address against one range entry: "start - end" (whois inetnum) or CIDR. */
export function ipInEntry(ip, entry) {
    const text = String(entry ?? '').trim();
    if (!text) return false;
    const long = ipToLong(ip);
    if (long === null) return false;

    const dash = text.split(/\s*-\s*/);
    if (dash.length === 2) {
        const start = ipToLong(dash[0]);
        const end = ipToLong(dash[1]);
        return start !== null && end !== null && long >= start && long <= end;
    }

    const cidr = IPV4_CIDR_RE.exec(text);
    if (cidr) {
        const bits = Number(cidr[5]);
        const base = ipToLong(`${cidr[1]}.${cidr[2]}.${cidr[3]}.${cidr[4]}`);
        const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
        return ((long & mask) >>> 0) === ((base & mask) >>> 0);
    }

    return false;
}

export function ipInAnyRange(ip, entries) {
    return Array.isArray(entries) && entries.some(entry => ipInEntry(ip, entry));
}

/** Extract "start - end" ranges from whois inetnum objects. */
export function parseInetnums(output) {
    const ranges = new Set();
    for (const match of String(output ?? '').matchAll(INETNUM_RE)) {
        ranges.add(`${match[1]} - ${match[2]}`);
    }
    return [...ranges];
}

/** Minimal WHOIS (RFC 3912, port 43) client for inverse queries like "-i mnt-by MNT-GPORTAL". */
function whoisQuery(query, {host = 'whois.ripe.net', port = 43, timeoutMs = DEFAULT_WHOIS_TIMEOUT_MS, connect = net.connect} = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
        let settled = false;
        const socket = connect({host, port}, () => socket.write(`${query}\r\n`));
        let data = '';
        const finish = (error) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            if (error) rejectPromise(error);
            else resolvePromise(data);
        };
        socket.setTimeout(timeoutMs, () => finish(new Error(`whois ${host}:${port} timed out`)));
        socket.on('data', chunk => { data += chunk; });
        socket.on('close', () => finish());
        socket.on('error', finish);
    });
}

/** First "%ERROR..." line of a whois response, when the registry refused the query. */
function whoisError(output) {
    const match = /^%ERROR[^\n]*/m.exec(String(output ?? ''));
    return match ? match[0] : null;
}

/** IPv4 prefixes announced by an ASN, via RIPEStat (no API key required). */
async function fetchAsnPrefixes(asn, {fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS} = {}) {
    const response = await fetchImpl(`${RIPESTAT_ANNOUNCED_PREFIXES}?resource=AS${asn}`, {
        headers: {'User-Agent': 'hll-server-browser-socket'},
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`RIPEstat returned HTTP ${response.status} for AS${asn}`);
    const body = await response.json();
    return (body?.data?.prefixes ?? [])
        .map(prefix => String(prefix?.prefix ?? ''))
        .filter(prefix => IPV4_CIDR_RE.test(prefix));
}

const queryLabel = query => query.asn ? `AS${query.asn}` : `whois ${query.whois?.host ?? '?'}`;

async function fetchQuery(query, {whoisImpl, fetchImpl}) {
    if (query.asn) return fetchAsnPrefixes(query.asn, {fetchImpl});
    const {host, query: text} = query.whois ?? {};
    if (!host || !text) throw new Error('query has neither an asn nor a whois target');
    const output = await whoisImpl(text, {host});
    const refusal = whoisError(output);
    if (refusal) throw new Error(`whois ${host}: ${refusal}`);
    return parseInetnums(output);
}

// Registries throttle rapid repeat connections, so queries are staggered and
// retried; an empty maintainer result almost always means the query was dropped,
// so it counts as an error rather than proof that the space was revoked.
async function fetchQueryWithRetry(query, {queryRetries, staggerMs, sleep, whoisImpl, fetchImpl}) {
    let lastError = 'empty result';
    for (let attempt = 0; attempt < queryRetries; attempt++) {
        if (attempt > 0) await sleep(staggerMs);
        try {
            const ranges = await fetchQuery(query, {whoisImpl, fetchImpl});
            if (ranges.length) return {ranges, error: null};
        } catch (error) {
            lastError = error.message ?? String(error);
        }
    }
    return {ranges: [], error: `${queryLabel(query)}: ${lastError}`};
}

// An entry is only replaced when every query answered cleanly; throttled or
// empty queries merge with (or fall back to) the previous snapshot.
function mergeEntry(previous, {gsp, gspId, ranges, errors}, logger) {
    if (!ranges.length) {
        logger.warn?.(`IP range refresh for ${gspId} returned nothing; ${previous ? 'keeping previous ranges' : 'no previous ranges to keep'} (${errors.join('; ') || 'empty results'})`);
        return previous;
    }
    if (errors.length) {
        logger.warn?.(`IP range refresh for ${gspId} partially failed; merged with previous ranges (${errors.join('; ')})`);
        return {gsp, gspId, ranges: [...new Set([...(previous?.ranges ?? []), ...ranges])]};
    }
    return {gsp, gspId, ranges};
}

/**
 * Cached GSP IP-range table refreshed from registries (whois inetnums per GSP
 * maintainer + RIPEstat ASN announcements) and persisted to disk, so restarts
 * and registry outages degrade to the last good snapshot.
 * Config (gsp-hosts.json "ipRanges"): [{gsp, gspId, queries: [{whois: {host, query}} | {asn}]}]
 */
export function createRangeCache({
    path = resolve(__dirname, 'range-cache.json'),
    logger = console,
    ttlMs = DEFAULT_REFRESH_INTERVAL_MS,
    fetchImpl,
    whoisImpl = whoisQuery,
    staggerMs = 750,
    queryRetries = 2,
    sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms)),
    now = Date.now,
} = {}) {
    let entries = [];
    let fetchedAt = 0;

    async function load() {
        try {
            const cache = JSON.parse(await readFile(path, 'utf8'));
            if (Array.isArray(cache.entries)) entries = cache.entries;
            fetchedAt = Number(cache.fetchedAt) || 0;
            logger.info?.(`Loaded IP range cache: ${entries.length} GSP entr(ies), fetched ${new Date(fetchedAt).toISOString()}`);
            return entries;
        } catch {
            logger.debug?.(`No usable IP range cache at ${path}; starting empty`);
            return [];
        }
    }

    function match(ip) {
        for (const entry of entries) {
            if (ipInAnyRange(ip, entry.ranges)) {
                return {gsp: entry.gsp, gspId: entry.gspId, source: 'ip-range'};
            }
        }
        return null;
    }

    function isStale(nowMs = now()) {
        return !fetchedAt || nowMs - fetchedAt > ttlMs;
    }

    async function refresh(ipRangeConfig, {force = false, nowMs = now()} = {}) {
        if (!force && !isStale(nowMs)) return {refreshed: false, entries: entries.length};

        const byId = new Map(entries.map(entry => [entry.gspId, entry]));
        const next = [];
        for (const item of ipRangeConfig ?? []) {
            const gspId = item.gspId ?? item.gsp;
            if (!gspId) continue;
            const ranges = new Set();
            const errors = [];
            for (const query of item.queries ?? []) {
                const result = await fetchQueryWithRetry(query, {queryRetries, staggerMs, sleep, whoisImpl, fetchImpl});
                for (const range of result.ranges) ranges.add(range);
                if (result.error) errors.push(result.error);
                await sleep(staggerMs);
            }
            const merged = mergeEntry(byId.get(gspId), {gsp: item.gsp ?? gspId, gspId, ranges: [...ranges], errors}, logger);
            if (merged) next.push(merged);
        }

        entries = next;
        fetchedAt = nowMs;
        try {
            await writeFile(path, JSON.stringify({fetchedAt, entries}, null, 2));
            logger.info?.(`IP range cache refreshed: ${entries.map(e => `${e.gspId}=${e.ranges.length}`).join(', ')}`);
        } catch (error) {
            logger.warn?.(`Failed to persist IP range cache: ${error.message ?? error}`);
        }
        return {refreshed: true, entries: entries.length};
    }

    return {load, match, refresh, isStale, get entries() { return entries; }, get fetchedAt() { return fetchedAt; }};
}

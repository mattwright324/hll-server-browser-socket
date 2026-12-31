import dns from 'node:dns';
import {readFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import moment from 'moment';

const __dirname = dirname(fileURLToPath(import.meta.url));

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isIPv4(value) {
    const match = IPV4_RE.exec(String(value ?? '').trim());
    return Boolean(match) && match.slice(1).every(octet => Number(octet) <= 255);
}

function normalizePtr(ptr) {
    return String(ptr ?? '').trim().replace(/\.$/, '').toLowerCase();
}

function zoneMatches(normalizedPtr, zone) {
    const zoneName = String(zone ?? '').trim().replace(/\.$/, '').toLowerCase();
    if (!zoneName) return false;
    return normalizedPtr === zoneName || normalizedPtr.endsWith(`.${zoneName}`);
}

function ruleActive(rule, nowMs) {
    if (!rule.until) return true;
    const until = moment.utc(rule.until, 'YYYY-MM-DD');
    return until.isValid() && nowMs <= until.valueOf() + 86399999;
}

/** Classify a PTR record into {gsp, gspId, provider}; GSP zones beat provider hints, expired rules are ignored. */
export function classifyPtr(ptr, config, nowMs = Date.now()) {
    const normalized = normalizePtr(ptr);
    if (!normalized) return null;

    for (const rule of config?.gspZones ?? []) {
        if (ruleActive(rule, nowMs) && zoneMatches(normalized, rule.zone)) {
            return {gsp: rule.gsp, gspId: rule.gspId ?? rule.gsp, provider: null};
        }
    }

    for (const rule of config?.providerZones ?? []) {
        if (!ruleActive(rule, nowMs)) continue;
        const {suffix, pattern} = rule.match ?? {};
        let matched = false;
        if (suffix) matched = zoneMatches(normalized, suffix);
        if (!matched && pattern) matched = new RegExp(pattern, 'i').test(normalized);
        if (matched) return {gsp: null, gspId: null, provider: rule.provider};
    }

    return null;
}

const NEGATIVE_DNS_CODES = new Set(['ENOTFOUND', 'ENODATA', 'ECONNECTION']);

/** Cached PTR resolver: positive/negative TTLs, deduplicated lookups, transient failures not cached. */
export function createHostResolver({
    lookupPtr,
    logger = console,
    ptrTtlMs = moment.duration(7, 'days').asMilliseconds(),
    negativeTtlMs = moment.duration(1, 'day').asMilliseconds(),
    now = Date.now,
} = {}) {
    if (typeof lookupPtr !== 'function') {
        throw new Error('createHostResolver requires a lookupPtr(ip) => Promise<string|null|throw> function');
    }

    const positiveCache = new Map(); // ip -> {ptr, expiresAt}
    const negativeCache = new Map(); // ip -> expiresAt
    const inFlight = new Map();      // ip -> Promise<string|null>

    async function lookupOne(ip) {
        try {
            const ptr = await lookupPtr(ip);
            if (ptr) {
                positiveCache.set(ip, {ptr: normalizePtr(ptr), expiresAt: now() + ptrTtlMs});
                negativeCache.delete(ip);
                return normalizePtr(ptr);
            }
            negativeCache.set(ip, now() + negativeTtlMs);
            positiveCache.delete(ip);
            return null;
        } finally {
            inFlight.delete(ip);
        }
    }

    return {
        async getPtr(ip) {
            if (!isIPv4(ip)) return null;
            const timestamp = now();
            const positive = positiveCache.get(ip);
            if (positive && positive.expiresAt > timestamp) return positive.ptr;
            positiveCache.delete(ip);
            const negativeExpiry = negativeCache.get(ip);
            if (negativeExpiry !== undefined && negativeExpiry > timestamp) return null;
            negativeCache.delete(ip);

            let pending = inFlight.get(ip);
            if (!pending) {
                pending = lookupOne(ip).catch(error => {
                    logger.warnRateLimited?.('host-ptr-lookup', `PTR lookup failed for ${ip}: ${error?.message ?? error}`);
                    return null;
                });
                inFlight.set(ip, pending);
            }
            return pending;
        },
        clearCache() {
            positiveCache.clear();
            negativeCache.clear();
        },
        stats() {
            return {cached: positiveCache.size, negative: negativeCache.size, inFlight: inFlight.size};
        },
    };
}

const defaultResolver = new dns.promises.Resolver();
defaultResolver.setServers(['8.8.8.8', '1.1.1.1']);

/** Resolve a single IPv4 PTR record; resolves null on no-record answers, throws on transport failures. */
export async function dnsLookupPtr(ip, {resolver = defaultResolver, timeoutMs = 4000} = {}) {
    const reversed = `${ip.split('.').reverse().join('.')}.in-addr.arpa`;
    const query = resolver.resolve(reversed, 'PTR');
    query.catch(() => { /* swallow late rejections if the timeout race is won */ });
    let timer;
    try {
        const records = await Promise.race([
            query,
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    query.removeAllListeners?.();
                    reject(Object.assign(new Error(`PTR lookup timed out after ${timeoutMs}ms`), {code: 'ETIMEOUT'}));
                }, timeoutMs);
            }),
        ]);
        return records?.[0] ?? null;
    } catch (error) {
        if (NEGATIVE_DNS_CODES.has(error?.code)) return null;
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Attach record.host = {ptr, gsp, gspId, provider, source} to records without one.
 * IPs resolve once per set with bounded concurrency and an overall budget; unresolved
 * records ship without host and are retried on a later poll.
 */
export async function enrichServersWithHost({servers, resolver, config, ranges, logger = console, concurrency = 20, budgetMs = 10000, now = Date.now} = {}) {
    const records = (servers ?? []).filter(record => record && typeof record === 'object' && !record.host);
    if (!records.length) return {resolved: 0, skipped: 0};

    const deadline = now() + budgetMs;
    const ipsByQuery = new Map();
    const pendingIps = [];
    for (const record of records) {
        const [ip] = String(record.query ?? '').split(':');
        if (!isIPv4(ip)) continue;
        if (!ipsByQuery.has(ip)) {
            ipsByQuery.set(ip, []);
            pendingIps.push(ip);
        }
        ipsByQuery.get(ip).push(record);
    }

    let resolved = 0;
    let index = 0;
    async function worker() {
        while (index < pendingIps.length && now() < deadline) {
            const ip = pendingIps[index++];
            const ptr = await resolver.getPtr(ip);
            const classification = classifyPtr(ptr, config);
            // Evidence priority: GSP-owned PTR zones > GSP IP ranges > datacenter-only PTR.
            const rangeMatch = classification?.gsp ? null : (ranges?.(ip) ?? null);
            const gsp = classification?.gsp ?? rangeMatch?.gsp ?? null;
            const gspId = classification?.gspId ?? rangeMatch?.gspId ?? null;
            const provider = classification?.provider ?? null;
            for (const record of ipsByQuery.get(ip)) {
                record.host = {
                    ptr: ptr ?? null,
                    gsp,
                    gspId,
                    provider,
                    source: classification?.gsp ? 'rdns' : gsp ? 'ip-range' : provider ? 'provider' : null,
                };
            }
            resolved++;
        }
    }
    await Promise.all(Array.from({length: Math.min(concurrency, pendingIps.length)}, worker));

    const skipped = records.length - resolved;
    if (skipped > 0) {
        logger.debug?.(`Host enrichment deferred ${skipped} record(s) (budget ${budgetMs}ms); will retry next poll`);
    }
    return {resolved, skipped};
}

export async function loadHostConfig(path = resolve(__dirname, 'gsp-hosts.json')) {
    const raw = await readFile(path, 'utf8');
    const config = JSON.parse(raw);
    if (!Array.isArray(config.gspZones) || !Array.isArray(config.providerZones)) {
        throw new Error(`Invalid host config at ${path}: expected gspZones[] and providerZones[]`);
    }
    return config;
}

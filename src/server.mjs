'use strict';

import express from 'express';
import http from 'http';
import fs from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import moment from 'moment';
import pg from 'pg';
import {Server} from 'socket.io';
import {
    queryMasterServer,
    REGIONS,
    queryGameServerInfo,
    queryGameServerPlayer,
    queryGameServerRules,
} from 'steam-server-query';
import NodeCache from 'node-cache';
import {decodeGs} from './gs-decoder.mjs';
import {createLogger, errorDetails} from './logger.mjs';
import {pollServerAddresses} from './server-poller.mjs';
import {createHostResolver, dnsLookupPtr, enrichServersWithHost, loadHostConfig} from './gsp/host-lookup.mjs';
import {createRangeCache} from './gsp/host-ranges.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const logger = createLogger();
const app = express();
const server = http.createServer(app);
const port = process.env.PORT || 3000;
const pollIntervalMs = process.env.POLL_INTERVAL_MS || 30000;
const serverListIntervalMs = process.env.SERVER_LIST_INTERVAL_MS || 600000;

const dbConfig = {
    host: process.env.PG_HOST,
    port: process.env.PG_PORT,
    database: process.env.PG_DBNAME,
    user: process.env.PG_USER,
    password: process.env.PG_PASS,
};
const dbConfigured = Boolean(
    dbConfig.host && dbConfig.port && dbConfig.database && dbConfig.user && dbConfig.password && process.env.PG_SCHEMA
);
let pgClient;
let dbConnected = false;

async function connect() {
    if (!dbConfigured) {
        logger.debug('Database not configured');
        return;
    }

    const pool = new pg.Pool(dbConfig);
    pool.on('error', error => logger.error('Unexpected PostgreSQL pool error', error));

    try {
        await pool.query('SELECT 1');
        pgClient = pool;
        logger.info('Connected to PostgreSQL');
        dbConnected = true;
    } catch (error) {
        logger.warn(`Unable to connect to PostgreSQL: ${errorDetails(error)}`);
        await pool.end();
    }
}
await connect();

app.get('/', (req, res) => {
    res.sendFile(resolve(__dirname, '..', 'public', 'index.html'));
});

const io = new Server(server, {
    cors: {
        origin: ["http://localhost:4000", "https://mattw.io"],
        methods: ["GET", "POST"],
        allowedHeaders: ["Origin", "X-Requested-With", "Content-Type", "Accept"],
    }
});

const masterTTL = moment.duration(3, 'days').asSeconds();
const checkperiod = moment.duration(1, 'minute').asSeconds();
const union = arrays => [...new Set(arrays.flat())];

function quoteIdentifier(identifier) {
    return `"${identifier.replaceAll('"', '""')}"`;
}

function base64ToHex(base64) {
    try {
        const raw = atob(base64);
        let result = '';
        for (let i = 0; i < raw.length; i++) {
            const hex = raw.charCodeAt(i).toString(16);
            result += (hex.length === 2 ? hex : '0' + hex);
        }
        return result.toUpperCase();
    } catch (e) {
        return "Err: " + base64
    }
}

const masterCache = new NodeCache({stdTTL: masterTTL, checkperiod: checkperiod});
masterCache.set("live_servers", []);
masterCache.set("pte_servers", []);
masterCache.set("wdev1_servers", []);
masterCache.set("wdev2_servers", []);

const expectedGameIds = new Set()

function steamApiServerQuery() {
    logger.info('Updating Steam API server lists');

    function queryServersForAppId(appid, cacheKey) {
        expectedGameIds.add(appid)

        const key = process.env.STEAM_API_KEY;
        const url = `https://api.steampowered.com/IGameServersService/GetServerList/v1/?key=${key}&filter=appid\\${appid}&limit=10000`;

        fetch(url).then(res => res.json()).then(json => {
            const servers = (json?.response?.servers || []).flatMap(server => server.addr)
            const filtered = union([servers])

            logger.info(`${cacheKey}/${appid} server list update [${filtered.length} servers (${servers.length} returned, ${servers.length - filtered.length} duplicates)]`);

            masterCache.set(cacheKey, filtered)
        }).catch(error => {
            logger.warn(`Failed to query Steam API server list for app ${appid}: ${errorDetails(error, [key])}`);
        })
    }

    queryServersForAppId(686810, "live_servers")
    queryServersForAppId(1504860, "pte_servers")
    queryServersForAppId(3079210, "wdev1_servers")
    queryServersForAppId(3132680, "wdev2_servers")
}

function masterServerQuery() {
    logger.info('Updating master server lists');

    function queryServersForAppId(appid, cacheKey) {
        expectedGameIds.add(appid)

        queryMasterServer(
            // hl2master.steampowered.com:27011 - specifying specific ip my local called. for some reason whatever server deployed
            // was calling would return thousands of duplicate ips and only half of the actual server list
            '208.64.200.65:27011',
            REGIONS.ALL,
            {appid: appid},
            30000,
            10000
        ).then(servers => {
            const filtered = union([servers])

            logger.info(`${cacheKey}/${appid} server list update [${filtered.length} servers (${servers.length} returned, ${servers.length - filtered.length} duplicates)]`);

            masterCache.set(cacheKey, filtered)
        }).catch(error => {
            logger.warn(`Failed to query master server list for app ${appid}: ${errorDetails(error)}`);
        });
    }

    queryServersForAppId(686810, "live_servers")
    queryServersForAppId(1504860, "pte_servers")
    queryServersForAppId(3079210, "wdev1_servers")
    queryServersForAppId(3132680, "wdev2_servers")
}

if (process.env.SERVER_LIST_METHOD === "webapi") {
    setInterval(steamApiServerQuery, serverListIntervalMs)
    steamApiServerQuery()
} else if (process.env.SERVER_LIST_METHOD === "msqp") {
    setInterval(masterServerQuery, serverListIntervalMs)
    masterServerQuery()
} else {
    logger.warn(`SERVER_LIST_METHOD is missing or unrecognized (${process.env.SERVER_LIST_METHOD || 'unset'}); server discovery is disabled`);
}

const serverTTL = moment.duration(3, 'days');
const serverTTLSec = serverTTL.asSeconds();
const infoCache = new NodeCache({stdTTL: serverTTLSec, checkperiod: checkperiod});
const rulesCache = new NodeCache({stdTTL: serverTTLSec, checkperiod: checkperiod});
const playerTTL = moment.duration(3.5, 'minutes').asSeconds();
const playerCache = new NodeCache({stdTTL: playerTTL, checkperiod: checkperiod});
const playerFailedCache = new NodeCache({
    stdTTL: serverTTLSec,
    checkperiod: checkperiod
});
const mapCache = new NodeCache({stdTTL: serverTTLSec, checkperiod: checkperiod});

const known_maps = []
await fs.readFile(resolve(__dirname, 'known_maps.txt')).then((data) => {
    data.toString().split(/\r?\n/).forEach(line => {
        line = line.trim()
        if (line && !line.startsWith('#')) {
            known_maps.push(line)
        }
    })
}).catch(function (error) {
    logger.error(`Failed to load known maps from ${resolve(__dirname, 'known_maps.txt')}`, error);
})
logger.info(`Loaded ${known_maps.length} known maps`);

let hostConfig;
const hostResolver = createHostResolver({lookupPtr: ip => dnsLookupPtr(ip), logger});
const rangeCache = createRangeCache({logger});
try {
    hostConfig = await loadHostConfig();
    logger.info(`Loaded host config: ${hostConfig.gspZones.length} GSP zone(s), ${hostConfig.providerZones.length} provider zone(s), ${(hostConfig.ipRanges ?? []).length} IP range quer(ies)`);
} catch (error) {
    logger.warn(`Failed to load gsp-hosts.json; rDNS host enrichment disabled: ${errorDetails(error)}`);
}
await rangeCache.load();

// GSP IP ranges stay dynamic: refresh from registries on startup when stale, then daily.
const RANGE_REFRESH_INTERVAL_MS = (Number(process.env.RANGE_REFRESH_HOURS) || 24) * 60 * 60 * 1000;
async function refreshIpRanges() {
    try {
        await rangeCache.refresh(hostConfig?.ipRanges ?? []);
    } catch (error) {
        logger.warn(`IP range refresh failed: ${errorDetails(error)}`);
    }
}
if (rangeCache.isStale()) {
    // don't block startup on registry queries; enrichment uses the cache meanwhile
    setTimeout(refreshIpRanges, 5000).unref?.();
}
setInterval(refreshIpRanges, RANGE_REFRESH_INTERVAL_MS).unref?.();

let unknown_maps = {}
let update = {
    time: new Date(),
    status: "init",
    servers: [],
    unknown_maps: unknown_maps,
}

async function saveServerState({info, strippedInfo, gsBase64}) {
    const decoded = strippedInfo.gamestate?.decoded;
    const gsBin = Buffer.from(base64ToHex(gsBase64 || ''), 'hex');
    const schema = quoteIdentifier(process.env.PG_SCHEMA);

    await pgClient.query(`insert into ${schema}.server_states (a2s_map, a2s_folder, a2s_gameid, gs_b64, gs_bin, gs_version, first_seen, first_server_name, last_seen, last_server_name)
                        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                        on conflict (a2s_map, a2s_folder, a2s_gameid, gs_b64)
                        do update set
                            last_seen = EXCLUDED.last_seen,
                            last_server_name = EXCLUDED.last_server_name`,
        [
            info.map || '',
            info.folder || '',
            Number(info.gameId ?? -1),
            gsBase64 || '',
            gsBin,
            Number(decoded?.version ?? -1),
            new Date(),
            info.name,
            new Date(),
            info.name,
        ]
    );
}

let pollInProgress = false;

async function pollServers() {
    if (pollInProgress) return;
    pollInProgress = true;
    const start = Date.now();

    try {
        const addresses = union([
            masterCache.get('live_servers') || [],
            masterCache.get('pte_servers') || [],
            masterCache.get('wdev1_servers') || [],
            masterCache.get('wdev2_servers') || [],
            infoCache.keys() || [],
        ]);
        const {failedInfo, failedPlayers, failedRules, pendingPlayerRetries, serverInfos, serverFails} = await pollServerAddresses({
            addresses,
            expectedGameIds,
            infoCache,
            rulesCache,
            playerCache,
            playerFailedCache,
            knownMaps: known_maps,
            unknownMaps: unknown_maps,
            serverTTLms: serverTTL.asMilliseconds(),
            decodeGs,
            queryGameServerInfo,
            queryGameServerPlayer,
            queryGameServerRules,
            onSaveState: dbConnected ? saveServerState : undefined,
            logger,
        });

        update = {
            time: new Date(),
            status: 'good',
            servers: serverInfos,
            failures: serverFails,
            unknown_maps,
        };

        serverInfos.forEach(info => {
            let change = mapCache.get(info.query);
            if (!mapCache.has(info.query)) {
                change = {
                    map: info.map,
                    state: 'init',
                    time: new Date(),
                };
                mapCache.set(info.query, change);
            } else if (info.map !== change.map) {
                change = {
                    map: info.map,
                    state: 'change',
                    time: new Date(),
                    had_players: info.players > 0,
                };
                mapCache.set(info.query, change);
            }

            if (change?.state === 'change' && change.had_players) {
                info.map_change = change.time;
            }

            if (playerCache.has(info.query)) {
                info.player_list = playerCache.get(info.query);
            }
            if (rulesCache.has(info.query)) {
                info.rules = rulesCache.get(info.query)?.rules || null;
            }
        });

        if (hostConfig) {
            try {
                await enrichServersWithHost({
                    servers: [...serverInfos, ...serverFails],
                    resolver: hostResolver,
                    config: hostConfig,
                    ranges: ip => rangeCache.match(ip),
                    logger,
                });
            } catch (error) {
                logger.warn(`Host enrichment failed: ${errorDetails(error)}`);
            }
        }

        const queryTimeMs = Date.now() - start;
        logger.info(
            `Poll complete: ${serverInfos.length} online, ${serverFails.length} offline; ` +
            `query failures (info=${failedInfo.length}, player attempts=${failedPlayers.length}, ` +
            `rules attempts=${failedRules.length}, player retries pending=${pendingPlayerRetries}); ` +
            `duration=${(queryTimeMs / 1000).toFixed(1)}s`
        );
        io.sockets.emit('list-update', update);
    } catch (error) {
        logger.error('Server poll failed', error);
    } finally {
        pollInProgress = false;
        setTimeout(pollServers, Math.max(pollIntervalMs - (Date.now() - start), 0));
    }
}

pollServers()

io.on('connection', (socket) => {
    logger.debug(`Socket ${socket.id} connected`);

    socket.on('disconnect', () => {
        logger.debug(`Socket ${socket.id} disconnected`);
    });

    io.to(socket.id).emit("list-update", update)
});

server.listen(port, () => {
    logger.info(`Listening on *:${port}`);
});

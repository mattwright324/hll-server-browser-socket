import {errorDetails} from './logger.mjs';

function delay(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function stripPlayers(players) {
    return players.map(player => ({name: player.name, duration: Math.ceil(player.duration)}));
}

function logDebug(logger, message) {
    if (typeof logger.debug === 'function') {
        logger.debug(message);
    } else {
        logger.log?.(message);
    }
}

export async function pollServerAddresses({
    addresses,
    expectedGameIds,
    infoCache,
    rulesCache,
    playerCache,
    playerFailedCache,
    knownMaps,
    unknownMaps,
    serverTTLms,
    decodeGs,
    queryGameServerInfo,
    queryGameServerPlayer,
    queryGameServerRules,
    onSaveState,
    queryDelayMs = 200,
    now = Date.now,
    logger = console,
}) {
    const failedInfo = [];
    const failedPlayers = [];
    const failedRules = [];
    const serverInfos = [];
    const serverFails = [];

    await Promise.all(addresses.map(async server => {
        try {
            const info = await queryGameServerInfo(server, 3, 15000 / 3);
            const gameId = Number(info?.gameId);
            if (!expectedGameIds.has(gameId)) {
                logger.warn(`Unexpected gameId for ${server}; check https://steamdb.info/app/${gameId}`);
                infoCache.del(server);
                playerCache.del(server);
                playerFailedCache.del(server);
                return;
            }

            const strippedInfo = {
                name: info?.name || "",
                map: info?.map || "",
                players: info?.players || 0,
                maxPlayers: info?.maxPlayers || 0,
                visibility: info?.visibility,
                port: info?.port,
                query: server,
                gameId,
            };

            const gsBase64 = info?.keywords?.split(",")?.find(value => value.startsWith("GS"))?.split(":")?.[1];
            if (gsBase64) {
                strippedInfo.gamestate = decodeGs(gsBase64);
            }

            if (info?.map && !knownMaps.includes(info.map)) {
                const serverKey = `query=${server} port=${strippedInfo.port} name=${strippedInfo.name}`;
                const decoded = strippedInfo.gamestate?.decoded;
                const gsKey = decoded
                    ? `gamemode=${decoded.gamemode} map=${decoded.map} timeOfDay=${decoded.timeOfDay} weather=${decoded.weather} offSide=${decoded.offensiveSide} gs_version=${decoded.version} gameId=${strippedInfo.gameId}`
                    : undefined;

                if (!Object.hasOwn(unknownMaps, info.map)) {
                    unknownMaps[info.map] = {servers: [], gsValues: []};
                }
                if (!unknownMaps[info.map].servers.includes(serverKey)) {
                    unknownMaps[info.map].servers.push(serverKey);
                }
                if (!unknownMaps[info.map].gsValues.includes(gsKey)) {
                    unknownMaps[info.map].gsValues.push(gsKey);
                }
            }

            infoCache.set(server, strippedInfo);
            if (strippedInfo.players <= 0) {
                playerCache.del(server);
                playerFailedCache.del(server);
            }

            if (onSaveState) {
                try {
                    Promise.resolve(onSaveState({info, strippedInfo, gsBase64})).catch(error => {
                        reportDatabaseWriteFailure(logger, error);
                    });
                } catch (error) {
                    reportDatabaseWriteFailure(logger, error);
                }
            }

            const followUpQueries = [
                (async () => {
                    await delay(queryDelayMs);
                    try {
                        const rules = await queryGameServerRules(server, 2, 15000 / 2);
                        rulesCache.set(server, rules);
                    } catch (error) {
                        failedRules.push(server);
                        logDebug(logger, `A2S_RULES failed for ${server} ${infoCache.get(server)?.name}: ${errorDetails(error)}`);
                    }
                })(),
            ];

            const playerFailure = playerFailedCache.get(server);
            const retryDue = !playerFailure || !Number.isFinite(playerFailure.nextAttemptAt) || now() >= playerFailure.nextAttemptAt;
            if (strippedInfo.players > 0 && retryDue) {
                followUpQueries.push((async () => {
                    await delay(queryDelayMs);
                    try {
                        const response = await queryGameServerPlayer(server, 2, 15000 / 2);
                        playerCache.set(server, stripPlayers(response.players));
                        playerFailedCache.del(server);
                    } catch (error) {
                        failedPlayers.push(server);
                        const fails = (Number.isInteger(playerFailure?.fails) ? playerFailure.fails : 0) + 1;
                        const failedAt = now();
                        const retryDelayMs = Math.min(195000, 15000 + fails * 30000);
                        playerFailedCache.set(server, {fails, nextAttemptAt: failedAt + retryDelayMs});
                        logDebug(logger,
                            `A2S_PLAYER failed for ${server} ${infoCache.get(server)?.name}: ${errorDetails(error)}; retry in ${retryDelayMs / 1000}s`
                        );
                    }
                })());
            }

            await Promise.all(followUpQueries);
            serverInfos.push(strippedInfo);
        } catch (error) {
            failedInfo.push(server);
            logDebug(logger, `A2S_INFO failed for ${server}: ${errorDetails(error)}`);
            const info = infoCache.get(server);
            serverFails.push({
                name: info?.name || "",
                map: info?.map || "",
                players: info?.players || 0,
                maxPlayers: info?.maxPlayers || 0,
                visibility: info?.visibility,
                port: info?.port,
                query: server,
                gameId: info?.gameId,
                last_success: infoCache.getTtl(server) - serverTTLms,
            });
        }
    }));

    const pendingPlayerRetries = addresses.filter(server => {
        const failure = playerFailedCache.get(server);
        return infoCache.get(server)?.players > 0
            && Number.isFinite(failure?.nextAttemptAt)
            && now() < failure.nextAttemptAt;
    }).length;

    return {failedInfo, failedPlayers, failedRules, pendingPlayerRetries, serverInfos, serverFails};
}

function reportDatabaseWriteFailure(logger, error) {
    const message = `Database server-state write failed: ${errorDetails(error)}`;
    if (logger.warnRateLimited) {
        logger.warnRateLimited('database-server-state-write', message);
    } else {
        logger.warn(message);
    }
}
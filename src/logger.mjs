const LOG_LEVELS = new Map([
    ['error', 0],
    ['warn', 1],
    ['info', 2],
    ['debug', 3],
]);

export function errorDetails(error, secrets = []) {
    const message = error instanceof Error ? error.message : String(error ?? 'Unknown error');
    const code = error?.code;
    let details = code ? `${message} (code=${code})` : message;

    for (const secret of secrets) {
        if (secret) details = details.replaceAll(secret, '[REDACTED]');
    }

    return details;
}

export function createLogger({
    level = process.env.LOG_LEVEL || 'info',
    sink = console,
    now = Date.now,
    warningIntervalMs = 60000,
} = {}) {
    const threshold = LOG_LEVELS.get(String(level).toLowerCase());
    if (threshold === undefined) {
        throw new Error(`LOG_LEVEL must be one of: ${[...LOG_LEVELS.keys()].join(', ')}`);
    }

    const rateLimitedWarnings = new Map();

    function write(method, args) {
        if (LOG_LEVELS.get(method) <= threshold) sink[method](...args);
    }

    function warnRateLimited(key, ...args) {
        const timestamp = now();
        const previous = rateLimitedWarnings.get(key);
        if (!previous || timestamp - previous.lastLoggedAt >= warningIntervalMs) {
            const suppressed = previous?.suppressed || 0;
            const message = args[0];
            const reportedArgs = typeof message === 'string'
                ? [`${message}${suppressed ? ` (${suppressed} similar warning(s) suppressed)` : ''}`, ...args.slice(1)]
                : [...args, `${suppressed} similar warning(s) suppressed`];

            write('warn', reportedArgs);
            rateLimitedWarnings.set(key, {lastLoggedAt: timestamp, suppressed: 0});
            return;
        }

        previous.suppressed += 1;
    }

    return {
        debug: (...args) => write('debug', args),
        info: (...args) => write('info', args),
        warn: (...args) => write('warn', args),
        error: (...args) => write('error', args),
        warnRateLimited,
    };
}
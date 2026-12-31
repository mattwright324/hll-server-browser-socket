function littleEndian(value, byteCount) {
    if (value === null) return null;

    let result = 0;
    for (let i = 0; i < byteCount; i++) {
        result = result * 256 + value % 256;
        value = Math.floor(value / 256);
    }
    return result;
}

function formatRemainingTime(seconds) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainingSeconds = seconds % 60;
    return [hours, minutes, remainingSeconds].map(value => String(value).padStart(2, '0')).join(':');
}

export function decodeGs(gsBase64) {
    const bytes = Buffer.from(gsBase64, 'base64');
    const bin = Array.from(bytes, byte => byte.toString(2).padStart(8, '0')).join('');
    let cursor = 0;

    function read(length) {
        const bits = bin.slice(cursor, cursor + length);
        cursor += length;
        return bits.length === length ? Number.parseInt(bits, 2) : null;
    }

    read(2);
    read(2);
    const gamemode = read(4);
    read(8);
    read(16);
    const version = read(32);
    const players = read(7);
    const isOfficial = read(1);
    read(1);
    const currentVip = read(7);
    read(1);
    const maxVip = read(7);
    read(2);
    const currentQueue = read(3);
    const maxQueue = read(3);
    read(4);
    const isCrossplay = read(1);
    const offensiveSide = read(3);
    const map = read(8);
    read(4);
    const timeOfDay = read(4);
    const weather = read(8);
    const matchTimeMin = read(8);
    read(11);
    const isDynWthrDisabled = read(1);
    const warmupTimeMin = read(4);
    read(8);

    const timeRemainingSeconds = littleEndian(read(16), 2);
    const alliesScore = read(8);
    const axisScore = read(8);
    const isConquest = gamemode === 8;
    const alliesMoraleValue = read(32);
    const axisMoraleValue = read(32);

    return {
        raw: gsBase64,
        //bin,
        decoded: {
            version,
            map,
            timeOfDay,
            weather,
            gamemode,
            offensiveSide,
            players,
            currentVip,
            maxVip,
            currentQueue,
            maxQueue,
            isOfficial: isOfficial === 1,
            isCrossplay: isCrossplay === 1,
            matchTimeMin,
            warmupTimeMin,
            isDynWthrDisabled: isDynWthrDisabled === 1,
            timeRemaining: timeRemainingSeconds === null ? null : formatRemainingTime(timeRemainingSeconds),
            alliesScore,
            axisScore,
            alliesMorale: isConquest ? littleEndian(alliesMoraleValue, 4) : null,
            axisMorale: isConquest ? littleEndian(axisMoraleValue, 4) : null,
        }
    };
}
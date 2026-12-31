import {createRangeCache} from './host-ranges.mjs';
import {loadHostConfig} from './host-lookup.mjs';

// Force-refresh the GSP IP-range cache (see host-ranges.mjs); manual or cron.
const config = await loadHostConfig();
const cache = createRangeCache({logger: console});
await cache.load().catch(() => {});
const result = await cache.refresh(config.ipRanges ?? [], {force: true});
console.log('refresh result:', result);

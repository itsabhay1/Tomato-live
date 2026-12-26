import { readFileSync } from 'node:fs';
import { HttpError } from '../../errors.js';
import { locationKeys } from './keys.js';
import { metadata, riderId } from './validation.js';

const update = readFileSync(new URL('./scripts/update.lua', import.meta.url), 'utf8');
const cleanup = readFileSync(new URL('./scripts/cleanup.lua', import.meta.url), 'utf8');

function decode(id, value, score, now, timeout) {
  if (!value || score === null) return null;
  let parsed;
  try {
    parsed = metadata.safeParse(JSON.parse(value));
  } catch {
    return null;
  }
  if (!parsed.success) return null;
  const { rider_id, lat, lng, timestamp } = parsed.data;
  if (id !== rider_id || timestamp !== Number(score) || timestamp > now) return null;
  const age_ms = now - timestamp;
  return { rider_id, lat, lng, last_seen_ms: timestamp, age_ms, online: age_ms < timeout };
}

export function createLocationStore({ redis, env, logger, now = Date.now }) {
  const keys = locationKeys(env);
  const timeout = env.RIDER_OFFLINE_TIMEOUT_SECONDS * 1000;
  const batch = env.RIDER_STALE_CLEANUP_BATCH_SIZE;
  async function command(run) {
    try {
      return await run();
    } catch {
      logger.warn('Redis location operation failed');
      throw new HttpError(503, 'LOCATION_SERVICE_UNAVAILABLE');
    }
  }

  async function write(event) {
    const id = riderId.parse(event.rider_id);
    return command(() => redis.eval(update, 3, keys.geo, keys.seen, keys.location(id),
      JSON.stringify(event), String(event.lng), String(event.lat), env.RIDER_LOCATION_TTL_SECONDS, keys.channel));
  }

  async function readMany(ids) {
    if (!ids.length) return [];
    const [scores, values] = await command(async () => {
      const result = await redis.multi().zmscore(keys.seen, ...ids)
        .mget(...ids.map(keys.location)).exec();
      if (result.some(([error]) => error)) throw new Error('Location read failed');
      return result.map(([, data]) => data);
    });
    const time = now();
    return ids.map((id, i) => decode(id, values[i], scores[i], time, timeout));
  }

  async function search({ lat, lng, radiusKm }, count) {
    return command(() => redis.geosearch(keys.geo, 'FROMLONLAT', lng, lat, 'BYRADIUS',
      radiusKm, 'km', 'ASC', 'COUNT', count, 'WITHDIST', 'WITHCOORD'));
  }

  async function staleIds() {
    return command(() => redis.zrangebyscore(keys.seen, '-inf', now() - timeout, 'LIMIT', 0, batch));
  }

  async function removeStale(ids) {
    if (!ids.length) return 0;
    const members = ids.slice(0, batch).map(id => riderId.parse(id));
    return command(() => redis.eval(cleanup, 2 + members.length, keys.geo, keys.seen,
      ...members.map(keys.location), now() - timeout, ...members));
  }
  return { write, readMany, search, staleIds, removeStale };
}

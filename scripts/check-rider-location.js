// Local read-only verification. Show only the requested profile's eligibility.
import { once } from 'node:events';
import pino from 'pino';
import { parseEnv } from '../src/config/env.js';
import { createConnections } from '../src/infra/connections.js';
import { createLocationService } from '../src/modules/riders/service.js';
import { coordinates, riderId } from '../src/modules/riders/validation.js';

const [id, latitude, longitude] = process.argv.slice(2);
const target = riderId.parse(id);
const origin = coordinates.parse({ lat: Number(latitude), lng: Number(longitude) });
const env = parseEnv(process.env);
const logger = pino({ level: 'silent' });
const connections = createConnections(env, logger);
try {
  if (connections.redis.status !== 'ready') await once(connections.redis, 'ready');
  const service = createLocationService({ ...connections, env, logger });
  const location = await service.getRiderLocation(target);
  const nearby = await service.findNearbyRiders(origin);
  const match = nearby.find(rider => rider.rider_id === target);
  console.log({
    online: location?.online ?? false,
    age_ms: location?.age_ms ?? null,
    in_candidates: Boolean(match),
    distance_km: match?.distance_km ?? null,
  });
} catch {
  console.error('Location verification failed. Check database and Redis connectivity.');
  process.exitCode = 1;
} finally {
  await connections.close();
}

import { riderId } from './validation.js';

export function locationKeys(env) {
  const prefix = env.RIDER_REDIS_NAMESPACE;
  return {
    geo: prefix + ':riders:geo',
    seen: prefix + ':riders:last_seen',
    channel: prefix + ':riders:location',
    location: id => prefix + ':rider:' + riderId.parse(id) + ':location',
  };
}

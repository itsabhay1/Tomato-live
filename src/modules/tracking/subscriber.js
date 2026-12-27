import { locationKeys } from '../riders/keys.js';
import { metadata, riderId } from '../riders/validation.js';

export function notifications({ redis, env, logger }, order, rider, recover) {
  const gps = locationKeys(env).channel;
  const changes = env.RIDER_REDIS_NAMESPACE + ':tracking:orders';
  let sub;
  function message(channel, raw) {
    if (channel === changes) {
      if (riderId.safeParse(raw).success) order(raw);
      return;
    }
    if (channel !== gps || raw.length > 1024) return;
    let parsed;
    try { parsed = metadata.safeParse(JSON.parse(raw)); } catch { return; }
    if (!parsed.success) return;
    const age = Date.now() - parsed.data.timestamp;
    if (age >= 0 && age < env.RIDER_OFFLINE_TIMEOUT_SECONDS * 1000) rider(parsed.data.rider_id);
  }
  return {
    get connection() { return sub; },
    start() {
      if (sub) return;
      const client = sub = redis.duplicate({ autoResubscribe: false });
      client.on('error', () => logger.warn('Tracking subscriber error'));
      client.on('message', message);
      client.on('ready', async () => {
        try {
          await client.subscribe(gps, changes);
          if (client === sub) recover();
        } catch {
          if (client === sub) client.disconnect(true);
        }
      });
    },
    stop() {
      const client = sub;
      sub = undefined;
      client?.off('message', message);
      client?.disconnect();
    },
    // Only after COMMIT. A lost hint is repaired by the shared reconciliation pass.
    async changed(id) {
      try {
        order(id);
        if (redis?.status === 'ready') await redis.publish(changes, id);
      } catch {
        // A notification failure must never turn a committed action into an HTTP error.
        logger.warn('Tracking notification failed');
      }
    },
  };
}

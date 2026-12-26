import { HttpError } from '../../errors.js';
import { createLocationStore } from './location-store.js';
import { nearbySearch } from './nearby.js';
import { riderId } from './validation.js';

export function createLocationService({ pool, redis, env, logger, now = Date.now }) {
  const store = createLocationStore({ redis, env, logger, now });
  let previousMs = -1;
  let sequence = 0;
  // Stamp requests before asynchronous authentication so delayed work cannot win.
  function receipt() {
    const timestamp = now();
    sequence = timestamp === previousMs ? sequence + 1 : 0;
    previousMs = timestamp;
    return { timestamp, sequence };
  }

  async function getRiderLocation(id) {
    const [location] = await store.readMany([riderId.parse(id)]);
    return location;
  }

  async function updateLocation(id, point, available, stamp) {
    const expiresAt = stamp.timestamp + env.RIDER_OFFLINE_TIMEOUT_SECONDS * 1000;
    if (now() >= expiresAt) throw new HttpError(409, 'STALE_LOCATION');
    if (!available) {
      try {
        await pool.query(
          'UPDATE riders SET is_available=true, updated_at=statement_timestamp() WHERE id=$1 AND NOT is_available',
          [id]);
      } catch {
        logger.warn('Rider activation failed');
        throw new HttpError(503, 'LOCATION_SERVICE_UNAVAILABLE');
      }
    }
    // Activation may have waited on another transaction's rider lock.
    if (now() >= expiresAt) throw new HttpError(409, 'STALE_LOCATION');
    const event = { type: 'RIDER_LOCATION_UPDATED', rider_id: id, ...point, ...stamp };
    const accepted = await store.write(event);
    if (!accepted) {
      // A newer ping already won. Acknowledge only the current fresh snapshot.
      const latest = await getRiderLocation(id);
      if (!latest?.online) throw new HttpError(409, 'STALE_LOCATION');
      return present(latest, latest.last_seen_ms);
    }
    return present(event, stamp.timestamp);
  }

  async function cleanupStale() {
    return store.removeStale(await store.staleIds());
  }
  return { receipt, updateLocation, getRiderLocation, cleanupStale, readLocations: store.readMany,
    findNearbyRiders: nearbySearch({ store, pool, env, now }) };
}

function present({ rider_id, lat, lng }, timestamp) {
  return { rider_id, lat, lng, online: true, updated_at: new Date(timestamp).toISOString() };
}

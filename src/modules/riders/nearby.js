import { z } from 'zod';
import { coordinates, riderId } from './validation.js';

export function nearbySearch({ store, pool, env, now }) {
  const ceiling = env.DISPATCH_MAX_GEO_SCAN;
  const timeout = env.RIDER_OFFLINE_TIMEOUT_SECONDS * 1000;
  const schema = coordinates.extend({
    radiusKm: z.number().positive().max(100).default(env.DISPATCH_SEARCH_RADIUS_KM),
    limit: z.int().positive().max(env.DISPATCH_MAX_CANDIDATES).default(env.DISPATCH_MAX_CANDIDATES),
  });
  return async function findNearbyRiders(options) {
    const query = schema.parse(options);
    let count = Math.min(ceiling, Math.max(16, query.limit * 2));
    for (;;) {
      const hits = await store.search(query, count);
      const valid = hits.filter(([id]) => riderId.safeParse(id).success);
      const locations = await store.readMany(valid.map(([id]) => id));
      const candidates = [];
      for (const [i, location] of locations.entries()) {
        if (!location?.online) continue;
        const [, km, [lng, lat]] = valid[i];
        // GEO stores a cell center. Discard a moved or inconsistent snapshot.
        if (Math.abs(location.lat - Number(lat)) > 0.000002 ||
            Math.abs(location.lng - Number(lng)) > 0.000003) continue;
        candidates.push({ ...location, distance_km: Number(km) });
      }
      if (candidates.length) {
        const { rows } = await pool.query(
          'SELECT id FROM riders WHERE id=ANY($1::uuid[]) AND is_available AND active_load < capacity',
          [candidates.map(candidate => candidate.rider_id)]);
        const eligible = new Set(rows.map(row => row.id));
        const time = now();
        const result = candidates.map(c => ({ ...c, age_ms: time - c.last_seen_ms }))
          .filter(c => eligible.has(c.rider_id) && c.age_ms >= 0 && c.age_ms < timeout)
          .sort((a,b) => a.distance_km - b.distance_km || a.rider_id.localeCompare(b.rider_id));
        if (result.length >= query.limit || hits.length < count || count === ceiling) {
          return result.slice(0, query.limit);
        }
      } else if (hits.length < count || count === ceiling) return [];
      count = Math.min(ceiling, count * 2);
    }
  };
}

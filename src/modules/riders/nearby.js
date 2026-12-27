import { z } from 'zod';
import { coordinates, riderId } from './validation.js';

export function nearbySearch({ store, pool, env, now }) {
  const ceiling = env.DISPATCH_MAX_GEO_SCAN;
  const timeout = env.RIDER_OFFLINE_TIMEOUT_SECONDS * 1000;
  const schema = coordinates.extend({
    radiusKm: z.number().positive().max(100).default(env.DISPATCH_SEARCH_RADIUS_KM),
    limit: z.int().positive().max(env.DISPATCH_MAX_CANDIDATES).default(env.DISPATCH_MAX_CANDIDATES),
  });
  return async function findNearbyRiders(options, { orderId } = {}) {
    const query = schema.parse(options);
    let count = Math.min(ceiling, Math.max(16, query.limit * 2));
    for (;;) {
      const hits = await store.search(query, Math.min(count+1,ceiling));
      const valid = hits.slice(0,count).filter(([id]) => riderId.safeParse(id).success);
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
        const ids = candidates.map(candidate => candidate.rider_id);
        // Apply temporary reservations before limiting the window, so saturated
        // nearby riders cannot hide eligible riders in the next GEO page.
        const { rows } = orderId ? await pool.query(
          `SELECT r.id, h.last_attempt, partner.route FROM riders r
           LEFT JOIN LATERAL (
             SELECT json_build_object('id',o.id,'assigned_rider_id',r.id,'status',o.status,
               'latitude',s.latitude,'longitude',s.longitude,'delivery_latitude',o.delivery_latitude,
               'delivery_longitude',o.delivery_longitude) AS route
             FROM orders o JOIN restaurants s ON s.id=o.restaurant_id
             WHERE r.active_load>0 AND o.assigned_rider_id=r.id AND o.status NOT IN ('DELIVERED','CANCELLED')
             ORDER BY o.assigned_at LIMIT 1
           ) partner ON true
           CROSS JOIN LATERAL (
             SELECT max(coalesce(responded_at,expires_at)) AS last_attempt
             FROM dispatch_offers WHERE order_id=$2 AND rider_id=r.id AND status IN ('EXPIRED','REJECTED')
           ) h
           WHERE r.id=ANY($1::uuid[]) AND r.is_available
             AND r.capacity-r.active_load > (SELECT count(*) FROM dispatch_offers
               WHERE rider_id=r.id AND status='PENDING' AND expires_at>statement_timestamp())
             AND (h.last_attempt IS NULL OR h.last_attempt <= statement_timestamp()-$3 * interval '1 ms')`,
          [ids, orderId, env.DISPATCH_REOFFER_DELAY_MS]) : await pool.query(
            'SELECT id FROM riders WHERE id=ANY($1::uuid[]) AND is_available AND active_load < capacity', [ids]);
        const eligible = new Map(rows.map(row => [row.id,row.route]));
        const tried = new Set(rows.filter(row => row.last_attempt).map(row => row.id));
        const time = now();
        const result = candidates.map(c => ({ ...c, ...(orderId && {attempted:tried.has(c.rider_id),route:eligible.get(c.rider_id)}), age_ms: time - c.last_seen_ms }))
          .filter(c => eligible.has(c.rider_id) && c.age_ms >= 0 && c.age_ms < timeout)
          .sort((a,b) => Number(tried.has(a.rider_id)) - Number(tried.has(b.rider_id)) ||
            a.distance_km - b.distance_km || a.rider_id.localeCompare(b.rider_id));
        if (eligible.size - tried.size >= query.limit && result.length >= query.limit ||
            hits.length <= count || count === ceiling) {
          return result.slice(0, query.limit);
        }
      } else if (hits.length <= count || count === ceiling) return [];
      count = Math.min(ceiling, count * 2);
    }
  };
}

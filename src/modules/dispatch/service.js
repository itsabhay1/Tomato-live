import { pressure, rankRoutes, routeFields } from './routes-plan.js';
import { transaction } from '../../db/transaction.js';
import { geoLatitude } from '../riders/validation.js';
import { bounded } from './queue.js';
import { expireOffer } from './expiration.js';

const eligible = order => order?.status === 'READY' && order.payment_status === 'SUCCESS'
  && order.assigned_rider_id === null;

async function lockOrder(db, orderId) {
  const { rows: [order] } = await db.query(
    'SELECT status,payment_status,assigned_rider_id FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
  return eligible(order);
}

async function reserve({ pool, locations, env, metrics }, orderId, candidates, order, surge) {
  const queued = performance.now();
  return transaction(pool, async db => {
    metrics?.observe('checkoutAndBeginMs',performance.now()-queued);
    if (!await lockOrder(db, orderId)) return { outcome: 'ineligible' };
    const existing = await db.query(
      "SELECT id FROM dispatch_offers WHERE order_id=$1 AND status IN ('PENDING','ACCEPTED') LIMIT 1",
      [orderId]);
    if (existing.rowCount) return { outcome: 'duplicate' };

    const ids = candidates.map(r => r.rider_id);
    // Lock in UUID order, then take a NEW statement snapshot. An earlier holder
    // can have inserted an offer without ever changing the rider row.
    const lockStart = performance.now();
    await db.query('SELECT id FROM riders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
    metrics?.observe("riderLockMs", performance.now()-lockStart);
    const { rows } = await db.query(
      `SELECT id FROM riders r WHERE id=ANY($1::uuid[]) AND is_available
         AND capacity-active_load > (
           SELECT count(*) FROM dispatch_offers WHERE rider_id=r.id AND status='PENDING'
             AND expires_at>statement_timestamp())
         AND NOT EXISTS (SELECT 1 FROM dispatch_offers WHERE order_id=$2 AND rider_id=r.id
           AND status IN ('REJECTED','EXPIRED')
           AND coalesce(responded_at,expires_at)>statement_timestamp()-$3 * interval '1 ms')`,
      [ids, orderId, env.DISPATCH_REOFFER_DELAY_MS]);
    const free = new Set(rows.map(r => r.id));
    const active=await db.query(
      `SELECT ${routeFields},o.assigned_rider_id FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
       WHERE o.assigned_rider_id=ANY($1::uuid[]) AND o.status NOT IN ('DELIVERED','CANCELLED')`,[ids]);
    const shortlist = rankRoutes(candidates.filter(r => free.has(r.rider_id)),active.rows,order,surge);
    if (!shortlist.length) return { outcome: 'retry' };

    // One bounded Redis round trip. Never proceed on a missing or changed position.
    const fresh = await bounded(locations.readLocations(shortlist.map(r => r.rider_id)), 350);
    const match = shortlist.find((r,i) => fresh[i]?.online && fresh[i].rider_id === r.rider_id &&
      fresh[i].lat === r.lat && fresh[i].lng === r.lng);
    if (!match) return { outcome: 'retry' };
    const { rows: [offer] } = await db.query(
      `WITH stamp AS (SELECT clock_timestamp() AS t), offered AS (
       INSERT INTO dispatch_offers (order_id,rider_id,status,created_at,expires_at)
       SELECT $1,$2,'PENDING',t,t+$3 * interval '1 second' FROM stamp
       ON CONFLICT (order_id) WHERE status='PENDING' DO NOTHING
       RETURNING id,rider_id,created_at,expires_at), disarm AS (
         UPDATE outbox_events SET dispatch_check_at=NULL WHERE aggregate_id=$1
         AND event_type='ORDER_READY' AND dispatch_check_at IS NOT NULL AND EXISTS (SELECT FROM offered)
       ) SELECT * FROM offered`,
      [orderId, match.rider_id, env.DISPATCH_OFFER_TTL_SECONDS]);
    if (!offer) return { outcome: 'duplicate' };

    return { outcome: 'offered', offer };
  });
}

export async function dispatchOrder(deps, orderId) {
  const { pool, locations, logger } = deps;
  const { rows: [order] } = await pool.query(
    `SELECT ${routeFields},o.payment_status,o.assigned_rider_id,o.ready_at,
            p.id AS offer_id,p.rider_id,p.expires_at>statement_timestamp() AS live
     FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
     LEFT JOIN dispatch_offers p ON p.order_id=o.id AND p.status='PENDING'
     WHERE o.id=$1`, [orderId]);
  if (!eligible(order)) return { outcome: 'ineligible' };
  if (order.live) return { outcome: 'duplicate' };
  if (order.rider_id) await expireOffer(deps, {
    id: order.offer_id, order_id: orderId, rider_id: order.rider_id,
  });
  if (Math.abs(order.latitude) > geoLatitude) return { outcome: 'retry' };

  const start = performance.now();
  const candidates = await locations.findNearbyRiders(
    { lat: order.latitude, lng: order.longitude }, { orderId });
  const discoveryMs = performance.now() - start;
  const signal=!candidates.length ? { supply:0, noSupply:true } : await pressure(pool,order,candidates.length,deps.env.DISPATCH_SEARCH_RADIUS_KM);
  logger.info({ orderId, ...signal, candidates: candidates.length, discoveryMs }, 'Dispatch candidates');
  const ranked = rankRoutes(candidates,candidates.map(c=>c.route).filter(Boolean),order,signal.surge);
  let result = { outcome:'retry' };
  // Release the previous subset before expanding, preserving global lock order.
  for (let i=0; i<ranked.length && result.outcome==='retry'; i+=2) {
    const started = performance.now();
    result = await reserve(deps, orderId, ranked.slice(i,i+2), order, signal.surge);
    deps.metrics?.observe('reserveMs',performance.now()-started);
  }
  if (result.offer) {
    logger.info({ orderId, riderId: result.offer.rider_id, offerId: result.offer.id,
      readyToOfferMs: result.offer.created_at - order.ready_at }, 'Offer created');
  }
  return { ...result, discoveryMs };
}

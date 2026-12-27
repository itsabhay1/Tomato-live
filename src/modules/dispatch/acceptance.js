import { planPair, routeFields } from './routes-plan.js';
import { transaction } from '../../db/transaction.js';
import { HttpError } from '../../errors.js';
import { bounded } from './queue.js';

function conflict(code) { throw new HttpError(409, code); }

export async function acceptOffer({ pool, locations, logger }, riderId, offerId) {
  const fields = { riderId, offerId };
  logger.info(fields, 'Offer acceptance attempted');
  const start = performance.now();
  try {
    const replay = await transaction(pool, async db => {
      const { rows: [hint] } = await db.query(
        'SELECT order_id FROM dispatch_offers WHERE id=$1 AND rider_id=$2', [offerId, riderId]);
      if (!hint) throw new HttpError(404, 'OFFER_NOT_FOUND');
      const orderId = fields.orderId = hint.order_id;
      const { rows: [order] } = await db.query(
        `SELECT ${routeFields},o.payment_status,o.assigned_rider_id,o.assigned_at FROM orders o JOIN restaurants r ON r.id=o.restaurant_id WHERE o.id=$1 FOR UPDATE OF o`, [orderId]);
      const { rows: [rider] } = await db.query(
        'SELECT is_available,capacity,active_load FROM riders WHERE id=$1 FOR UPDATE', [riderId]);
      const { rows: [offer] } = await db.query(
        `SELECT status,expires_at<=clock_timestamp() AS expired FROM dispatch_offers
         WHERE id=$1 AND order_id=$2 AND rider_id=$3 FOR UPDATE`, [offerId, orderId, riderId]);
      if (!offer || !order || !rider) throw new HttpError(404, 'OFFER_NOT_FOUND');
      if (offer.status === 'ACCEPTED') {
        if (order.assigned_rider_id !== riderId || !order.assigned_at) conflict('ASSIGNMENT_INCONSISTENT');
        return true;
      }
      if (offer.status === 'EXPIRED') conflict('OFFER_EXPIRED');
      if (offer.status !== 'PENDING') conflict('OFFER_NOT_PENDING');
      if (offer.expired) conflict('OFFER_EXPIRED');
      if (order.assigned_rider_id) conflict('ORDER_ALREADY_ASSIGNED');
      if (order.status !== 'READY') conflict('INVALID_ORDER_STATE');
      if (order.payment_status !== 'SUCCESS') conflict('PAYMENT_REQUIRED');
      if (!rider.is_available) conflict('RIDER_UNAVAILABLE');
      const { rows: [load] } = await db.query(
        `SELECT count(*)::int AS actual FROM orders WHERE assigned_rider_id=$1
         AND status NOT IN ('DELIVERED','CANCELLED')`, [riderId]);
      if (load.actual !== rider.active_load) conflict('RIDER_LOAD_INCONSISTENT');
      if (rider.active_load >= rider.capacity) conflict('RIDER_CAPACITY_EXCEEDED');
      const location = await bounded(locations.getRiderLocation(riderId), 350)
        .catch(() => { throw new HttpError(503, 'LOCATION_SERVICE_UNAVAILABLE'); });
      if (!location?.online) conflict('RIDER_OFFLINE');

      if (load.actual===1) {
        const { rows:[partner] }=await db.query(
          `SELECT ${routeFields} FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
           WHERE o.assigned_rider_id=$1 AND o.status NOT IN ('DELIVERED','CANCELLED')`,[riderId]);
        const plan=planPair(order,partner,location);
        if (!plan?.compatible) conflict('ROUTE_INCOMPATIBLE');
        fields.batched=true;
        fields.detourKm=plan.detour;
      }

      // The decision instant is after all lock waits and the bounded presence read.
      const accepted = await db.query(
        `WITH stamp AS (SELECT clock_timestamp() AS t)
         UPDATE dispatch_offers SET status='ACCEPTED',responded_at=t FROM stamp
         WHERE id=$1 AND status='PENDING' AND expires_at>t`, [offerId]);
      if (!accepted.rowCount) conflict('OFFER_EXPIRED');
      const assigned = await db.query(
        `UPDATE orders SET assigned_rider_id=$2,assigned_at=p.responded_at,updated_at=p.responded_at
         FROM dispatch_offers p WHERE orders.id=$1 AND p.id=$3 AND orders.status='READY'
           AND payment_status='SUCCESS' AND assigned_rider_id IS NULL`, [orderId,riderId,offerId]);
      if (!assigned.rowCount) conflict('ORDER_ALREADY_ASSIGNED');
      const increment = await db.query(
        `UPDATE riders SET active_load=active_load+1,updated_at=clock_timestamp()
         WHERE id=$1 AND active_load<capacity`, [riderId]);
      if (!increment.rowCount) conflict('RIDER_CAPACITY_EXCEEDED');
      await db.query(
        `UPDATE outbox_events SET status='PROCESSED',processed_at=coalesce(processed_at,clock_timestamp()),
         lease_owner=NULL,lease_expires_at=NULL,dispatch_check_at=NULL
         WHERE aggregate_id=$1 AND event_type='ORDER_READY'`, [orderId]);
      return false;
    });
    logger.info({ ...fields, replay, assignmentMs: performance.now()-start },
      replay ? 'Acceptance replay' : 'Offer accepted');
    return { offer_id: offerId, order_id: fields.orderId, rider_id: riderId, status: 'ACCEPTED' };
  } catch (error) {
    const code = error instanceof HttpError ? error.code : 'INTERNAL_ERROR';
    logger.warn({ ...fields, code }, 'Offer acceptance failed');
    throw error;
  }
}

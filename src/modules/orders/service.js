import { HttpError } from '../../errors.js';
import { assertOrderAccess } from '../auth/access.js';
import { reserve } from './idempotency.js';
import { shouldTransition } from './state-machine.js';
import { totalMinor } from './validation.js';

async function transaction(pool, work) {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    db.release(discard);
  }
}

function history(db, id, previous, userId, reason = null) {
  return db.query(
    `INSERT INTO order_status_history
       (order_id,previous_status,new_status,actor_user_id,reason,created_at)
     SELECT id,$2,status,$3,$4,updated_at FROM orders WHERE id=$1`,
    [id, previous, userId, reason]);
}

export function createOrder(pool, auth, key, input) {
  const total = totalMinor(input.items);
  return transaction(pool, async db => {
    const { id, replay } = await reserve(db, auth.profileId, key, input);
    if (replay) return { created: false, order: await assertOrderAccess(db, auth, id) };

    const { rows: [order] } = await db.query(
      `INSERT INTO orders (id,customer_id,restaurant_id,items,total_minor,delivery_latitude,delivery_longitude)
       SELECT $1,$2,id,$4,$5,$6,$7 FROM restaurants WHERE id=$3
       RETURNING *`,
      [id, auth.profileId, input.restaurant_id, JSON.stringify(input.items), total,
        input.delivery_lat, input.delivery_lng]);
    if (!order) throw new HttpError(404, 'RESTAURANT_NOT_FOUND');
    await history(db, id, null, auth.userId);
    return { created: true, order };
  });
}

// The caller already holds the order lock. Future dispatch writers must take that lock first.
async function closeAssignment(db, order, cancelling) {
  const { id, assigned_rider_id: rider } = order;
  if (cancelling) {
    await db.query(
      `SELECT id FROM riders WHERE id=$1 OR id IN
         (SELECT rider_id FROM dispatch_offers WHERE order_id=$2 AND status='PENDING')
       ORDER BY id FOR UPDATE`, [rider, id]);
    // The unique pending-offer index limits this lock to one row per order.
    await db.query(
      `UPDATE dispatch_offers SET status='CANCELLED'
       WHERE order_id=$1 AND status='PENDING'`, [id]);
    await db.query(
      `UPDATE outbox_events SET status='PROCESSED', processed_at=statement_timestamp()
       WHERE aggregate_id=$1 AND event_type='ORDER_READY' AND status='PENDING'`, [id]);
  } else {
    await db.query('SELECT id FROM riders WHERE id=$1 FOR UPDATE', [rider]);
  }
  if (!rider) return;
  // Use a fresh snapshot after the rider lock. This order is still active in the count.
  const released = await db.query(
    `UPDATE riders SET active_load=active_load-1, updated_at=statement_timestamp()
     WHERE id=$1 AND active_load>0 AND active_load=(
       SELECT count(*) FROM orders WHERE assigned_rider_id=$1
         AND status NOT IN ('DELIVERED','CANCELLED')
     )`, [rider]);
  if (!released.rowCount) throw new HttpError(409, 'RIDER_LOAD_INCONSISTENT');
}

export function changeStatus(pool, auth, id, { status, reason }) {
  return transaction(pool, async db => {
    const current = await assertOrderAccess(db, auth, id, { allowAdmin: true, forUpdate: true });
    if (!shouldTransition(current, auth.role, status)) return current;
    if (status === 'CANCELLED' || status === 'DELIVERED') {
      await closeAssignment(db, current, status === 'CANCELLED');
    }

    const { rows: [order] } = await db.query(
      `UPDATE orders SET status=$2::text, updated_at=statement_timestamp(),
         accepted_at=CASE WHEN $2='ACCEPTED' THEN statement_timestamp() ELSE accepted_at END,
         ready_at=CASE WHEN $2='READY' THEN statement_timestamp() ELSE ready_at END,
         picked_up_at=CASE WHEN $2='PICKED_UP' THEN statement_timestamp() ELSE picked_up_at END,
         delivered_at=CASE WHEN $2='DELIVERED' THEN statement_timestamp() ELSE delivered_at END,
         cancelled_at=CASE WHEN $2='CANCELLED' THEN statement_timestamp() ELSE cancelled_at END,
         cancellation_reason=$3
       WHERE id=$1 RETURNING *`, [id, status, reason ?? null]);
    await history(db, id, current.status, auth.userId, reason);
    if (status === 'READY') {
      await db.query(
        `INSERT INTO outbox_events (event_type,aggregate_id,payload,created_at,next_retry_at)
         VALUES ('ORDER_READY',$1,$2,statement_timestamp(),statement_timestamp())`,
        [id, { order_id: order.id, restaurant_id: order.restaurant_id }]);
    }
    return order;
  });
}

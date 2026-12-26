import { transaction } from '../../db/transaction.js';
import { HttpError } from '../../errors.js';

export function processPayment(pool, event, hash) {
  const { order_id: orderId, amount } = event.data;
  return transaction(pool, async db => {
    // Serialize with restaurant acceptance, cancellation and other payment events.
    const { rows: [order] } = await db.query(
      'SELECT id,total_minor,payment_status FROM orders WHERE id=$1 FOR UPDATE', [orderId]);

    // A missing order can still be a conflicting reuse of a known event ID.
    // The null reference in that case is always rolled back below.
    const claim = await db.query(
      `INSERT INTO webhook_events (provider_event_id,event_type,payload_hash,order_id,processed_at)
       VALUES ($1,$2,$3,$4,statement_timestamp())
       ON CONFLICT (provider_event_id) DO NOTHING`,
      [event.id, event.type, hash, order?.id ?? null]);
    if (!claim.rowCount) {
      // Separate statement sees a concurrent winner under READ COMMITTED.
      const { rows: [prior] } = await db.query(
        'SELECT payload_hash FROM webhook_events WHERE provider_event_id=$1', [event.id]);
      if (prior?.payload_hash !== hash) throw new HttpError(409, 'WEBHOOK_EVENT_CONFLICT');
    }
    if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND');
    if (amount !== order.total_minor) throw new HttpError(409, 'PAYMENT_AMOUNT_MISMATCH');
    if (!claim.rowCount) return;

    if (order.payment_status === 'REFUNDED') throw new HttpError(409, 'PAYMENT_STATE_CONFLICT');
    if (order.payment_status === 'SUCCESS') {
      const { rows: [payment] } = await db.query(
        "SELECT amount_minor FROM payments WHERE order_id=$1 AND status='SUCCESS'", [orderId]);
      if (payment?.amount_minor !== amount) throw new HttpError(409, 'PAYMENT_STATE_CONFLICT');
      return; // Commit the additional event only.
    }

    // The competition identifies the event, not a provider payment.
    const result = await db.query(
      `INSERT INTO payments (order_id,amount_minor,status,created_at,updated_at)
       VALUES ($1,$2,'SUCCESS',statement_timestamp(),statement_timestamp())
       ON CONFLICT (order_id) WHERE status='SUCCESS' DO NOTHING`, [orderId, amount]);
    if (!result.rowCount) throw new HttpError(409, 'PAYMENT_STATE_CONFLICT');
    await db.query(
      "UPDATE orders SET payment_status='SUCCESS',updated_at=statement_timestamp() WHERE id=$1", [orderId]);
  });
}

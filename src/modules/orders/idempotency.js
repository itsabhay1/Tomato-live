import { createHash, randomUUID } from 'node:crypto';
import { HttpError } from '../../errors.js';

function fingerprint({ restaurant_id, items, delivery_lat, delivery_lng }) {
  // Fixed tuples ignore object property order but keep the sequence of line items.
  const lines = items.map(({ name, quantity, unit_price }) => [name, quantity, unit_price]);
  return createHash('sha256').update(JSON.stringify([restaurant_id, lines, delivery_lat, delivery_lng]))
    .digest('hex');
}

export async function reserve(db, customerId, key, input) {
  const digest = fingerprint(input);
  const id = randomUUID();
  const claim = await db.query(
    `INSERT INTO idempotency_keys (customer_id,idempotency_key,request_fingerprint,order_id)
     VALUES ($1,$2,$3,$4) ON CONFLICT (customer_id,idempotency_key) DO NOTHING`,
    [customerId, key, digest, id]);
  if (claim.rowCount) return { id };

  // A separate READ COMMITTED statement sees the winner even if INSERT had to wait.
  const { rows: [existing] } = await db.query(
    `SELECT order_id, request_fingerprint FROM idempotency_keys
     WHERE customer_id=$1 AND idempotency_key=$2`, [customerId, key]);
  if (!existing || existing.request_fingerprint !== digest) {
    throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
  }
  return { id: existing.order_id, replay: true };
}

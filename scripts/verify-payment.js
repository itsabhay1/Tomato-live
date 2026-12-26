import { createHmac, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

export function signedDelivery(secret, bytes) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = createHmac('sha256', secret)
    .update(timestamp + '.', 'ascii').update(bytes).digest('hex');
  return {
    method: 'POST', redirect: 'error', body: bytes,
    headers: { 'Content-Type': 'application/json', 'X-Signature': 't=' + timestamp + ',v1=' + signature },
  };
}

export async function verifyFlow({ port, db, orderId, customerToken, restaurantToken, secret }) {
  if (![port, orderId, customerToken, restaurantToken, secret].every(Boolean)) {
    throw new Error('Set the port, order ID, both actor tokens and webhook secret');
  }
  if (!/^[0-9a-f-]{36}$/i.test(orderId) || !/^\d{1,5}$/.test(String(port))) {
    throw new Error('Invalid local port or order ID');
  }
  const base = 'http://127.0.0.1:' + port + '/api';
  async function call(path, options, expected = 200) {
    const response = await fetch(base + path, { ...options, redirect: 'error' });
    const body = await response.json();
    if (response.status !== expected) throw new Error('Unexpected HTTP status ' + response.status);
    return body;
  }
  const path = '/orders/' + orderId;
  const customer = { headers: { Authorization: 'Bearer ' + customerToken } };
  const shop = { Authorization: 'Bearer ' + restaurantToken, 'Content-Type': 'application/json' };
  const transition = (status, expected) => call(path + '/status', {
    method: 'POST', headers: shop, body: JSON.stringify({ status }),
  }, expected);
  const order = await call(path, customer);
  const restaurant = await call('/auth/me', { headers: shop });
  if (order.status !== 'PLACED' || order.payment_status !== 'PENDING' ||
      restaurant.user.role !== 'RESTAURANT' || restaurant.profile.id !== order.restaurant_id) {
    throw new Error('Expected a pending PLACED order and its restaurant');
  }
  const denied = await transition('ACCEPTED', 409);
  if (denied.error?.code !== 'PAYMENT_REQUIRED') throw new Error('Expected PAYMENT_REQUIRED');
  const bytes = Buffer.from(JSON.stringify({
    id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total },
  }), 'utf8');
  for (const step of ['payment', 'retry']) {
    const response = await call('/payments/webhook', signedDelivery(secret, bytes));
    const current = await call(path, customer);
    if (response.received !== true || current.payment_status !== 'SUCCESS' || current.status !== 'PLACED') {
      throw new Error('Unexpected payment result');
    }
    console.log(step, 200, current.payment_status, current.status);
  }
  for (const status of ['ACCEPTED', 'READY']) {
    if ((await transition(status)).status !== status) throw new Error('Unexpected order state');
  }
  const persisted = await call(path, customer);
  const { rows: [counts] } = await db.query(
    `SELECT (SELECT count(*)::int FROM webhook_events WHERE order_id=$1) AS events,
      (SELECT count(*)::int FROM payments WHERE order_id=$1 AND status='SUCCESS') AS successes,
      (SELECT count(*)::int FROM outbox_events WHERE aggregate_id=$1 AND event_type='ORDER_READY') AS ready`,
    [order.id]);
  if (persisted.status !== 'READY' || persisted.payment_status !== 'SUCCESS' ||
      counts.events !== 1 || counts.successes !== 1 || counts.ready !== 1) {
    throw new Error('Unexpected order, payment or outbox count');
  }
  console.log('Verified', persisted.status, persisted.payment_status, counts);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  try {
    await verifyFlow({
      port: process.env.PORT, db, orderId: process.env.ORDER_ID,
      customerToken: process.env.CUSTOMER_TOKEN, restaurantToken: process.env.RESTAURANT_TOKEN,
      secret: process.env.PAYMENT_WEBHOOK_SECRET,
    });
  } catch (error) {
    console.error('Verification failed', error.code ?? 'Check local configuration, credentials and current order state');
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}

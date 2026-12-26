import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import pino from 'pino';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { createRedis } from '../src/infra/connections.js';
import { evaluationDatabase } from '../tests/support/evaluation-db.js';
import { signedDelivery, verifyFlow } from './verify-payment.js';

async function bounded(count, concurrency, run) {
  let next = 0;
  const results = [];
  async function worker() {
    while (next < count) {
      const index = next++;
      results[index] = await run(index);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

const db = await evaluationDatabase();
const { pool } = db;
let server, redis;
try {
  const secret = randomBytes(32).toString('hex');
  const env = parseEnv({ ...process.env, NODE_ENV: 'production', ENABLE_EVAL_ENDPOINTS: 'true',
    JWT_SECRET: randomBytes(32).toString('hex'), BCRYPT_ROUNDS: 12,
    PAYMENT_WEBHOOK_SECRET: secret, PAYMENT_WEBHOOK_TOLERANCE_SECONDS: 300 });
  const logger = pino({ level: 'silent' });
  redis = createRedis(env.REDIS_URL, logger);
  if (redis.status !== 'ready') await once(redis, 'ready');
  server = createApp({ pool, redis, env, logger }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;
  console.log('Loopback port', port, 'pool max', pool.options.max);
  for (const path of ['/health', '/ready', '/docs', '/docs/openapi.json']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    await response.text();
    console.log(path, response.status);
  }
  const headers = { 'Content-Type': 'application/json' };
  const provision = await fetch(base + '/api/eval/actors', {
    method: 'POST', headers, body: JSON.stringify({
      riders: 0, restaurants: 1, customers: 1, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 2,
    }),
  });
  assert.equal(provision.status, 200);
  const { customers: [customer], restaurants: [shop] } = await provision.json();
  async function create() {
    const response = await fetch(base + '/api/orders', {
      method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + customer.token,
        'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ restaurant_id: shop.id, delivery_lat: 28.615, delivery_lng: 77.21,
        items: [{ name: 'Margherita Pizza', quantity: 2, unit_price: 25000 }] }),
    });
    assert.equal(response.status, 201);
    const order = await response.json();
    assert.equal(order.payment_status, 'PENDING');
    return order.id;
  }

  async function scenario(label, count, concurrency, orders, events) {
    const ids = await bounded(orders, Math.min(orders, 10), create);
    const deliveries = Array.from({ length: events }, (_, index) => signedDelivery(secret,
      Buffer.from(JSON.stringify({ id: 'evt_' + randomUUID(), type: 'payment.succeeded',
        data: { order_id: ids[index % orders], amount: 50000 } }))));
    const durations = [];
    let peak = 0;
    let active = 0;
    const acquire = () => { peak = Math.max(peak, ++active); };
    const release = () => { active--; };
    pool.on('acquire', acquire);
    pool.on('release', release);
    const start = performance.now();
    const results = await bounded(count, concurrency, async i => {
      const begin = performance.now();
      const response = await fetch(base + '/api/payments/webhook', deliveries[i % events]);
      const outcome = await response.json();
      durations.push(performance.now() - begin);
      return response.status === 200 && outcome.received === true;
    });
    const elapsed = performance.now() - start;
    pool.off('acquire', acquire);
    pool.off('release', release);
    const { rows: [saved] } = await pool.query(
      `SELECT count(*)::int AS payments, count(DISTINCT order_id)::int AS paid_orders,
        (SELECT count(*)::int FROM webhook_events WHERE order_id=ANY($1::uuid[])) AS events,
        (SELECT count(*)::int FROM orders WHERE id=ANY($1::uuid[]) AND payment_status='SUCCESS'
          AND status='PLACED') AS verified
       FROM payments WHERE order_id=ANY($1::uuid[]) AND status='SUCCESS'`, [ids]);
    durations.sort((a,b) => a-b);
    const latency = p => durations[Math.ceil(count * p) - 1].toFixed(1);
    const ok = results.filter(Boolean).length;
    console.log({ label, concurrency, ok, errors: count - ok, ...saved,
      duplicates: saved.payments - saved.paid_orders, peak, ms: elapsed.toFixed(1),
      rps: (count * 1000 / elapsed).toFixed(1), p50: latency(.5), p95: latency(.95), p99: latency(.99) });
    assert.equal(ok, count);
    assert.equal(active, 0);
    assert.deepEqual(saved, { payments: orders, paid_orders: orders, events, verified: orders });
  }
  if (process.argv.includes('--smoke')) {
    await verifyFlow({ port, db: pool, orderId: await create(), customerToken: customer.token,
      restaurantToken: shop.token, secret });
  } else {
    await scenario('A', 100, 5, 100, 100);
    await scenario('B', 300, 10, 300, 300);
    await scenario('C', 50, 50, 1, 1);
    await scenario('D', 50, 50, 1, 50);
  }
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  redis?.disconnect();
  await db.close();
}

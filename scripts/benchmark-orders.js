import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import pino from 'pino';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { createRedis } from '../src/infra/connections.js';
import { evaluationDatabase } from '../tests/support/evaluation-db.js';

const db = await evaluationDatabase();
const { pool } = db;
let server, redis;
try {
  const env = parseEnv({ ...process.env, NODE_ENV: 'production', ENABLE_EVAL_ENDPOINTS: 'true',
    JWT_SECRET: randomBytes(32).toString('hex'), BCRYPT_ROUNDS: 12 });
  const logger = pino({ level: 'silent' });
  redis = createRedis(env.REDIS_URL, logger);
  if (redis.status !== 'ready') await once(redis, 'ready');
  server = createApp({ pool, redis, env, logger }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  console.log('Loopback port', server.address().port, 'pool max', pool.options.max);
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
  const payload = JSON.stringify({ restaurant_id: shop.id, delivery_lat: 28.615, delivery_lng: 77.21,
    items: [{ name: 'Margherita Pizza', quantity: 2, unit_price: 25000 }] });
  const auth = { ...headers, Authorization: 'Bearer ' + customer.token };
  const url = base + '/api/orders';
  const count = async () => (await pool.query('SELECT count(*)::int AS n FROM orders')).rows[0].n;

  async function scenario(label, requests, concurrency, shared = false) {
    const before = await count();
    const keys = Array.from({ length: requests }, () => randomUUID());
    const durations = [];
    const ids = new Set();
    const codes = {};
    let cursor = 0;
    let peak = 0;
    const acquire = () => { peak = Math.max(peak, pool.totalCount - pool.idleCount); };
    pool.on('acquire', acquire);
    async function worker() {
      while (cursor < requests) {
        const i = cursor++;
        const start = performance.now();
        const response = await fetch(url, { method: 'POST', body: payload,
          headers: { ...auth, 'Idempotency-Key': keys[shared ? 0 : i] } });
        const order = await response.json();
        durations.push(performance.now() - start);
        codes[response.status] = (codes[response.status] ?? 0) + 1;
        if (response.ok) {
          assert.equal(order.total, 50000);
          assert.equal(order.status, 'PLACED');
          ids.add(order.id);
        }
      }
    }
    const start = performance.now();
    await Promise.all(Array.from({ length: concurrency }, worker));
    const elapsed = performance.now() - start;
    pool.off('acquire', acquire);
    const created = await count() - before;
    const expected = shared ? 1 : requests;
    const ok = (codes[201] ?? 0) + (codes[200] ?? 0);
    durations.sort((a, b) => a - b);
    const percentile = p => durations[Math.ceil(requests * p) - 1].toFixed(1);
    console.log({ label, concurrency, codes, ok, errors: requests - ok, created, distinct: ids.size,
      duplicates: created - ids.size, peak, ms: elapsed.toFixed(1), rps: (requests * 1000 / elapsed).toFixed(1),
      p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) });
    assert.equal(ok, requests);
    assert.equal(created, expected);
    assert.equal(codes[201], expected);
    assert.equal(ids.size, expected);
    const history = await pool.query(
      "SELECT count(*)::int AS n FROM order_status_history WHERE order_id=ANY($1::uuid[]) AND new_status='PLACED'",
      [[...ids]]);
    assert.equal(history.rows[0].n, expected);
    return [...ids][0];
  }
  await scenario('A', 100, 1);
  await scenario('B', 300, 10);
  const id = await scenario('C', 50, 50, true);
  const orderUrl = url + '/' + id;
  const read = await fetch(orderUrl, { headers: auth });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).id, id);
  const unpaid = await fetch(orderUrl + '/status', {
    method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + shop.token },
    body: JSON.stringify({ status: 'ACCEPTED' }),
  });
  assert.equal(unpaid.status, 409);
  assert.equal((await unpaid.json()).error.code, 'PAYMENT_REQUIRED');
  const cancel = await fetch(orderUrl + '/status', {
    method: 'POST', headers: auth, body: JSON.stringify({ status: 'CANCELLED', reason: 'Smoke test' }),
  });
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json()).status, 'CANCELLED');
  console.log('GET', read.status, 'unpaid acceptance', unpaid.status, 'cancel', cancel.status);
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  redis?.disconnect();
  await db.close();
}

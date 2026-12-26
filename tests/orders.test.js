import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { provisionActor } from '../src/modules/auth/actors.js';
import { signToken } from '../src/modules/auth/credentials.js';
import { evaluationDatabase } from './support/evaluation-db.js';

const env = parseEnv({
  NODE_ENV: 'test', BCRYPT_ROUNDS: 4, JWT_SECRET: randomBytes(32).toString('hex'),
  DATABASE_URL: 'postgresql://localhost:5433/test', REDIS_URL: 'redis://localhost:6380',
  ENABLE_EVAL_ENDPOINTS: 'true',
});
const path = '/api/orders';
const line = { name: 'Margherita Pizza', quantity: 2, unit_price: 25000 };
let db, pool, api, customer, other, shop, rival, rider, second, admin, body;
const bearer = actor => 'Bearer ' + actor.token;
const create = (key = randomUUID(), input = body, actor = customer) =>
  api.post(path).set('Authorization', bearer(actor)).set('Idempotency-Key', key).send(input);
const get = (id, actor = customer) => api.get(path + '/' + id).set('Authorization', bearer(actor));
const change = (id, actor, status, fields = {}) => api.post(path + '/' + id + '/status')
  .set('Authorization', bearer(actor)).send({ status, ...fields });
const cancel = (id, actor = customer) => change(id, actor, 'CANCELLED', { reason: 'Changed plans' });
const rows = async (sql, ...args) => (await pool.query(sql, args)).rows;
const history = id => rows('SELECT * FROM order_status_history WHERE order_id=$1 ORDER BY created_at', id);
const events = id => rows('SELECT * FROM outbox_events WHERE aggregate_id=$1', id);
const load = async actor => (await rows('SELECT active_load FROM riders WHERE id=$1', actor.id))[0].active_load;
const pay = id => rows("UPDATE orders SET payment_status='SUCCESS' WHERE id=$1", id);
const placed = async () => (await create().expect(201)).body.id;
async function accepted() {
  const id = await placed();
  await pay(id);
  await change(id, shop, 'ACCEPTED').expect(200);
  return id;
}
async function ready() {
  const id = await accepted();
  await change(id, shop, 'READY').expect(200);
  return id;
}
async function assign(id, actor = rider) {
  await rows(`WITH assigned AS (
    UPDATE orders SET assigned_rider_id=$2,assigned_at=now() WHERE id=$1 RETURNING assigned_rider_id
  ) UPDATE riders SET active_load=active_load+1 WHERE id IN (SELECT assigned_rider_id FROM assigned)`, id, actor.id);
}
async function picked() {
  const id = await ready();
  await assign(id);
  await change(id, rider, 'PICKED_UP').expect(200);
  return id;
}

beforeAll(async () => {
  db = await evaluationDatabase();
  pool = db.pool;
  api = request(createApp({ env, pool, logger: { info: vi.fn(), error: vi.fn() } }));
  const actors = (await api.post('/api/eval/actors').send({
    riders: 2, customers: 2, restaurants: 2, rider_capacity: 2, near: { lat: 28, lng: 77 },
  }).expect(200)).body;
  [customer, other] = actors.customers;
  [shop, rival] = actors.restaurants;
  [rider, second] = actors.riders;
  const user = await provisionActor(pool, env,
    { name: 'Test', email: 'admin@example.test', role: 'ADMIN' }, { tokenOnly: true });
  admin = { token: signToken(user, env) };
  body = { restaurant_id: shop.id, items: [line], delivery_lat: 28.615, delivery_lng: 77.21 };
});
afterAll(async () => db?.close());

it('creates a sanitized unpaid order with calculated total and a single initial history row', async () => {
  const { body: order } = await create().expect(201);
  expect(order).toMatchObject({ ...body, customer_id: customer.id, status: 'PLACED', total: 50000,
    payment_status: 'PENDING', assigned_rider_id: null, assigned_at: null, accepted_at: null,
    ready_at: null, cancelled_at: null, delivered_at: null, picked_up_at: null });
  expect(order.created_at).toEqual(order.updated_at);
  expect(JSON.stringify(order)).not.toMatch(/password|token|email|fingerprint|idempotency/);
  const [profile] = await rows('SELECT user_id FROM customers WHERE id=$1', customer.id);
  expect(await history(order.id)).toMatchObject([
    { previous_status: null, new_status: 'PLACED', actor_user_id: profile.user_id }]);
  expect(await events(order.id)).toHaveLength(0);
  await get(order.id).expect(200, order);
});
it('adds multiple items including a free line', async () => {
  const items = [line, { ...line, quantity: 1 }, { ...line, unit_price: 0 }];
  expect((await create(randomUUID(), { ...body, items }).expect(201)).body.total).toBe(75000);
});
it('requires JWTs on all three routes', async () => {
  await api.post(path).send(body).expect(401);
  await api.get(path + '/' + randomUUID()).expect(401);
  await api.post(path + '/' + randomUUID() + '/status').send({ status: 'READY' }).expect(401);
});
it('rejects all non-customer creators', async () => {
  for (const actor of [shop, rider, admin]) await create(randomUUID(), body, actor).expect(403);
});
it('requires an idempotency key', () => api.post(path).set('Authorization', bearer(customer)).send(body).expect(400));
it('accepts the maximum total and a 128-character key', async () => {
  const items = [{ ...line, quantity: 1, unit_price: 2147483647 }];
  const result = await create('x'.repeat(128), { ...body, items }).expect(201);
  expect(result.body.total).toBe(2147483647);
});
it('allows a customer PLACED no-op but never a reset', async () => {
  const id = await placed();
  await change(id, customer, 'PLACED').expect(200);
  expect(await history(id)).toHaveLength(1);
  await cancel(id).expect(200);
  await change(id, customer, 'PLACED').expect(409);
});
it.each(['', ' ', 'x'.repeat(129), 'bad key', 'a,b'])('rejects invalid key %#', key => create(key).expect(400));
it('rejects malformed JSON', () => api.post(path).set('Authorization', bearer(customer))
  .set('Idempotency-Key', randomUUID()).type('json').send('{').expect(400));

it.each([
  { restaurant_id: 'bad' }, { delivery_lat: -91 }, { delivery_lng: 181 }, { delivery_lat: '12' },
  { customer_id: randomUUID() }, { total: 50000 }, { paid: true }, { items: [] },
  ...[{ quantity: 0 }, { quantity: -1 }, { quantity: 1.1 }, { unit_price: -1 }, { unit_price: 1.1 },
    { unit_price: 9007199254740992 }, { unit_price: 2147483647 }, { name: ' ' }, { name: 'bad\0' },
    { menu_id: 'unknown' }].map(patch => ({ items: [{ ...line, ...patch }] })),
  { items: [line, { ...line, quantity: 1, unit_price: 2147483647 }] },
])('rejects invalid order %#', patch => create(randomUUID(), { ...body, ...patch }).expect(400));

it('rolls back reservation for nonexistent restaurant and permits retry', async () => {
  const key = randomUUID();
  await create(key, { ...body, restaurant_id: randomUUID() }).expect(404);
  expect(await rows('SELECT * FROM idempotency_keys WHERE idempotency_key=$1', key)).toHaveLength(0);
  await create(key).expect(201);
});
it('replays equivalent normalized JSON with current state and no duplicate history', async () => {
  const key = randomUUID();
  const first = (await create(key).expect(201)).body;
  const reordered = { delivery_lng: body.delivery_lng, delivery_lat: body.delivery_lat,
    items: [{ unit_price: 25000, name: ' Margherita Pizza ', quantity: 2 }],
    restaurant_id: shop.id.toUpperCase() };
  await create(key, reordered).expect(200, first);
  expect(await history(first.id)).toHaveLength(1);
  const cancelled = (await cancel(first.id).expect(200)).body;
  await create(key).expect(200, cancelled);
  expect(await history(first.id)).toHaveLength(2);
});
it('scopes keys to customers', async () => {
  const key = randomUUID();
  const a = await create(key).expect(201);
  const b = await create(key, body, other).expect(201);
  expect(a.body.id).not.toBe(b.body.id);
});
it('considers item order significant', async () => {
  const key = randomUUID();
  const items = [line, { ...line, name: 'Second' }];
  await create(key, { ...body, items }).expect(201);
  await create(key, { ...body, items: items.reverse() }).expect(409, { error: { code: 'IDEMPOTENCY_CONFLICT' } });
});
it('serializes 20 simultaneous creates for one key', async () => {
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 20 }, () => create(key)));
  expect(results.filter(r => r.status === 201)).toHaveLength(1);
  expect(results.filter(r => r.status === 200)).toHaveLength(19);
  expect(new Set(results.map(r => r.body.id)).size).toBe(1);
  expect(await history(results[0].body.id)).toHaveLength(1);
});
it('picks one winner for competing payloads', async () => {
  const key = randomUUID();
  const results = await Promise.all([create(key), create(key, { ...body, delivery_lat: 1 })]);
  expect(results.map(r => r.status).sort()).toEqual([201, 409]);
});

it('gates acceptance on the persisted payment state and rejects paid flags', async () => {
  const id = await placed();
  await change(id, shop, 'ACCEPTED', { paid: true }).expect(400);
  await change(id, shop, 'ACCEPTED').expect(409, { error: { code: 'PAYMENT_REQUIRED' } });
  expect(await history(id)).toHaveLength(1);
  await pay(id);
  const accepted = (await change(id, shop, 'ACCEPTED').expect(200)).body;
  expect(accepted.accepted_at).toBeTruthy();
  expect(accepted.payment_status).toBe('SUCCESS');
  await change(id, shop, 'ACCEPTED').expect(200, accepted);
  expect(await history(id)).toHaveLength(2);
});
it('rejects skipped states, invalid public states and assignment input', async () => {
  const id = await placed();
  await change(id, shop, 'READY').expect(409);
  await change(id, shop, 'ASSIGNED').expect(400);
  await change(id, shop, 'ACCEPTED', { assigned_rider_id: rider.id }).expect(400);
  await change(id, shop, 'ACCEPTED', { reason: 'invalid' }).expect(400);
});
it('checks action permissions for owners, administrators and repeats', async () => {
  const id = await accepted();
  for (const actor of [customer, admin]) {
    await change(id, actor, 'ACCEPTED').expect(403);
    await change(id, actor, 'READY').expect(403);
  }
  await change(id, shop, 'PICKED_UP').expect(403);
  await cancel(id).expect(409);
  await change(id, rival, 'READY').expect(404);
  await cancel(id, other).expect(404);
  await cancel(id, admin).expect(200);
});
it('rejects pickup without assignment, backward transitions and customer cancellation after acceptance', async () => {
  const id = await ready();
  await change(id, rider, 'PICKED_UP').expect(404);
  await change(id, shop, 'ACCEPTED').expect(409);
  await cancel(id).expect(409);
});

it('records one READY event and history under concurrent requests and repeats', async () => {
  const id = await accepted();
  const results = await Promise.all(Array.from({ length: 8 }, () => change(id, shop, 'READY').expect(200)));
  expect(new Set(results.map(r => r.body.ready_at)).size).toBe(1);
  expect(results[0].body.ready_at).toBeTruthy();
  await change(id, shop, 'READY').expect(200);
  expect(await events(id)).toMatchObject([{ event_type: 'ORDER_READY', status: 'PENDING',
    payload: { order_id: id, restaurant_id: shop.id } }]);
  expect((await history(id)).map(h => h.new_status)).toEqual(['PLACED', 'ACCEPTED', 'READY']);
});

it('enforces private reads for all roles and rider writes', async () => {
  const id = await ready();
  await assign(id);
  try {
    for (const actor of [customer, shop, rider, admin]) {
      const result = await get(id, actor).expect(200);
      expect(result.body).toMatchObject({ id, assigned_rider_id: rider.id, status: 'READY', total: 50000 });
    }
    for (const actor of [other, rival, second]) await get(id, actor).expect(404);
    await change(id, second, 'PICKED_UP').expect(404);
    await change(id, rider, 'READY').expect(403);
    await change(id, rider, 'ACCEPTED').expect(403);
    await change(id, rider, 'DELIVERED').expect(409);
    await cancel(id, rider).expect(403);
  } finally {
    await cancel(id, shop).expect(200);
  }
});
it('returns 404 for invalid and absent IDs', async () => {
  for (const id of ['invalid', randomUUID()]) {
    await get(id).expect(404, { error: { code: 'NOT_FOUND' } });
    await change(id, shop, 'READY').expect(404);
  }
});

it('records cancellation actor, reason and time once, then rejects further transitions', async () => {
  const id = await placed();
  await change(id, customer, 'CANCELLED').expect(400);
  await change(id, customer, 'CANCELLED', { reason: '   ' }).expect(400);
  const { body: result } = await cancel(id).expect(200);
  expect(result.cancelled_at).toBeTruthy();
  expect(result.cancellation_reason).toBe('Changed plans');
  await cancel(id).expect(200, result);
  await change(id, shop, 'ACCEPTED').expect(409);
  await change(id, shop, 'READY').expect(409);
  const [initial, last] = await history(id);
  expect(last).toMatchObject({ actor_user_id: initial.actor_user_id, previous_status: 'PLACED',
    new_status: 'CANCELLED', reason: 'Changed plans' });
  expect(await history(id)).toHaveLength(2);
});
it('cancels pending offers, preserves accepted offers and releases a slot once', async () => {
  const id = await ready();
  await assign(id);
  await rows(`INSERT INTO dispatch_offers (order_id,rider_id,status)
    VALUES ($1,$2,'ACCEPTED'),($1,$3,'PENDING')`, id, rider.id, second.id);
  await Promise.all([cancel(id, shop).expect(200), cancel(id, admin).expect(200)]);
  await cancel(id, shop).expect(200);
  expect(await load(rider)).toBe(0);
  expect((await rows('SELECT status FROM dispatch_offers WHERE order_id=$1 ORDER BY status', id))
    .map(r => r.status)).toEqual(['ACCEPTED', 'CANCELLED']);
  expect((await events(id))[0].status).toBe('PROCESSED');
  expect((await history(id)).filter(h => h.new_status === 'CANCELLED')).toHaveLength(1);
});
it('serializes terminal delivery retries and disallows cancellation after pickup', async () => {
  const id = await picked();
  expect((await get(id).expect(200)).body.picked_up_at).toBeTruthy();
  for (const actor of [shop, admin, customer]) await cancel(id, actor).expect(409);
  const results = await Promise.all(Array.from({ length: 6 }, () => change(id, rider, 'DELIVERED').expect(200)));
  expect(results[0].body.delivered_at).toBeTruthy();
  expect(results[0].body.assigned_rider_id).toBe(rider.id);
  await change(id, rider, 'DELIVERED').expect(200);
  await change(id, rider, 'PICKED_UP').expect(409);
  expect(await load(rider)).toBe(0);
  expect(await history(id)).toHaveLength(5);
});
it('serializes releases on two orders assigned to the same rider', async () => {
  const a = await picked();
  const b = await picked();
  expect(await load(rider)).toBe(2);
  await Promise.all([a,b].map(id => change(id, rider, 'DELIVERED').expect(200)));
  expect(await load(rider)).toBe(0);
});
it('rejects inconsistent loads and rolls back cancellation side effects', async () => {
  const id = await ready();
  await assign(id);
  await rows("INSERT INTO dispatch_offers (order_id,rider_id) VALUES ($1,$2)", id, second.id);
  for (const n of [0, 2]) {
    await rows('UPDATE riders SET active_load=$2 WHERE id=$1', rider.id, n);
    await cancel(id, shop).expect(409, { error: { code: 'RIDER_LOAD_INCONSISTENT' } });
    expect((await get(id)).body.status).toBe('READY');
    expect((await events(id))[0].status).toBe('PENDING');
    expect((await rows('SELECT status FROM dispatch_offers WHERE order_id=$1', id))[0].status).toBe('PENDING');
  }
  await rows('UPDATE riders SET active_load=1 WHERE id=$1', rider.id);
  await cancel(id, shop).expect(200);
});
it('serializes competing restaurant acceptance and customer cancellation', async () => {
  const id = await placed();
  await pay(id);
  const results = await Promise.all([cancel(id), change(id, shop, 'ACCEPTED')]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(await history(id)).toHaveLength(2);
  expect((await get(id)).body.status).toBe(results.find(r => r.status === 200).body.status);
});
it('serializes pickup against cancellation', async () => {
  const id = await ready();
  await assign(id);
  const results = await Promise.all([cancel(id, shop), change(id, rider, 'PICKED_UP')]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  const pickedUp = results[1].status === 200;
  expect(await load(rider)).toBe(pickedUp ? 1 : 0);
  if (pickedUp) await change(id, rider, 'DELIVERED').expect(200);
});

it('never leaves a pending dispatch when READY races restaurant cancellation', async () => {
  const id = await accepted();
  const [readyResult] = await Promise.all([
    change(id, shop, 'READY'), cancel(id, shop).expect(200),
  ]);
  expect([200, 409]).toContain(readyResult.status);
  expect((await get(id)).body.status).toBe('CANCELLED');
  expect((await events(id)).map(event => event.status))
    .toEqual(readyResult.status === 200 ? ['PROCESSED'] : []);
  await change(id, shop, 'READY').expect(409);
});

it('rechecks the locked order when an assignment fixture commits during cancellation', async () => {
  const id = await ready();
  const writer = await pool.connect();
  let request;
  try {
    await writer.query('BEGIN');
    await writer.query('UPDATE orders SET assigned_rider_id=$2,assigned_at=now() WHERE id=$1', [id, rider.id]);
    await writer.query('UPDATE riders SET active_load=active_load+1 WHERE id=$1', [rider.id]);
    request = cancel(id, shop).then(response => response.status);
    const deadline = Date.now() + 2000;
    let blocked = false;
    while (!blocked && Date.now() < deadline) {
      const [state] = await rows(
        'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked',
        writer.processID);
      blocked = state.blocked;
      if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(blocked).toBe(true);
    await writer.query('COMMIT');
  } catch (error) {
    await writer.query('ROLLBACK');
    throw error;
  } finally {
    writer.release();
  }
  expect(await request).toBe(200);
  expect(await load(rider)).toBe(0);
  expect((await get(id)).body).toMatchObject({ status: 'CANCELLED', assigned_rider_id: rider.id });
});

it('rolls back idempotency and order on history failure', async () => {
  const key = randomUUID();
  const count = async () => (await rows('SELECT count(*) AS n FROM orders'))[0].n;
  const before = await count();
  await rows('ALTER TABLE order_status_history ADD CONSTRAINT history_failure CHECK (false) NOT VALID');
  try {
    await create(key).expect(500, { error: { code: 'INTERNAL_ERROR' } });
    expect(await count()).toBe(before);
    expect(await rows('SELECT * FROM idempotency_keys WHERE idempotency_key=$1', key)).toHaveLength(0);
  } finally {
    await rows('ALTER TABLE order_status_history DROP CONSTRAINT history_failure');
  }
  await create(key).expect(201);
});
it('rolls back READY and history if the outbox write fails', async () => {
  const id = await accepted();
  await rows('ALTER TABLE outbox_events ADD CONSTRAINT outbox_failure CHECK (false) NOT VALID');
  try {
    await change(id, shop, 'READY').expect(500);
    expect((await get(id)).body).toMatchObject({ status: 'ACCEPTED', ready_at: null });
    expect(await history(id)).toHaveLength(2);
    expect(await events(id)).toHaveLength(0);
  } finally {
    await rows('ALTER TABLE outbox_events DROP CONSTRAINT outbox_failure');
  }
});
it('rolls back delivery and capacity if history insertion fails', async () => {
  const id = await picked();
  await rows('ALTER TABLE order_status_history ADD CONSTRAINT history_failure CHECK (false) NOT VALID');
  try {
    await change(id, rider, 'DELIVERED').expect(500);
    expect(await load(rider)).toBe(1);
    expect((await get(id)).body.status).toBe('PICKED_UP');
  } finally {
    await rows('ALTER TABLE order_status_history DROP CONSTRAINT history_failure');
  }
  await change(id, rider, 'DELIVERED').expect(200);
});
it('publishes all order operations alongside auth and evaluation documentation', async () => {
  const { body: doc } = await api.get('/docs/openapi.json').expect(200);
  for (const route of [path, path + '/{id}', path + '/{id}/status', '/api/auth/me', '/api/eval/actors']) {
    expect(doc.paths[route]).toBeDefined();
  }
  expect(doc.paths[path].post.parameters[0].required).toBe(true);
});

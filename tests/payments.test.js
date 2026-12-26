import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { evaluationDatabase } from './support/evaluation-db.js';

const secret = randomBytes(32).toString('hex');
const config = {
  NODE_ENV: 'test', BCRYPT_ROUNDS: 4, JWT_SECRET: randomBytes(32).toString('hex'),
  DATABASE_URL: 'postgresql://localhost:5433/test', REDIS_URL: 'redis://localhost:6380',
  ENABLE_EVAL_ENDPOINTS: 'true', AUTH_RATE_LIMIT: 1, PAYMENT_WEBHOOK_SECRET: secret,
};
const logger = { info: vi.fn(), error: vi.fn() };
const path = '/api/payments/webhook';
const ok = { received: true };
const invalid = { error: { code: 'INVALID_WEBHOOK_SIGNATURE' } };
const now = () => Math.floor(Date.now() / 1000);
let db, pool, api, customer, restaurant;
const client = overrides => request(createApp({ pool, logger, env: parseEnv({ ...config, ...overrides }) }));
const rows = async (sql, ...params) => (await pool.query(sql, params)).rows;
const events = id => rows('SELECT * FROM webhook_events WHERE order_id=$1', id);
const payments = id => rows('SELECT * FROM payments WHERE order_id=$1', id);
const bearer = actor => 'Bearer ' + actor.token;
const read = async id => (await api.get('/api/orders/' + id)
  .set('Authorization', bearer(customer)).expect(200)).body;
const change = (id, status) => api.post('/api/orders/' + id + '/status')
  .set('Authorization', bearer(status === 'CANCELLED' ? customer : restaurant))
  .send(status === 'CANCELLED' ? { status, reason: 'Customer cancelled' } : { status });
async function order(amount = 50000) {
  const { body } = await api.post('/api/orders').set('Authorization', bearer(customer))
    .set('Idempotency-Key', randomUUID()).send({ restaurant_id: restaurant.id,
      items: [{ name: 'Pizza', quantity: 1, unit_price: amount }], delivery_lat: 28, delivery_lng: 77,
    }).expect(201);
  expect(body).toMatchObject({ status: 'PLACED', payment_status: 'PENDING', total: amount });
  return body.id;
}
const event = (id, amount = 50000) => ({
  id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: { order_id: id, amount },
});
function sign(raw, t = now(), key = secret) {
  const digest = createHmac('sha256', key).update(Buffer.concat([Buffer.from(t + '.'), Buffer.from(raw)]));
  return 't=' + t + ',v1=' + digest.digest('hex');
}
const send = (raw, signature = sign(raw), agent = api) =>
  agent.post(path).type('application/json').set('X-Signature', signature).send(raw);
const deliver = data => send(JSON.stringify(data));
async function unpaid(id) {
  expect(await events(id)).toHaveLength(0);
  expect(await payments(id)).toHaveLength(0);
  expect((await read(id)).payment_status).toBe('PENDING');
}

beforeAll(async () => {
  db = await evaluationDatabase();
  pool = db.pool;
  api = client();
  const { body } = await api.post('/api/eval/actors').send({ customers: 1, restaurants: 1, riders: 0,
    near: { lat: 28, lng: 77 }, rider_capacity: 2 }).expect(200);
  [customer] = body.customers;
  [restaurant] = body.restaurants;
});
afterAll(async () => db?.close());

it('uses the public order, payment and restaurant APIs through READY with one dispatch event', async () => {
  const id = await order();
  await change(id, 'ACCEPTED').expect(409, { error: { code: 'PAYMENT_REQUIRED' } });
  const payment = event(id);
  await deliver(payment).expect('Cache-Control', 'no-store').expect(200, ok);
  expect(await read(id)).toMatchObject({ status: 'PLACED', payment_status: 'SUCCESS', assigned_rider_id: null });
  expect(await payments(id)).toMatchObject([{ amount_minor: 50000, status: 'SUCCESS', provider_payment_id: null }]);
  await change(id, 'ACCEPTED').expect(200);
  await change(id, 'READY').expect(200);
  await deliver(payment).expect(200, ok);
  expect((await read(id)).status).toBe('READY');
  expect(await events(id)).toHaveLength(1);
  expect(await payments(id)).toHaveLength(1);
  expect(await rows('SELECT event_type,payload FROM outbox_events WHERE aggregate_id=$1', id))
    .toEqual([{ event_type: 'ORDER_READY', payload: { order_id: id, restaurant_id: restaurant.id } }]);
  expect(await rows('SELECT new_status FROM order_status_history WHERE order_id=$1 ORDER BY created_at', id))
    .toEqual(['PLACED', 'ACCEPTED', 'READY'].map(new_status => ({ new_status })));
});

it('rejects missing authentication without querying PostgreSQL', async () => {
  const checkout = vi.fn();
  pool.on('acquire', checkout);
  try {
    await api.post(path).type('json').send('{').expect('Cache-Control', 'no-store').expect(401, invalid);
    expect(checkout).not.toHaveBeenCalled();
  } finally {
    pool.off('acquire', checkout);
  }
});
it.each([undefined, ''])('fails closed with unconfigured secret %#', async value => {
  const raw = JSON.stringify(event(randomUUID()));
  await send(raw, sign(raw), client({ PAYMENT_WEBHOOK_SECRET: value }))
    .expect(503, { error: { code: 'WEBHOOK_NOT_CONFIGURED' } });
});
it.each(['short', '                     ', ' space-at-the-front'])('rejects unsafe configured secret %#', value =>
  expect(() => parseEnv({ ...config, PAYMENT_WEBHOOK_SECRET: value })).toThrow('PAYMENT_WEBHOOK_SECRET'));
it.each([0, -1, 1.5, 3601, 'bad'])('rejects invalid tolerance %#', value =>
  expect(() => parseEnv({ ...config, PAYMENT_WEBHOOK_TOLERANCE_SECONDS: value })).toThrow('TOLERANCE'));
it('defaults to 300 seconds and honors custom tolerance', async () => {
  expect(parseEnv(config).PAYMENT_WEBHOOK_TOLERANCE_SECONDS).toBe(300);
  await send('{', sign('{', now() - 10), client({ PAYMENT_WEBHOOK_TOLERANCE_SECONDS: '5' })).expect(401);
});
const hex = 'a'.repeat(64);
it.each(['bad', 'v1=' + hex, 't=123', 't=123,v1=gg', 't=123,v1=' + 'g'.repeat(64),
  't=123,v1=' + hex.slice(1), 't=123,v1=' + hex + 'a', 't=123,v2=' + hex,
  't=abc,v1=' + hex, 't=1.5,v1=' + hex, 't=0123,v1=' + hex, 't=-123,v1=' + hex,
  't=123,t=123,v1=' + hex, 't=123,v1=' + hex + ',v1=' + hex, 't=123,v1=' + hex + ',foo=bar',
  't=123, v1=' + hex, 'v1=' + hex + ',t=123',
])('rejects malformed or ambiguous signature %# before parsing JSON', header =>
  send('{', header).expect(401, invalid));
it('rejects duplicate valid headers and repeated components', async () => {
  const raw = JSON.stringify(event(randomUUID()));
  const header = sign(raw);
  await send(raw, [header, header]).expect(401, invalid);
  for (const part of header.split(',')) await send(raw, header + ',' + part).expect(401, invalid);
});
it.each([-310, 310])('rejects correctly signed requests outside tolerance %i', offset =>
  send('{', sign('{', now() + offset)).expect(401, { error: { code: 'INVALID_WEBHOOK_TIMESTAMP' } }));
it('rejects tampering, an incorrect secret and invalid digest without writes', async () => {
  const id = await order();
  const raw = JSON.stringify(event(id));
  await send(raw + ' ', sign(raw)).expect(401, invalid);
  await send(raw, sign(raw, now(), randomUUID())).expect(401, invalid);
  await send(raw, 't=' + now() + ',v1=' + hex).expect(401, invalid);
  await unpaid(id);
});
it('authenticates exact UTF-8 bytes, whitespace and property order, and fingerprints only those bytes', async () => {
  const id = await order();
  const data = { data: { amount: 50000, order_id: id }, type: 'payment.succeeded', id: 'événement_🍅' };
  const raw = JSON.stringify(data, null, 2) + '\r\n';
  const first = sign(raw, now() - 15);
  await send(raw, first).expect(200, ok);
  await send(raw, sign(raw)).expect(200, ok);
  await send(JSON.stringify(data), first).expect(401, invalid);
  await deliver(data).expect(409, { error: { code: 'WEBHOOK_EVENT_CONFLICT' } });
  expect(await events(id)).toMatchObject([{ provider_event_id: data.id,
    payload_hash: createHash('sha256').update(raw).digest('hex'), event_type: data.type }]);
  expect(await payments(id)).toHaveLength(1);
  const logs = JSON.stringify([logger.info.mock.calls, logger.error.mock.calls]);
  for (const field of [secret, first, data.id, customer.token]) expect(logs).not.toContain(field);
});
it('rejects malformed signed JSON', () => send('{').expect(400, { error: { code: 'INVALID_JSON' } }));
it('rejects invalid UTF-8 even if signed', () => {
  const bytes = Buffer.from([0xff, 0x7b]);
  return api.post(path).type('application/json').serialize(() => bytes).send(bytes)
    .set('X-Signature', sign(bytes)).expect(400, { error: { code: 'INVALID_JSON' } });
});
it('rejects payloads above 16 KiB', () => send(' '.repeat(16385)).expect(413));
it('requires application/json', () => api.post(path).type('text').send('{}').expect(415));
it('rejects compressed payloads', () => send('{}').set('Content-Encoding', 'gzip').expect(415));

it.each([{ id: undefined }, { id: '' }, { id: ' ' }, { id: 'a'.repeat(129) }, { id: 'bad\0' },
  { type: undefined }, { status: 'SUCCESS' }, { data: undefined }, { data: { amount: 50000 } },
  { data: { order_id: 'bad', amount: 50000 } }, { data: { order_id: randomUUID() } },
  ...[-1, 0.5, 2147483648, '50000', null].map(amount => ({ data: { order_id: randomUUID(), amount } })),
  { data: { order_id: randomUUID(), amount: 1, status: 'SUCCESS' } },
])('rejects invalid signed fields %#', patch =>
  deliver({ ...event(randomUUID()), ...patch }).expect(400, { error: { code: 'INVALID_REQUEST' } }));
it('rejects a fractional token that rounds to an integer', () =>
  send(JSON.stringify(event(randomUUID())).replace('"amount":50000', '"amount":50000.000000000001')).expect(400));
it('does not process unsupported event types', async () => {
  const id = await order();
  await deliver({ ...event(id), type: 'payment.failed' }).expect(400, { error: { code: 'UNSUPPORTED_EVENT_TYPE' } });
  await unpaid(id);
});
it('rejects absent orders without recording an event', async () => {
  const data = event(randomUUID());
  await deliver(data).expect(404, { error: { code: 'ORDER_NOT_FOUND' } });
  expect(await rows('SELECT * FROM webhook_events WHERE provider_event_id=$1', data.id)).toHaveLength(0);
});
it.each([49999, 50001])('rejects amount %i on unpaid and paid orders', async amount => {
  const id = await order();
  const mismatch = event(id, amount);
  await deliver(mismatch).expect(409, { error: { code: 'PAYMENT_AMOUNT_MISMATCH' } });
  await unpaid(id);
  await deliver(event(id)).expect(200);
  await deliver(mismatch).expect(409, { error: { code: 'PAYMENT_AMOUNT_MISMATCH' } });
  expect(await events(id)).toHaveLength(1);
  expect(await payments(id)).toHaveLength(1);
});
it.each([0, 2147483647])('supports exact integer bound %i', async amount => {
  const id = await order(amount);
  await deliver(event(id, amount)).expect(200, ok);
  expect((await payments(id))[0].amount_minor).toBe(amount);
});
it('rejects a reused ID targeting a different amount or order', async () => {
  const id = await order();
  const data = event(id);
  await deliver(data).expect(200);
  for (const patch of [event(id, 49999), event(await order()), event(randomUUID())]) {
    await deliver({ ...patch, id: data.id }).expect(409, { error: { code: 'WEBHOOK_EVENT_CONFLICT' } });
  }
});
it('records late success without resurrecting or dispatching a cancelled order', async () => {
  const id = await order();
  await change(id, 'CANCELLED').expect(200);
  await deliver(event(id)).expect(200);
  expect(await read(id)).toMatchObject({ status: 'CANCELLED', payment_status: 'SUCCESS',
    cancellation_reason: 'Customer cancelled' });
  await change(id, 'ACCEPTED').expect(409);
  expect(await rows('SELECT id FROM outbox_events WHERE aggregate_id=$1', id)).toHaveLength(0);
});

it.each([true, false])('handles concurrent success events, same ID = %s', async same => {
  const id = await order();
  const data = event(id);
  let peak = 0;
  const acquired = () => { peak = Math.max(peak, pool.totalCount - pool.idleCount); };
  pool.on('acquire', acquired);
  try {
    await Promise.all(Array.from({ length: 20 }, () => deliver(same ? data : event(id)).expect(200, ok)));
  } finally {
    pool.off('acquire', acquired);
  }
  expect(peak).toBeGreaterThan(1);
  expect(await events(id)).toHaveLength(same ? 1 : 20);
  expect(await payments(id)).toMatchObject([{ status: 'SUCCESS', amount_minor: 50000 }]);
  expect((await read(id)).payment_status).toBe('SUCCESS');
  expect(pool.idleCount).toBe(pool.totalCount);
});
it('resolves simultaneous event-ID conflicts across different orders', async () => {
  const a = event(await order());
  const b = { ...event(await order()), id: a.id };
  const responses = await Promise.all([deliver(a), deliver(b)]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
  await unpaid((responses[0].status === 409 ? a : b).data.order_id);
});
it('serializes payment against restaurant acceptance', async () => {
  const id = await order();
  const [, result] = await Promise.all([deliver(event(id)).expect(200), change(id, 'ACCEPTED')]);
  if (result.status === 409) {
    expect(result.body.error.code).toBe('PAYMENT_REQUIRED');
    await change(id, 'ACCEPTED').expect(200);
  } else {
    expect(result.status).toBe(200);
    expect(result.body.payment_status).toBe('SUCCESS');
  }
  expect(await read(id)).toMatchObject({ status: 'ACCEPTED', payment_status: 'SUCCESS' });
});
it('serializes payment against cancellation', async () => {
  const id = await order();
  await Promise.all([deliver(event(id)).expect(200), change(id, 'CANCELLED').expect(200)]);
  expect(await read(id)).toMatchObject({ status: 'CANCELLED', payment_status: 'SUCCESS' });
  expect(await payments(id)).toHaveLength(1);
  expect(await events(id)).toHaveLength(1);
});
it.each([
  ['payment insert', 'ALTER TABLE payments ADD CONSTRAINT test_fail CHECK (false) NOT VALID',
    'ALTER TABLE payments DROP CONSTRAINT test_fail'],
  ['order update', "ALTER TABLE orders ADD CONSTRAINT test_fail CHECK (payment_status <> 'SUCCESS') NOT VALID",
    'ALTER TABLE orders DROP CONSTRAINT test_fail'],
])('rolls back failed %s and permits the same event to retry', async (_, add, drop) => {
  const id = await order();
  const data = event(id);
  await rows(add);
  try {
    await deliver(data).expect(500, { error: { code: 'INTERNAL_ERROR' } });
    await unpaid(id);
    expect(pool.idleCount).toBe(pool.totalCount);
  } finally {
    await rows(drop);
  }
  await deliver(data).expect(200, ok);
  expect(await payments(id)).toHaveLength(1);
  expect(await events(id)).toHaveLength(1);
});
it('never overwrites an inconsistent existing success', async () => {
  const id = await order();
  await deliver(event(id)).expect(200);
  await rows('UPDATE payments SET amount_minor=123 WHERE order_id=$1', id);
  await deliver(event(id)).expect(409, { error: { code: 'PAYMENT_STATE_CONFLICT' } });
  expect(await payments(id)).toMatchObject([{ amount_minor: 123 }]);
  expect(await events(id)).toHaveLength(1);
});
it('documents HMAC and explicitly omits bearer authentication', async () => {
  const { body } = await api.get('/docs/openapi.json').expect(200);
  const spec = body.paths[path].post;
  expect(spec.security).toEqual([]);
  expect(spec.parameters[0]).toMatchObject({ in: 'header', name: 'X-Signature', required: true });
  expect(spec.description).toContain('HMAC-SHA256');
});

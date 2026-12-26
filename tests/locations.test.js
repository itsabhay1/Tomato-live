import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { locationFixture } from './support/location-fixture.js';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { provisionActor } from '../src/modules/auth/actors.js';
import { signToken } from '../src/modules/auth/credentials.js';
import { createLocationService } from '../src/modules/riders/service.js';
import { createLocationStore } from '../src/modules/riders/location-store.js';
import { startCleanup } from '../src/modules/riders/cleanup.js';

let f, api, pool, redis, keys, locations, store, riders, shop, customer, admin;
let clock = Date.now();
const point = { lat: 28.6139, lng: 77.209 };
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const path = id => '/api/riders/' + id + '/location';
const post = (actor, id = actor.id, agent = api) =>
  agent.post(path(id)).set('Authorization', 'Bearer ' + actor.token);
const ping = (actor, body = point) => post(actor).send(body);
const find = options => locations.findNearbyRiders({ ...point, ...options });
const profile = async id => (await pool.query('SELECT * FROM riders WHERE id=$1', [id])).rows[0];
const unavailable = { error: { code: 'LOCATION_SERVICE_UNAVAILABLE' } };
const positions = async id => {
  const [[lng, lat]] = await redis.geopos(keys.geo, id);
  return { lat: Number(lat), lng: Number(lng) };
};

beforeAll(async () => {
  f = await locationFixture({ logger, now: () => clock });
  ({ pool, redis, keys, locations } = f);
  store = createLocationStore(f);
  api = request(f.app);
  const { body } = await api.post('/api/eval/actors').send({
    riders: 30, customers: 1, restaurants: 1, near: point, rider_capacity: 2,
  }).expect(200);
  riders = body.riders;
  [shop] = body.restaurants;
  [customer] = body.customers;
  const user = await provisionActor(pool, f.env, {
    email: 'admin@example.test', name: 'Test', role: 'ADMIN',
  }, { tokenOnly: true });
  admin = { token: signToken(user, f.env) };
}, 15000);

beforeEach(async () => {
  clock += 1000;
  await redis.unlink(keys.geo, keys.seen, ...riders.map(r => keys.location(r.id)));
  await pool.query('UPDATE riders SET is_available=false, active_load=0');
});

afterAll(async () => {
  if (!f) return;
  try {
    expect(pool.idleCount).toBe(pool.totalCount);
    expect(await redis.pubsub('NUMSUB', keys.channel)).toEqual([keys.channel, 0]);
  } finally {
    await f.close();
  }
  expect(pool.totalCount).toBe(0);
  expect(['end', 'close']).toContain(redis.status);
});

it('activates an evaluation rider and returns a sanitized location', async () => {
  const r = riders[0];
  expect((await profile(r.id)).is_available).toBe(false);
  await ping(r).expect('Cache-Control', 'no-store').expect(200, {
    rider_id: r.id, ...point, online: true, updated_at: new Date(clock).toISOString(),
  });
  expect(await profile(r.id)).toMatchObject({ capacity: 2, active_load: 0, is_available: true });
  expect(await find()).toMatchObject([{ rider_id: r.id, ...point, age_ms: 0, online: true }]);
  const log = JSON.stringify(logger.info.mock.calls);
  expect(log).not.toContain(r.token);
  expect(log).not.toContain(String(point.lat));
});

it('rejects missing, malformed and expired credentials', async () => {
  const r = riders[0];
  await api.post(path(r.id)).send(point).expect(401);
  await post({ token: 'bad' }, r.id).send(point).expect(401);
  const token = jwt.sign({ ...jwt.decode(r.token), exp: 1 }, f.env.JWT_SECRET);
  await post({ token }, r.id).send(point).expect(401);
  expect(await redis.exists(keys.geo)).toBe(0);
});
it('rejects customer, restaurant and administrator tokens', async () => {
  for (const actor of [shop, customer, admin]) {
    await post(actor, riders[0].id).send(point).expect(403);
  }
});
it('rejects another profile, the user UUID and invalid IDs', async () => {
  const r = riders[0];
  await post(r, riders[1].id).send(point).expect(403);
  await post(r, jwt.decode(r.token).sub).send(point).expect(403);
  await post(r, 'bad:key').send(point).expect(400);
  expect(await redis.exists(keys.geo, keys.seen)).toBe(0);
});
it.each([{ lat: 0 }, { lng: 0 }, { lat: null, lng: 0 }, { lat: 1, lng: '2' },
  { lat: '0', lng: 0 }, { lat: [], lng: 0 }, { lat: 0, lng: {} }, [],
  { lat: 0, lng: -180.01 }, { lat: 0, lng: 181 }, { lat: 85.05112879, lng: 0 },
  { lat: -85.05112879, lng: 0 }, { lat: 90, lng: 0 }, { ...point, rider_id: randomUUID() },
  { ...point, timestamp: Date.now() }, { ...point, extra: false }])('rejects invalid body %# without writes', async body => {
  await ping(riders[0], body).expect(400);
  expect(await redis.exists(keys.geo, keys.seen, keys.location(riders[0].id))).toBe(0);
  expect((await profile(riders[0].id)).is_available).toBe(false);
});
it('rejects malformed, nonfinite and oversized JSON', async () => {
  await post(riders[0]).type('json').send('{').expect(400);
  await post(riders[0]).type('json').send('{"lat":1e999,"lng":0}').expect(400);
  await ping(riders[0], { ...point, padding: 'x'.repeat(1024) }).expect(413);
});
it.each([[0,0], [85.05112878,180], [-85.05112878,-180], [10,-170]])
  ('indexes latitude %s longitude %s in the right order', async (lat, lng) => {
    const r = riders[0];
    await ping(r, { lat, lng }).expect(200);
    const pos = await positions(r.id);
    expect(pos.lat).toBeCloseTo(lat, 5);
    expect(pos.lng).toBeCloseTo(lng, 5);
    expect(await find({ lat, lng })).toMatchObject([{ rider_id: r.id, lat, lng }]);
  });

it('replaces one position, refreshes TTL and avoids further PostgreSQL writes', async () => {
  const r = riders[0];
  expect(await locations.getRiderLocation(r.id)).toBeNull();
  await ping(r).expect(200);
  const before = await profile(r.id);
  await redis.expire(keys.location(r.id), 5);
  clock += 5000;
  await ping(r, { lat: 20, lng: 100 }).expect(200);
  expect(await profile(r.id)).toEqual(before);
  expect(await redis.zcard(keys.geo)).toBe(1);
  expect(await redis.zcard(keys.seen)).toBe(1);
  expect(await redis.zscore(keys.seen, r.id)).toBe(String(clock));
  expect(await redis.ttl(keys.location(r.id))).toBeGreaterThanOrEqual(119);
  expect(JSON.parse(await redis.get(keys.location(r.id)))).toMatchObject({ timestamp: clock, lat: 20, lng: 100 });
  expect((await positions(r.id)).lng).toBeCloseTo(100, 5);
  expect(await find()).toEqual([]);
  clock += 5;
  expect(await locations.getRiderLocation(r.id)).toEqual({
    rider_id: r.id, age_ms: 5, last_seen_ms: clock - 5, online: true, lat: 20, lng: 100,
  });
});

it('handles 40 simultaneous HTTP updates without corrupting a live assignment', async () => {
  const r = riders[0];
  const { rows: [order] } = await pool.query(
    `INSERT INTO orders (customer_id,restaurant_id,assigned_rider_id,total_minor,delivery_latitude,delivery_longitude,status)
     VALUES ($1,$2,$3,1,0,0,'READY') RETURNING id`, [customer.id, shop.id, r.id]);
  await pool.query('UPDATE riders SET active_load=1 WHERE id=$1', [r.id]);
  const replies = await Promise.all(Array.from({ length: 40 }, (_, lat) => ping(r, { ...point, lat }).expect(200)));
  expect(await redis.zcard(keys.geo)).toBe(1);
  const latest = JSON.parse(await redis.get(keys.location(r.id)));
  expect(latest.sequence).toBe(39);
  expect(replies.some(reply => reply.body.lat === latest.lat)).toBe(true);
  expect((await positions(r.id)).lat).toBeCloseTo(latest.lat, 5);
  expect(Number(await redis.zscore(keys.seen, r.id))).toBe(latest.timestamp);
  expect(await profile(r.id)).toMatchObject({ capacity: 2, active_load: 1 });
  expect((await pool.query('SELECT assigned_rider_id FROM orders WHERE id=$1', [order.id])).rows[0]
    .assigned_rider_id).toBe(r.id);
});
it('publishes only accepted pings, never a superseded or invalid update', async () => {
  const sub = redis.duplicate();
  const messages = [];
  sub.on('message', (_, message) => messages.push(JSON.parse(message)));
  try {
    await once(sub, 'ready');
    await sub.subscribe(keys.channel);
    const r = riders[0];
    const old = locations.receipt();
    clock += 10;
    await ping(r).expect(200);
    await ping(r, { lat: 123, lng: 0 }).expect(400);
    const reply = await locations.updateLocation(r.id, { lat: 5, lng: 1 }, true, old);
    expect(reply).toMatchObject(point);
    await sub.ping();
    expect(messages).toEqual([{ type: 'RIDER_LOCATION_UPDATED', rider_id: r.id, ...point, timestamp: clock, sequence: 0 }]);
    expect((await positions(r.id)).lat).toBeCloseTo(point.lat, 5);
  } finally {
    sub.disconnect();
  }
});

it('rejects a ping delayed through the offline threshold before activating an unavailable rider', async () => {
  const r = riders[0];
  const stamp = locations.receipt();
  clock += 60000;
  await expect(locations.updateLocation(r.id, point, false, stamp))
    .rejects.toMatchObject({ status: 409, code: 'STALE_LOCATION' });
  expect((await profile(r.id)).is_available).toBe(false);
  expect(await redis.exists(keys.geo, keys.seen, keys.location(r.id))).toBe(0);
});

it('excludes riders exactly at timeout before cleanup and a fresh ping restores presence', async () => {
  const r = riders[0];
  await ping(r).expect(200);
  clock += 59999;
  expect(await find()).toHaveLength(1);
  clock++;
  expect(await locations.getRiderLocation(r.id)).toMatchObject({ online: false, age_ms: 60000 });
  expect(await find()).toEqual([]);
  expect(await redis.zcard(keys.geo)).toBe(1);
  await ping(r).expect(200);
  expect(await find()).toHaveLength(1);
});
it('removes only stale records in bounded idempotent batches', async () => {
  const limited = createLocationService({ ...f, env: { ...f.env, RIDER_STALE_CLEANUP_BATCH_SIZE: 2 } });
  for (const r of riders.slice(0,3)) await ping(r).expect(200);
  clock += 60000;
  await ping(riders[3]).expect(200);
  expect(await limited.cleanupStale()).toBe(2);
  expect(await limited.cleanupStale()).toBe(1);
  expect(await limited.cleanupStale()).toBe(0);
  expect(await redis.zcard(keys.geo)).toBe(1);
  expect(await redis.zcard(keys.seen)).toBe(1);
  expect(await redis.exists(keys.location(riders[0].id))).toBe(0);
  expect(await locations.getRiderLocation(riders[0].id)).toBeNull();
  expect((await profile(riders[0].id)).is_available).toBe(true);
  expect((await find())[0].rider_id).toBe(riders[3].id);
});
it('rechecks stale snapshots after fresh writes and between concurrent cleaners', async () => {
  const r = riders[0];
  await ping(r).expect(200);
  clock += 60000;
  const candidates = await store.staleIds();
  expect(candidates).toEqual([r.id]);
  await ping(r).expect(200);
  expect(await store.removeStale(candidates)).toBe(0);
  clock += 60000;
  await Promise.all([locations.cleanupStale(), locations.cleanupStale(), ping(r).expect(200)]);
  expect((await find())[0].rider_id).toBe(r.id);
});
it('returns nearest eligible riders using one SQL batch without mutations', async () => {
  const group = riders.slice(0,6);
  for (const [i,r] of group.entries()) await ping(r, { ...point, lat: point.lat + i * 0.001 }).expect(200);
  await pool.query('UPDATE riders SET active_load=capacity WHERE id=$1', [group[0].id]);
  await pool.query('UPDATE riders SET is_available=false WHERE id=$1', [group[1].id]);
  const before = await profile(group[0].id);
  let queries = 0;
  const count = () => queries++;
  pool.on('acquire', count);
  try {
    const result = await find({ limit: 2 });
    expect(result.map(x => x.rider_id)).toEqual([group[2].id, group[3].id]);
    expect(result[0].distance_km).toBeLessThan(result[1].distance_km);
    expect(result[0].distance_km).toBeCloseTo(0.222, 2);
    expect(queries).toBe(1);
  } finally {
    pool.off('acquire', count);
  }
  expect(await profile(group[0].id)).toEqual(before);
  expect(await find({ radiusKm: 0.1 })).toEqual([]);
});
it('expands past nearer filtered profiles while respecting the scan ceiling', async () => {
  for (const [i,r] of riders.slice(0,20).entries()) {
    await ping(r, { ...point, lat: point.lat + i * 0.0002 }).expect(200);
  }
  await pool.query('UPDATE riders SET is_available=false WHERE id=ANY($1::uuid[])', [riders.slice(0,19).map(r => r.id)]);
  expect((await find({ limit: 1 }))[0].rider_id).toBe(riders[19].id);
  const capped = createLocationService({ ...f, env: { ...f.env, DISPATCH_MAX_CANDIDATES: 1, DISPATCH_MAX_GEO_SCAN: 16 } });
  expect(await capped.findNearbyRiders(point)).toEqual([]);
});
it('excludes missing profiles, metadata, mismatched scores and moved GEO points', async () => {
  const absent = randomUUID();
  await locations.updateLocation(absent, point, true, locations.receipt());
  for (const r of riders.slice(0,3)) await ping(r).expect(200);
  await redis.unlink(keys.location(riders[0].id));
  await redis.zadd(keys.seen, clock - 10, riders[1].id);
  await redis.geoadd(keys.geo, point.lng + 0.001, point.lat, riders[2].id);
  expect(await find()).toEqual([]);
  await redis.unlink(keys.location(absent));
});
it('validates search bounds and rejects untrusted IDs before key construction', async () => {
  for (const args of [{ limit: 0 }, { limit: 51 }, { radiusKm: Infinity }, { radiusKm: -1 }, { lat: 90 }]) {
    await expect(find(args)).rejects.toThrow();
  }
  await expect(locations.getRiderLocation('*')).rejects.toThrow();
});
it('preflights wrong Redis types before writing GEO and recovers after repair', async () => {
  const r = riders[0];
  await redis.set(keys.seen, 'corrupt');
  await ping(r).expect(503, unavailable);
  expect(await redis.exists(keys.geo, keys.location(r.id))).toBe(0);
  await redis.unlink(keys.seen);
  await ping(r).expect(200);
  expect(await find()).toHaveLength(1);
});
it('returns 503 on an unavailable command connection and preserves health', async () => {
  const offline = redis.duplicate({ lazyConnect: true });
  offline.disconnect();
  const agent = request(createApp({ ...f, redis: offline, locations: createLocationService({ ...f, redis: offline }) }));
  await post(riders[0], riders[0].id, agent).send(point).timeout(3000).expect(503, unavailable);
  await agent.get('/health').expect(200);
  await agent.get('/ready').expect(503);
  expect(await redis.exists(keys.geo)).toBe(0);
});
it('retries failed PostgreSQL activation without writing a false heartbeat', async () => {
  const r = riders[0];
  await pool.query('ALTER TABLE riders ADD CONSTRAINT test_failure CHECK (NOT is_available) NOT VALID');
  try {
    await ping(r).expect(503, unavailable);
    expect(await redis.exists(keys.geo)).toBe(0);
  } finally {
    await pool.query('ALTER TABLE riders DROP CONSTRAINT test_failure');
  }
  await ping(r).expect(200);
  expect(await find()).toHaveLength(1);
});
it('survives cleanup errors and stops scheduling on shutdown', async () => {
  await redis.set(keys.seen, 'corrupt');
  const warn = vi.fn();
  const stop = startCleanup(locations, { RIDER_STALE_CLEANUP_INTERVAL_MS: 100 }, { warn });
  try {
    await vi.waitFor(() => expect(warn).toHaveBeenCalled(), { timeout: 2000 });
  } finally {
    await stop();
  }
  const calls = warn.mock.calls.length;
  await sleep(230);
  expect(warn).toHaveBeenCalledTimes(calls);
  await api.get('/health').expect(200);
});
it('publishes only the authenticated write operation', async () => {
  const { body } = await api.get('/docs/openapi.json').expect(200);
  const doc = body.paths['/api/riders/{id}/location'];
  expect(Object.keys(doc)).toEqual(['post']);
  expect(doc.post.security).toEqual([{ bearerAuth: [] }]);
  await api.get(path(riders[0].id)).expect(404);
});
it.each([
  { RIDER_OFFLINE_TIMEOUT_SECONDS: 0 }, { RIDER_LOCATION_TTL_SECONDS: 59 },
  { RIDER_STALE_CLEANUP_INTERVAL_MS: -1 }, { RIDER_STALE_CLEANUP_BATCH_SIZE: 1.5 },
  { RIDER_REDIS_NAMESPACE: 'x:*' }, { DISPATCH_SEARCH_RADIUS_KM: 'Infinity' },
  { DISPATCH_MAX_CANDIDATES: 0 }, { DISPATCH_MAX_GEO_SCAN: 49 },
])('rejects invalid configuration %#', patch => {
  expect(() => parseEnv({ ...f.env, ENABLE_EVAL_ENDPOINTS: 'true', JWT_EXPIRES_IN: '24h', ...patch })).toThrow();
});

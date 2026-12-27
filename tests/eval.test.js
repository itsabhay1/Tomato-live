import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import request from 'supertest';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { verifyToken } from '../src/modules/auth/credentials.js';
import { evaluationDatabase } from './support/evaluation-db.js';

const config = {
  NODE_ENV: 'test', BCRYPT_ROUNDS: 4, JWT_SECRET: randomBytes(32).toString('hex'),
  DATABASE_URL: 'postgresql://localhost:5433/test', REDIS_URL: 'redis://localhost:6380',
  AUTH_RATE_LIMIT: 1,
};
const env = parseEnv({ ...config, ENABLE_EVAL_ENDPOINTS: 'true' });
const logger = { info: vi.fn(), error: vi.fn() };
const redisAccess = vi.fn();
const redis = new Proxy({}, { get: redisAccess });
const path = '/api/eval/actors';
const input = { riders: 2, restaurants: 2, customers: 2, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 4 };
let db, pool, api;
const client = options => request(createApp({ pool, env: options, logger, redis }));
const post = changes => api.post(path).send({ ...input, ...changes });
const entries = result => Object.values(result).flat();
const userCount = async () => (await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n;

beforeAll(async () => {
  db = await evaluationDatabase();
  pool = db.pool;
  api = client(env);
});
afterAll(async () => db?.close());

it.each([undefined, 'false'])('hides route and both documentation views for flag %s', async flag => {
  const disabled = client(parseEnv({ ...config, ENABLE_EVAL_ENDPOINTS: flag }));
  await disabled.post(path).send(input).expect(404, { error: { code: 'NOT_FOUND' } });
  await disabled.post(path).type('json').send('{').expect(404);
  for (const doc of ['/docs/openapi.json', '/docs/swagger-ui-init.js']) {
    expect((await disabled.get(doc).expect(200)).text).not.toContain(path);
    expect((await api.get(doc).expect(200)).text).toContain(path);
  }
});

it.each(['TRUE', '0', 'yes', '', ' false '])('rejects invalid flag %s', value => {
  expect(() => parseEnv({ ...config, ENABLE_EVAL_ENDPOINTS: value })).toThrow('ENABLE_EVAL_ENDPOINTS');
});

it('returns exact profile fields, compatible JWTs and correct identities without auth', async () => {
  const { body } = await post().expect(200).expect('Cache-Control', 'no-store');
  expect(Object.keys(body).sort()).toEqual(['customers', 'restaurants', 'riders']);
  for (const [group, role] of [['riders', 'RIDER'], ['restaurants', 'RESTAURANT'], ['customers', 'CUSTOMER']]) {
    expect(body[group]).toHaveLength(input[group]);
    for (const item of body[group]) {
      expect(Object.keys(item).sort()).toEqual(group === 'riders' ? ['capacity', 'id', 'token'] : ['id', 'token']);
      expect(z.uuid().safeParse(item.id).success).toBe(true);
      const claims = verifyToken(item.token, env);
      expect(claims.role).toBe(role);
      expect(claims.profile_id).toBe(item.id);
      expect(claims.sub).not.toBe(item.id);
      const me = await api.get('/api/auth/me').set('Authorization', 'Bearer ' + item.token).expect(200);
      expect(me.body.user).toMatchObject({ role, id: claims.sub, profile_id: item.id });
      expect(me.body.profile.id).toBe(item.id);
      if (group === 'riders') {
        expect(item.capacity).toBe(4);
        expect(me.body.profile).toMatchObject({ capacity: 4, active_load: 0, is_available: false });
      }
    }
  }
  expect(JSON.stringify(body)).not.toMatch(/"(password|password_hash|email)":|@eval/i);
  expect(JSON.stringify(logger.info.mock.calls)).not.toContain(body.riders[0].token);
  expect(redisAccess).not.toHaveBeenCalled();
});

it.each([[90, 180], [-90, -180], [28.6139, 77.209]])('bounds restaurant locations near %i,%i', async (lat, lng) => {
  const { body } = await post({ near: { lat, lng }, riders: 0, customers: 0, restaurants: 10 }).expect(200);
  expect(body.riders).toEqual([]);
  expect(body.customers).toEqual([]);
  const { rows } = await pool.query('SELECT name,latitude,longitude FROM restaurants WHERE id=ANY($1::uuid[])',
    [body.restaurants.map(actor => actor.id)]);
  expect(new Set(rows.map(row => row.name)).size).toBe(10);
  for (const row of rows) {
    expect(Math.abs(row.latitude)).toBeLessThanOrEqual(90);
    expect(Math.abs(row.longitude)).toBeLessThanOrEqual(180);
    expect(Math.abs(row.latitude - lat)).toBeLessThanOrEqual(0.005001);
    expect(Math.abs((row.longitude - lng + 540) % 360 - 180)).toBeLessThanOrEqual(0.005001);
  }
});

it('allows all zero counts with no writes', async () => {
  const count = await userCount();
  await post({ riders: 0, customers: 0, restaurants: 0 }).expect(200,
    { riders: [], restaurants: [], customers: [] });
  expect(await userCount()).toBe(count);
});

it.each([
  { riders: -1 }, { restaurants: -1 }, { customers: -1 }, { riders: '2' }, { riders: 1.5 },
  { restaurants: 0.1 }, { customers: 1.9 }, { rider_capacity: 0 }, { rider_capacity: -1 },
  { rider_capacity: 1.5 }, { rider_capacity: 21 }, { near: { lat: 91, lng: 0 } },
  { near: { lat: 0, lng: -181 } }, { near: { ...input.near, extra: true } },
  { near: undefined }, { rider_capacity: undefined }, { admins: 1 }, { role: 'ADMIN' },
  { riders: 1001 }, { restaurants: 501 }, { customers: 1001 },
  { riders: 1000, customers: 1000, restaurants: 1 },
])('rejects invalid batch %#', changes => post(changes).expect(400, { error: { code: 'INVALID_REQUEST' } }));

it('rejects malformed JSON without caching', () => api.post(path).type('json').send('{')
  .expect('Cache-Control', 'no-store').expect(400, { error: { code: 'INVALID_JSON' } }));

it('enforces configured limits and exposes them in OpenAPI', async () => {
  const limited = client(parseEnv({ ...config, ENABLE_EVAL_ENDPOINTS: 'true', EVAL_MAX_RIDERS: '1' }));
  await limited.post(path).send(input).expect(400);
  const { body } = await limited.get('/docs/openapi.json').expect(200);
  expect(body.paths[path].post.requestBody.content['application/json'].schema.properties.riders.maximum).toBe(1);
});

it('keeps all repeated and concurrent actors and uses at most two pool clients at once', async () => {
  const before = await userCount();
  let current = 0;
  let peak = 0;
  const acquire = () => { peak = Math.max(++current, peak); };
  const release = () => { current--; };
  pool.on('acquire', acquire);
  pool.on('release', release);
  try {
    const first = await post().expect(200);
    const next = await Promise.all(Array.from({ length: 4 }, () => post().expect(200)));
    const actors = [first, ...next].flatMap(res => entries(res.body));
    expect(new Set(actors.map(a => a.id)).size).toBe(30);
    expect(new Set(actors.map(a => verifyToken(a.token, env).sub)).size).toBe(30);
    expect(await userCount()).toBe(before + 30);
    expect(peak).toBeLessThanOrEqual(2);
    expect(current).toBe(0);
  } finally {
    pool.off('acquire', acquire);
    pool.off('release', release);
  }
});

it('rolls back earlier riders and profiles on restaurant failure and releases the client', async () => {
  const counts = async () => (await pool.query(`SELECT
    (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM riders) AS riders,
    (SELECT count(*) FROM restaurants) AS restaurants, (SELECT count(*) FROM customers) AS customers`)).rows;
  const before = await counts();
  await pool.query('ALTER TABLE restaurants ADD CONSTRAINT test_failure CHECK (false) NOT VALID');
  try {
    await post().expect(500, { error: { code: 'INTERNAL_ERROR' } });
    expect(await counts()).toEqual(before);
    expect(pool.idleCount).toBe(pool.totalCount);
  } finally {
    await pool.query('ALTER TABLE restaurants DROP CONSTRAINT test_failure');
  }
  await post().expect(200);
});

it('provisions the full competition batch with verifiable tokens and no admins or Redis calls', async () => {
  const counts = { riders: 100, restaurants: 10, customers: 300 };
  const before = await userCount();
  const { body } = await post({ ...counts, rider_capacity: 2 }).expect(200);
  for (const [group, count] of Object.entries(counts)) expect(body[group]).toHaveLength(count);
  const ids = new Set();
  for (const actor of entries(body)) {
    const claims = verifyToken(actor.token, env);
    expect(claims.profile_id).toBe(actor.id);
    ids.add(claims.sub);
  }
  expect(ids.size).toBe(410);
  expect(await userCount()).toBe(before + 410);
  expect((await pool.query("SELECT id FROM users WHERE role='ADMIN'")).rowCount).toBe(0);
  expect(redisAccess).not.toHaveBeenCalled();
}, 30000);

it('chunks 410 actors into four bulk writes on a single transaction client',async()=>{
  const client=await pool.connect();
  const spy=vi.spyOn(client,'query');
  client.release();
  try {
    await post({riders:100,restaurants:10,customers:300}).expect(200);
    expect(spy.mock.calls.filter(([sql])=>String(sql).includes('INSERT INTO users')).length).toBe(4);
  } finally { spy.mockRestore(); }
});

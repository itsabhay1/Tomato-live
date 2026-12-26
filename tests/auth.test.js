import { randomUUID, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { parseEnv } from '../src/config/env.js';
import { migrate } from '../src/db/migrate.js';
import { createApp } from '../src/app.js';
import { provisionActor } from '../src/modules/auth/actors.js';
import { signToken, verifyToken } from '../src/modules/auth/credentials.js';
import { assertOrderAccess, assertOfferAccess, requireRole } from '../src/modules/auth/access.js';

const schema = 'auth_' + randomUUID().replaceAll('-', '');
const config = {
  NODE_ENV: 'test', JWT_SECRET: randomBytes(32).toString('hex'), BCRYPT_ROUNDS: 4,
  DATABASE_URL: 'postgresql://localhost:5433/test', REDIS_URL: 'redis://localhost:6380',
  AUTH_RATE_LIMIT: 500,
};
const env = parseEnv(config);
const logger = { info: vi.fn(), error: vi.fn() };
const password = randomBytes(16).toString('hex');
const credentials = { email: 'customer@example.test', password };
const input = { ...credentials, name: 'Alice' };
const unique = () => randomUUID() + '@example.test';
let pool, admin, created, api, customer, token;
const app = options => request(createApp({ pool, logger, env: { ...env, ...options } }));
const register = body => api.post('/api/auth/register').send(body);
const login = body => api.post('/api/auth/login').send(body);
const me = value => api.get('/api/auth/me').set('Authorization', 'Bearer ' + value);
const actor = (role, extra = {}) => provisionActor(pool, env,
  { name: 'Test', role, email: unique(), password, ...extra });
const context = user => ({ userId: user.id, role: user.role, profileId: user.profile_id });

beforeAll(async () => {
  if (existsSync('.env')) loadEnvFile('.env');
  const url = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.port !== '5433') {
    throw new Error('Expected local PostgreSQL on port 5433');
  }
  admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  await admin.query('CREATE SCHEMA ' + schema);
  created = true;
  url.searchParams.set('options', '-c search_path=' + schema);
  pool = new pg.Pool({ connectionString: url.href, max: 5 });
  const db = await pool.connect();
  try {
    expect((await db.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema);
    await migrate(db);
  } finally {
    db.release();
  }
  api = app();
  customer = await provisionActor(pool, env, { ...input, role: 'CUSTOMER' });
  token = signToken(customer, env);
});

afterAll(async () => {
  try {
    await pool?.end();
    if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  } finally {
    await admin?.end();
  }
});

it('registers a normalized customer with a hashed password and no private response fields', async () => {
  const { body } = await register({ ...input, email: '  NEW@Example.Test ' }).expect(201);
  const { rows: [row] } = await pool.query(
    'SELECT u.password_hash,c.id FROM users u JOIN customers c ON c.user_id=u.id WHERE u.id=$1',
    [body.user.id]);
  expect(body.user).toEqual({ id: expect.any(String), name: 'Alice', email: 'new@example.test',
    role: 'CUSTOMER', profile_id: row.id });
  expect(row.password_hash).not.toBe(password);
  expect(await bcrypt.compare(password, row.password_hash)).toBe(true);
  expect(JSON.stringify(body)).not.toContain(row.password_hash);
  const claims = verifyToken(body.token, env);
  expect(Object.keys(claims).sort()).toEqual(['aud','exp','iat','iss','profile_id','role','sub']);
  expect(claims.exp - claims.iat).toBe(86400);
  await me(body.token).expect(200);
});

it('rejects a normalized duplicate', () => register({ ...input, email: input.email.toUpperCase() }).expect(409));
it('creates exactly one account under concurrent registration', async () => {
  const data = { ...input, email: unique() };
  const responses = await Promise.all([register(data), register(data)]);
  expect(responses.map(res => res.status).sort()).toEqual([201, 409]);
  const result = await pool.query(
    'SELECT c.id FROM users u JOIN customers c ON c.user_id=u.id WHERE email=$1', [data.email]);
  expect(result.rowCount).toBe(1);
});

it.each([
  { name: ' ' }, { email: 'bad' }, { role: 'ADMIN' }, { role: 'RESTAURANT' },
  { role: 'RIDER' }, { userId: randomUUID() }, { password: '12345678901' },
  { password: 'a'.repeat(73) }, { password: 'é'.repeat(37) },
])('rejects invalid or extra registration fields %#', patch =>
  register({ ...input, ...patch }).expect(400, { error: { code: 'INVALID_REQUEST' } }));

it('accepts exactly 72 UTF-8 bytes', () =>
  register({ ...input, email: unique(), password: 'é'.repeat(36) }).expect(201));

it('logs in and returns the sanitized current customer', async () => {
  const { body } = await login({ ...credentials, email: ' CUSTOMER@example.test ' }).expect(200);
  expect(body.user).toEqual(customer);
  await me(body.token).expect('Cache-Control', 'no-store').expect(200,
    { user: customer, profile: { id: customer.profile_id } });
  const logs = JSON.stringify(logger.info.mock.calls);
  for (const value of [password, body.token, 'password_hash', 'Bearer ']) expect(logs).not.toContain(value);
});
it('returns identical failures for wrong passwords and missing accounts', async () => {
  const bad = await login({ ...credentials, password: 'incorrect value' }).expect(401);
  await login({ ...credentials, email: unique() }).expect(401, bad.body);
  expect(bad.body).toEqual({ error: { code: 'INVALID_CREDENTIALS' } });
});

it('rejects absent bearer credentials', () => api.get('/api/auth/me').expect(401));
it('rejects malformed tokens', () => me('not-a-jwt').expect(401));
it('rejects tampering', () => {
  const [head, body, sig] = token.split('.');
  return me([head, body, (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1)].join('.')).expect(401);
});

it.each([
  ['expired', { exp: 1 }], ['issuer', { iss: 'wrong' }], ['audience', { aud: 'wrong' }],
  ['algorithm', {}, 'HS384'], ['role', { role: 'OWNER' }], ['subject', { sub: 'bad' }],
  ['profile', { profile_id: randomUUID() }], ['missing expiration', { exp: undefined }],
  ['missing issuance', { iat: undefined }], ['unknown account', { sub: randomUUID() }],
  ['extra fields', { email: 'unexpected' }],
])('rejects invalid JWT %s', async (_, changes, algorithm = 'HS256') => {
  const claims = { ...jwt.decode(token), ...changes };
  if (claims.exp === undefined) delete claims.exp;
  if (claims.iat === undefined) delete claims.iat;
  const value = jwt.sign(claims, env.JWT_SECRET, { algorithm, noTimestamp: !claims.iat });
  await me(value).expect(401, { error: { code: 'UNAUTHORIZED' } });
});

it.each([
  ['RESTAURANT', { restaurantName: 'Kitchen', latitude: 12, longitude: 75 }],
  ['RIDER', { capacity: 5 }], ['ADMIN', {}],
])('provisions and authenticates %s', async (role, fields) => {
  const user = await actor(role, fields);
  const { body } = await login({ email: user.email, password }).expect(200);
  expect(body.user).toEqual(user);
  const result = await me(body.token).expect(200);
  if (role === 'ADMIN') expect(result.body.profile).toBeNull();
  if (role === 'RESTAURANT') expect(result.body.profile).toEqual({
    id: user.profile_id, name: 'Kitchen', latitude: 12, longitude: 75,
  });
  if (role === 'RIDER') expect(result.body.profile).toEqual({
    id: user.profile_id, capacity: 5, active_load: 0, is_available: false,
  });
});

it('rejects inconsistent, missing and stale profiles', async () => {
  const user = await actor('CUSTOMER');
  const old = signToken(user, env);
  await pool.query('INSERT INTO riders (user_id) VALUES ($1)', [user.id]);
  await login({ email: user.email, password }).expect(401);
  await me(old).expect(401);
  await pool.query("UPDATE users SET role='RIDER' WHERE id=$1", [user.id]);
  await pool.query('DELETE FROM customers WHERE user_id=$1', [user.id]);
  await me(old).expect(401);
  await pool.query('DELETE FROM riders WHERE user_id=$1', [user.id]);
  await login({ email: user.email, password }).expect(401);
});

it('rolls back user creation when the profile insert fails', async () => {
  const email = unique();
  await pool.query('ALTER TABLE riders ADD CONSTRAINT test_failure CHECK (capacity <> 999)');
  try {
    await expect(actor('RIDER', { capacity: 999, email })).rejects.toMatchObject({ code: '23514' });
    expect((await pool.query('SELECT id FROM users WHERE email=$1', [email])).rowCount).toBe(0);
  } finally {
    await pool.query('ALTER TABLE riders DROP CONSTRAINT test_failure');
  }
});

it('supports token-only actors inside a caller-owned transaction', async () => {
  const client = await pool.connect();
  const data = { role: 'RIDER', name: 'Test', email: unique() };
  try {
    await client.query('BEGIN');
    const user = await provisionActor(pool, env, data, { client, tokenOnly: true });
    expect(verifyToken(signToken(user, env), env).profile_id).toBe(user.profile_id);
    expect((await client.query('SELECT id FROM riders WHERE user_id=$1', [user.id])).rowCount).toBe(1);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  expect((await pool.query('SELECT id FROM users WHERE email=$1', [data.email])).rowCount).toBe(0);
});

it('enforces single and multiple roles without admin bypass', () => {
  const next = vi.fn();
  const req = { auth: context(customer) };
  requireRole('CUSTOMER')(req, {}, next);
  requireRole('RIDER', 'CUSTOMER')(req, {}, next);
  expect(next).toHaveBeenCalledTimes(2);
  expect(() => requireRole('RIDER')(req, {}, next)).toThrow('FORBIDDEN');
  expect(() => requireRole('RIDER')({ auth: { role: 'ADMIN' } }, {}, next)).toThrow('FORBIDDEN');
  expect(() => requireRole('ADMIN')({}, {}, next)).toThrow('UNAUTHORIZED');
});

it('uses database ownership for orders and offers and requires explicit admin access', async () => {
  const restaurant = await actor('RESTAURANT', { restaurantName: 'Kitchen', latitude: 0, longitude: 1 });
  const rider = await actor('RIDER');
  const other = await actor('RIDER');
  const root = context(await actor('ADMIN'));
  const { rows: [order] } = await pool.query(
    `INSERT INTO orders (customer_id,restaurant_id,assigned_rider_id,total_minor,delivery_latitude,delivery_longitude)
     VALUES ($1,$2,$3,0,1,2) RETURNING id`, [customer.profile_id, restaurant.profile_id, rider.profile_id]);
  const { rows: [offer] } = await pool.query(
    'INSERT INTO dispatch_offers (order_id,rider_id) VALUES ($1,$2) RETURNING id',
    [order.id, rider.profile_id]);
  for (const user of [customer, restaurant, rider]) await assertOrderAccess(pool, context(user), order.id);
  await assertOfferAccess(pool, context(rider), offer.id);
  for (const user of [other, await actor('CUSTOMER'), await actor('RESTAURANT',
    { restaurantName: 'Other', latitude: 1, longitude: 1 })]) {
    await expect(assertOrderAccess(pool, context(user), order.id)).rejects.toMatchObject({ status: 404 });
  }
  await expect(assertOfferAccess(pool, context(other), offer.id)).rejects.toMatchObject({ status: 404 });
  await expect(assertOfferAccess(pool, context(customer), offer.id)).rejects.toMatchObject({ status: 403 });
  await expect(assertOrderAccess(pool, root, order.id)).rejects.toMatchObject({ status: 403 });
  await assertOrderAccess(pool, root, order.id, { allowAdmin: true });
  await assertOfferAccess(pool, root, offer.id, { allowAdmin: true });
  await expect(assertOrderAccess(pool, root, randomUUID(), { allowAdmin: true }))
    .rejects.toMatchObject({ status: 404 });
});

it('shares an IP limit across registration and login', async () => {
  const limited = app({ AUTH_RATE_LIMIT: 1 });
  await limited.post('/api/auth/login').send(credentials).expect(200);
  await limited.post('/api/auth/register').send(input).expect(429, { error: { code: 'RATE_LIMITED' } });
  await limited.get('/api/auth/me').set('Authorization', 'Bearer ' + token).expect(200);
});

it.each([{ JWT_SECRET: undefined }, { JWT_SECRET: 'short' }, { JWT_SECRET: 'a'.repeat(64) },
  { NODE_ENV: 'production' }, { NODE_ENV: 'development' }, { BCRYPT_ROUNDS: 3 },
  { JWT_EXPIRES_IN: '0h' }, { JWT_EXPIRES_IN: '30d' }, { JWT_EXPIRES_IN: '24' },
  { AUTH_RATE_LIMIT: 0 }])('rejects unsafe configuration %#', changes => {
  expect(() => parseEnv({ ...config, ...changes })).toThrow('Invalid environment variables');
});

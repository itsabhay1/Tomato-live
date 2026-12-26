import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import pg from 'pg';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';

const schema = 'test_' + randomUUID().replaceAll('-', '');
let db, peer, created, first, second, customer, other, restaurant, rider, order;
const insertOrder = `INSERT INTO orders
  (id, customer_id, restaurant_id, total_minor, delivery_latitude, delivery_longitude)
  VALUES ($1,$2,$3,$4,$5,$6)`;
const claim = `INSERT INTO idempotency_keys
  (customer_id,idempotency_key,request_fingerprint,order_id) VALUES ($1,$2,'hash',$3)`;
const offer = `INSERT INTO dispatch_offers (order_id,rider_id,status) VALUES ($1,$2,$3)`;
const payment = `INSERT INTO payments (order_id,amount_minor,status,provider_payment_id)
  VALUES ($1,$2,$3,$4)`;

async function profile(role) {
  const { rows: [user] } = await db.query(
    'INSERT INTO users (name,email,password_hash,role) VALUES ($1,$2,$3,$4) RETURNING id',
    ['Test', randomUUID() + '@example.test', 'fixture-hash', role]);
  const sql = {
    CUSTOMER: 'INSERT INTO customers (user_id) VALUES ($1)',
    RESTAURANT: "INSERT INTO restaurants (user_id,name,latitude,longitude) VALUES ($1,'Test',90,-180)",
    RIDER: 'INSERT INTO riders (user_id) VALUES ($1)',
  };
  return (await db.query(sql[role] + ' RETURNING id', [user.id])).rows[0].id;
}

beforeAll(async () => {
  if (existsSync('.env')) loadEnvFile('.env');
  const url = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.port !== '5433') {
    throw new Error('Expected local PostgreSQL on port 5433');
  }
  db = new pg.Client({ connectionString: url.href });
  peer = new pg.Client({ connectionString: url.href });
  await db.connect();
  await db.query('CREATE SCHEMA ' + schema);
  created = true;
  await peer.connect();
  for (const client of [db, peer]) {
    await client.query('SET search_path TO ' + schema);
    await client.query("SET lock_timeout = '3s'");
  }
  first = await migrate(db);
  second = await migrate(db);
  customer = await profile('CUSTOMER');
  other = await profile('CUSTOMER');
  restaurant = await profile('RESTAURANT');
  rider = await profile('RIDER');
  order = randomUUID();
  await db.query(insertOrder, [order, customer, restaurant, 100, -90, 180]);
});

afterAll(async () => {
  try {
    await peer?.end();
    if (created) await db.query('DROP SCHEMA ' + schema + ' CASCADE');
  } finally {
    await db?.end();
  }
});

function rejects(sql, values, code = '23514') {
  return expect(db.query(sql, values)).rejects.toMatchObject({ code });
}

it('applies all three migrations then zero and creates all tables', async () => {
  expect([first, second]).toEqual([3, 0]);
  const result = await db.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [schema]);
  expect(result.rows.map(row => row.tablename).sort()).toEqual([
    'customers', 'dispatch_offers', 'idempotency_keys', 'order_status_history',
    'orders', 'outbox_events', 'payments', 'restaurants', 'riders', 'schema_migrations',
    'users', 'webhook_events',
  ]);
});

it('rejects unknown customers and riders', async () => {
  await rejects(insertOrder, [randomUUID(), randomUUID(), restaurant, 0, 0, 0], '23503');
  await rejects(offer, [order, randomUUID(), 'EXPIRED'], '23503');
});

it('rejects invalid roles', () => rejects("UPDATE users SET role='GUEST'"));
it('requires normalized email', () => rejects("UPDATE users SET email='Mixed@Example.test'"));
it('rejects duplicate emails', () => rejects(
  'INSERT INTO users (name,email,password_hash,role) SELECT name,email,password_hash,role FROM users LIMIT 1',
  [], '23505'));

it.each([[91, 0], [-91, 0], [0, 181], [0, -181]])('rejects coordinates %i,%i', async (lat, lon) => {
  await rejects('UPDATE restaurants SET latitude=$1, longitude=$2', [lat, lon]);
  await rejects(insertOrder, [randomUUID(), customer, restaurant, 0, lat, lon]);
});
it('rejects negative totals', () =>
  rejects(insertOrder, [randomUUID(), customer, restaurant, -1, 0, 0]));
it.each([0, -1])('rejects capacity %i', value => rejects('UPDATE riders SET capacity=$1', [value]));
it.each([3, -1])('rejects active load %i', value => rejects('UPDATE riders SET active_load=$1', [value]));
it('rejects assignment as a public order status', () => rejects("UPDATE orders SET status='ASSIGNED'"));
it('allows assignment while READY', async () => {
  const id = randomUUID();
  await db.query(insertOrder, [id, customer, restaurant, 0, 0, 0]);
  const result = await db.query(
    "UPDATE orders SET status='READY', assigned_rider_id=$1, assigned_at=now() WHERE id=$2 RETURNING status",
    [rider, id]);
  expect(result.rows[0].status).toBe('READY');
});

it.each(['PENDING', 'ACCEPTED'])('rejects duplicate %s offers across riders', async status => {
  const id = randomUUID();
  await db.query(insertOrder, [id, customer, restaurant, 100, 0, 0]);
  const result = await db.query(offer + ' RETURNING expires_at-created_at AS ttl', [id, rider, status]);
  expect(result.rows[0].ttl.seconds).toBe(30);
  await rejects(offer, [id, await profile('RIDER'), status], '23505');
});
it('allows repeated expired offers', async () => {
  for (let i = 0; i < 2; i++) {
    expect((await db.query(offer, [order, rider, 'EXPIRED'])).rowCount).toBe(1);
  }
});
it('requires positive offer lifetime', () => rejects(
  'INSERT INTO dispatch_offers (order_id,rider_id,expires_at) VALUES ($1,$2,now())', [order, rider]));

it('scopes keys by customer and enforces order ownership', async () => {
  const id = randomUUID();
  await db.query(insertOrder, [id, other, restaurant, 0, 0, 0]);
  await db.query(claim, [customer, 'shared', order]);
  await rejects(claim, [customer, 'shared', order], '23505');
  await db.query(claim, [other, 'shared', id]);
  await rejects(claim, [other, 'wrong-owner', order], '23503');
});

it('serializes competing reservations before the winning order exists', async () => {
  const id = randomUUID();
  await db.query('BEGIN');
  try {
    await db.query(claim, [customer, 'race', id]);
    const competing = peer.query(claim + ' ON CONFLICT (customer_id,idempotency_key) DO NOTHING',
      [customer, 'race', randomUUID()]);
    await db.query(insertOrder, [id, customer, restaurant, 100, 0, 0]);
    await db.query('COMMIT');
    expect((await competing).rowCount).toBe(0);
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
});

it('deduplicates webhook events', async () => {
  const sql = "INSERT INTO webhook_events (provider_event_id,event_type,payload_hash) VALUES ($1,'paid','hash')";
  await db.query(sql, ['evt']);
  await rejects(sql, ['evt'], '23505');
});
it('allows failed attempts but only one successful payment', async () => {
  await db.query(payment, [order, 100, 'FAILED', null]);
  await db.query(payment, [order, 100, 'SUCCESS', 'one']);
  await rejects(payment, [order, 100, 'SUCCESS', 'two'], '23505');
  await rejects(payment, [order, 100, 'FAILED', 'one'], '23505');
  await rejects(payment, [order, -1, 'FAILED', null]);
});
it('requires an outbox lease while processing', () => rejects(
  "INSERT INTO outbox_events (aggregate_id,event_type,payload,status) VALUES ($1,'READY','{}','PROCESSING')",
  [order]));

import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { locationFixture } from './location-fixture.js';
import { createApp } from '../../src/app.js';
import { createDispatchQueue } from '../../src/modules/dispatch/queue.js';
import { createDispatchWorker } from '../../src/modules/dispatch/worker.js';
import { createPublisher } from '../../src/modules/outbox/publisher.js';

export async function until(check, timeout = 8000, interval = 35) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await sleep(interval);
  } while (Date.now() < end);
  throw new Error('Dispatch condition timed out');
}

export async function dispatchFixture({ config, logger, production = false, supportProvider } = {}) {
  const f = await locationFixture({ logger, production });
  const env = { ...f.env, ...config, DISPATCH_QUEUE_PREFIX: f.env.RIDER_REDIS_NAMESPACE,
    PAYMENT_WEBHOOK_SECRET: randomBytes(32).toString('hex') };
  const deps = { ...f, env };
  const app = createApp({ ...deps, supportProvider });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const workers = new Set();
  const publishers = new Set();
  const queues = new Set();
  const rows = async (sql, ...values) => (await f.pool.query(sql, values)).rows;
  function newQueue() {
    const queue = createDispatchQueue(deps);
    queues.add(queue);
    return queue;
  }
  function publisher(queue) {
    const p = createPublisher({ ...deps, queue });
    publishers.add(p);
    return p;
  }
  function worker(overrides) {
    const w = createDispatchWorker({ ...deps, ...overrides });
    workers.add(w);
    w.worker.once('closed', () => workers.delete(w));
    return w;
  }
  async function actors(count, capacity = 2) {
    const result = await fetch(base + '/api/eval/actors', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riders: count, restaurants: 1, customers: 1,
        near: { lat: 28.61, lng: 77.21 }, rider_capacity: capacity }),
    });
    if (result.status !== 200) throw new Error('Provisioning failed');
    const { riders, restaurants: [shop], customers: [customer] } = await result.json();
    const [origin] = await rows('SELECT latitude AS lat,longitude AS lng FROM restaurants WHERE id=$1', shop.id);
    return { riders, shop, customer, origin };
  }
  async function seed(people, count = 1, status = 'READY') {
    return rows(`WITH seeded AS (
       INSERT INTO orders (customer_id,restaurant_id,status,payment_status,total_minor,
          delivery_latitude,delivery_longitude,accepted_at,ready_at)
       SELECT $1,$2,$3::text,'SUCCESS',50000,10,10,now(),CASE WHEN $3='READY' THEN now() END
       FROM generate_series(1,$4::int) RETURNING id,restaurant_id,status
     ), events AS (
       INSERT INTO outbox_events (event_type,aggregate_id,payload)
       SELECT 'ORDER_READY',id,jsonb_build_object('order_id',id,'restaurant_id',restaurant_id)
       FROM seeded WHERE status='READY'
     ) SELECT id FROM seeded`, people.customer.id, people.shop.id, status, count);
  }
  async function close() {
    try {
      await app.locals.tracking.close();
      app.locals.support.close();
      await Promise.all([...publishers].map(p => p.stop()));
      await Promise.all([...workers].map(w => w.close()));
      await Promise.all([...queues].map(q => q.close()));
    } finally {
      await new Promise(resolve => server.close(resolve));
      await f.close();
    }
  }
  return { ...deps, app, base, newQueue, publisher, worker, actors, seed, rows, close };
}

export async function ping(base, rider, point) {
  const res = await fetch(base + '/api/riders/' + rider.id + '/location', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + rider.token },
    body: JSON.stringify(point),
  });
  if (res.status !== 200) throw new Error('Rider ping failed');
  return res.json();
}

export async function change(base, shop, id, status) {
  const response = await fetch(base + '/api/orders/' + id + '/status', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + shop.token },
    body: JSON.stringify(status === 'CANCELLED' ? { status, reason: 'Test cancellation' } : { status }),
  });
  if (response.status !== 200) throw new Error('Order transition failed ' + response.status);
  return response.json();
}


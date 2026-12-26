import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { locationFixture } from '../tests/support/location-fixture.js';
import { createLocationStore } from '../src/modules/riders/location-store.js';
import { startCleanup } from '../src/modules/riders/cleanup.js';

let offset = 0;
const fixture = await locationFixture({ production: true, now: () => Date.now() + offset });
const { app, pool, redis, keys, locations } = fixture;
const store = createLocationStore(fixture);
let server;
let stopCleanup;
let stats;
let checkedOut = 0;
pool.on('acquire', () => { checkedOut++; if (stats) stats.peak = Math.max(stats.peak, checkedOut); });
pool.on('release', () => { checkedOut--; });

// Observe real client calls only inside the measured windows. Do not record arguments or bodies.
const query = pool.query.bind(pool);
pool.query = async (sql, ...args) => {
  const result = await query(sql, ...args);
  if (stats) {
    stats.sql++;
    if (typeof sql === 'string' && sql.startsWith('UPDATE riders')) stats.writes += result.rowCount;
  }
  return result;
};
const send = redis.sendCommand.bind(redis);
redis.sendCommand = (command, ...args) => {
  if (stats) stats.commands[command.name] = (stats.commands[command.name] ?? 0) + 1;
  return send(command, ...args);
};

async function bounded(items, concurrency, work) {
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      await work(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
}

function begin() {
  stats = { start: performance.now(), times: [], ok: 0, errors: 0, peak: 0, sql: 0, writes: 0, commands: {} };
}
async function measure(work) {
  const t = performance.now();
  try {
    await work();
    stats.ok++;
  } catch {
    stats.errors++;
  } finally {
    stats.times.push(performance.now() - t);
  }
}
async function finish(label, expected, concurrency, members) {
  const elapsed = performance.now() - stats.start;
  const { times, ok, errors, peak, sql, writes, commands } = stats;
  stats = null;
  times.sort((a,b) => a-b);
  const p = q => Number(times[Math.ceil(q * times.length) - 1].toFixed(2));
  const geo = await redis.zcard(keys.geo);
  console.log(JSON.stringify({ label, concurrency, count: times.length, ok, errors, ms: +elapsed.toFixed(1),
    rate: +(times.length * 1000 / elapsed).toFixed(2), p50: p(.5), p95: p(.95), p99: p(.99),
    peak, sql, writes, commands, geo }));
  assert.equal(ok, expected);
  assert.equal(geo, members);
  assert.equal(await redis.zcard(keys.seen), members);
  assert.equal(checkedOut, 0);
}
const point = i => ({ lat: 28.61 + i * 0.00002, lng: 77.209 });
let base;
async function ping(actor, i) {
  const response = await fetch(base + '/api/riders/' + actor.id + '/location', {
    method: 'POST', headers: { Authorization: 'Bearer ' + actor.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(point(i)),
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.rider_id, actor.id);
  assert.equal(body.online, true);
  return body;
}
async function checkFresh(actors) {
  const ids = actors.map(actor => actor.id);
  const values = await store.readMany(ids);
  const positions = await redis.geopos(keys.geo, ...ids);
  for (const [i, value] of values.entries()) {
    assert.ok(value?.online);
    assert.ok(Math.abs(positions[i][0] - value.lng) < 0.000003);
    assert.ok(Math.abs(positions[i][1] - value.lat) < 0.000002);
  }
  return Math.max(...values.map(v => v.age_ms));
}
try {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  console.log('Loopback', server.address().port, 'pool', pool.options.max);
  for (const path of ['/health','/ready','/docs','/docs/openapi.json']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200);
    await res.text();
  }
  const realTime = process.argv.includes('--live-timeout');
  const smoke = realTime || process.argv.includes('--smoke');
  const response = await fetch(base + '/api/eval/actors', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ riders: smoke ? 2 : 1000, restaurants: 0, customers: 0,
      near: point(0), rider_capacity: 2 }),
  });
  assert.equal(response.status, 200);
  const { riders } = await response.json();
  async function reset() {
    await redis.unlink(keys.geo, keys.seen, ...riders.map(r => keys.location(r.id)));
  }
  if (smoke) {
    if (realTime) stopCleanup = startCleanup(locations, fixture.env, fixture.logger);
    const [a, b] = riders;
    await ping(a, 0);
    await ping(a, 1);
    const lastPing = performance.now();
    assert.equal((await locations.findNearbyRiders(point(0)))[0].rider_id, a.id);
    const denied = await fetch(base + '/api/riders/' + a.id + '/location', {
      method: 'POST', headers: { Authorization: 'Bearer ' + b.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(point(1)),
    });
    assert.equal(denied.status, 403);
    if (realTime) await sleep(60100);
    else offset += 60000;
    assert.equal((await locations.findNearbyRiders(point(0))).length, 0);
    if (realTime) {
      console.log('Offline after ms', Math.round(performance.now() - lastPing));
      await sleep(fixture.env.RIDER_STALE_CLEANUP_INTERVAL_MS + 500);
      assert.equal(await redis.exists(keys.geo, keys.seen, keys.location(a.id)), 0);
      console.log('Scheduled cleanup removed all stale location records');
    }
    await ping(a, 2);
    await checkFresh([a]);
    assert.equal((await locations.findNearbyRiders(point(0)))[0].rider_id, a.id);
    console.log('HTTP health, readiness, docs, ingestion, ownership, search, timeout and recovery passed');
  } else {
    const a = riders.slice(0, 100);
    const c = riders.slice(100, 600);
    const burst = (group, shift = 0) => bounded(group, 10, (r, i) => measure(() => ping(r, i + shift)));
    begin();
    await burst(a);
    await finish('A', 100, 10, 100);
    await checkFresh(a);

    begin();
    for (let tick = 0; tick < 6; tick++) {
      await sleep(Math.max(0, Math.ceil(stats.start + 5000 * tick - performance.now())));
      await burst(a, tick);
    }
    await sleep(Math.max(0, Math.ceil(stats.start + 30001 - performance.now())));
    await finish('B', 600, 10, 100);
    console.log('B max age ms', await checkFresh(a));
    await reset();

    begin();
    await burst(c);
    await burst(c, 1);
    await finish('C', 1000, 10, 500);
    await checkFresh(c);
    await reset();

    const target = riders[600];
    const replies = [];
    begin();
    await bounded(Array(100).fill(target), 100, (r,i) => measure(async () => replies.push(await ping(r,i))));
    await finish('D', 100, 100, 1);
    await checkFresh([target]);
    const last = await locations.getRiderLocation(target.id);
    assert.equal(last.last_seen_ms, Math.max(...replies.map(r => Date.parse(r.updated_at))));
    assert.ok(replies.some(r => r.lat === last.lat && Date.parse(r.updated_at) === last.last_seen_ms));

    await reset();
    const group = n => riders.filter((_,i) => i % 4 === n);
    await bounded(group(0), 10, (r,i) => ping(r, i * 4));
    offset += 60000;
    for (const n of [1,2,3]) await bounded(group(n), 10, (r,i) => ping(r, i * 4 + n));
    await pool.query('UPDATE riders SET active_load=capacity WHERE id=ANY($1::uuid[])', [group(1).map(r => r.id)]);
    await pool.query('UPDATE riders SET is_available=false WHERE id=ANY($1::uuid[])', [group(2).map(r => r.id)]);
    const expected = group(3).slice(0,20).map(r => r.id);
    const snapshot = await store.readMany(riders.map(r => r.id));
    assert.equal(snapshot.filter(x => x && !x.online).length, 250);
    begin();
    for (let i = 0; i < 100; i++) await measure(async () => {
      const result = await locations.findNearbyRiders({ ...point(0), radiusKm: 5, limit: 20 });
      assert.deepEqual(result.map(c => c.rider_id), expected);
      assert.ok(result.every((c,i) => c.online && (!i || result[i-1].distance_km <= c.distance_km)));
    });
    await finish('E searches', 100, 1, 1000);
    console.log('All heartbeat, position, capacity, freshness and nearest-first assertions passed');
  }
} finally {
  await stopCleanup?.();
  if (server) await new Promise(resolve => server.close(resolve));
  await fixture.close();
}

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { dispatchFixture, ping, change, until } from './support/dispatch-fixture.js';
import { claimReady, acknowledge, retryPublish } from '../src/modules/outbox/repository.js';
import { dispatchOrder } from '../src/modules/dispatch/service.js';
import { enqueue, jobIdFor } from '../src/modules/dispatch/queue.js';

let f, a, rider, other, q;
beforeEach(async () => {
  f = await dispatchFixture({ config: { DISPATCH_RETRY_DELAY_MS: 500, DISPATCH_RECOVERY_MS: 1500,
    DISPATCH_JOB_ATTEMPTS: 2, DISPATCH_JOB_BACKOFF_MS: 100, OUTBOX_POLL_INTERVAL_MS: 60 } });
  a = await f.actors(3);
  [rider, other] = a.riders;
  q = f.newQueue();
});
afterEach(async () => {
  await f.close();
  expect(f.pool.ended).toBe(true);
  expect(f.redis.status).toBe('end');
});
const seed = async () => (await f.seed(a))[0].id;
const offers = () => f.rows("SELECT * FROM dispatch_offers WHERE status='PENDING'");
const event = async () => (await f.rows('SELECT * FROM outbox_events'))[0];
const expireLease = () => f.rows("UPDATE outbox_events SET lease_expires_at=now()-interval '1 second'");
const online = () => ping(f.base,rider,a.origin);
const second = () => ping(f.base,other,{ ...a.origin, lat: a.origin.lat+0.002 });
const list = (actor = rider, app = f.app) => request(app).get('/api/riders/'+rider.id+'/offers')
  .set('Authorization','Bearer '+actor.token);

it('rejects unsafe queue names, bounds and incompatible retry settings', () => {
  const { JWT_SECRET, DATABASE_URL, REDIS_URL } = f.env;
  const base = { JWT_SECRET, DATABASE_URL, REDIS_URL };
  expect(parseEnv(base).DISPATCH_OFFER_TTL_SECONDS).toBe(30);
  for (const config of [
    { DISPATCH_QUEUE_NAME: 'bad:name' }, { DISPATCH_QUEUE_PREFIX: '*' },
    { DISPATCH_WORKER_CONCURRENCY: 0 }, { DISPATCH_JOB_ATTEMPTS: 1.5 },
    { OUTBOX_BATCH_SIZE: 101 }, { OUTBOX_LEASE_SECONDS: 0 },
    { OUTBOX_RETRY_MAX_MS: 500 }, { DISPATCH_RECOVERY_MS: 1000 },
  ]) expect(() => parseEnv({ ...base, ...config })).toThrow();
});

it('keeps one delayed job across repeated shortages and stops after cancellation', async () => {
  const id = await seed();
  f.worker();
  await f.publisher(q).poll();
  await until(async () => (await q.getJob(jobIdFor(id)))?.attemptsStarted >= 3);
  await until(async () => await q.getDelayedCount() === 1);
  expect((await q.getJob(jobIdFor(id))).attemptsMade).toBe(0);
  await change(f.base, a.shop, id, 'CANCELLED');
  await until(async () => !(await q.getJob(jobIdFor(id))));
  expect(await offers()).toEqual([]);
}, 15000);

it('revisits rejected riders only after cooldown, preferring untried alternatives', async () => {
  await online();
  const id = await seed();
  await dispatchOrder(f,id);
  await f.rows("UPDATE dispatch_offers SET status='REJECTED',responded_at=now()");
  expect((await dispatchOrder(f,id)).outcome).toBe('retry');
  await f.rows("UPDATE dispatch_offers SET responded_at=now()-interval '2 minutes'");
  await second();
  expect((await dispatchOrder(f,id)).offer.rider_id).toBe(other.id);
});

it('rolls back on a failed Redis recheck under the rider locks', async () => {
  await online();
  const id = await seed();
  const find = f.locations.findNearbyRiders;
  f.locations.findNearbyRiders = async (...args) => {
    const candidates = await find(...args);
    await f.redis.set(f.keys.seen, 'invalid');
    return candidates;
  };
  await expect(dispatchOrder(f,id)).rejects.toMatchObject({ status:503 });
  expect(await offers()).toEqual([]);
  expect(f.pool.idleCount).toBe(f.pool.totalCount);
});

it('claims a real READY event once across racing publishers', async () => {
  const [{id}] = await f.seed(a,1,'ACCEPTED');
  await change(f.base,a.shop,id,'READY');
  expect((await event()).payload).toEqual({order_id:id,restaurant_id:a.shop.id});
  expect((await Promise.all([f.publisher(q).poll(),f.publisher(q).poll()])).sort()).toEqual([0,1]);
  expect((await event()).status).toBe('PROCESSED');
  expect((await q.getJob(jobIdFor(id))).data.orderId).toBe(id);
});

it('fences stale completion and retry after recovery', async () => {
  await seed();
  const [old] = await claimReady(f.pool,f.env);
  await expireLease();
  const [fresh] = await claimReady(f.pool,f.env);
  expect(await acknowledge(f.pool,old,f.env)).toBe(false);
  expect(await retryPublish(f.pool,old,f.env)).toBe(false);
  expect(await acknowledge(f.pool,fresh,f.env)).toBe(true);
});

it('retains backoff on real queue errors', async () => {
  await seed();
  await f.redis.set(q.toKey('wait'),'wrong-type');
  const p = f.publisher(q);
  await p.poll();
  expect(await event()).toMatchObject({status:'PENDING',last_error:'QUEUE_PUBLISH_FAILED'});
  expect(await p.poll()).toBe(0);
  expect((await f.rows("SELECT next_retry_at-created_at>=interval '1 second' AS delayed FROM outbox_events"))[0].delayed).toBe(true);
});

it('recovers a lost acknowledgement without duplicate waiting work', async () => {
  const id = await seed();
  await claimReady(f.pool,f.env);
  await enqueue(q,id);
  await expireLease();
  await f.publisher(q).poll();
  expect(await q.getWaitingCount()).toBe(1);
  expect(await event()).toMatchObject({status:'PROCESSED',attempt_count:2});
});

it('ignores cancellation before publication', async () => {
  await change(f.base,a.shop,await seed(),'CANCELLED');
  await f.publisher(q).poll();
  expect(await q.getWaitingCount()).toBe(0);
  expect((await event()).dispatch_check_at).toBeNull();
});

it('rechecks cancellation between claim and worker execution', async () => {
  await online();
  const id = await seed();
  await claimReady(f.pool,f.env);
  await change(f.base,a.shop,id,'CANCELLED');
  await enqueue(q,id);
  f.worker();
  await until(async()=>!(await q.getJob(jobIdFor(id))));
  expect(await offers()).toHaveLength(0);
});

it('selects nearest to pickup with exactly 30s TTL and no assignment', async () => {
  await second();
  await online();
  const id = await seed();
  f.worker();
  await f.publisher(q).poll();
  const offer = await until(async()=> (await offers())[0]);
  expect(offer.rider_id).toBe(rider.id);
  expect(offer.expires_at-offer.created_at).toBe(30000);
  expect((await dispatchOrder(f,id)).outcome).toBe('duplicate');
  expect(await f.rows('SELECT assigned_rider_id,status FROM orders')).toEqual([{assigned_rider_id:null,status:'READY'}]);
  expect(await f.rows('SELECT id FROM riders WHERE active_load<>0')).toEqual([]);
  expect(await f.rows('SELECT id FROM order_status_history')).toEqual([]);
});

it.each(['offline','unavailable','full','invalidated'])('skips %s closest rider',async mode=>{
  await online();
  await second();
  const id = await seed();
  if(mode==='offline') await f.redis.zadd(f.keys.seen,Date.now()-61000,rider.id);
  if(mode==='full') await f.rows('UPDATE riders SET active_load=capacity WHERE id=$1',rider.id);
  const disable = () => f.rows('UPDATE riders SET is_available=false WHERE id=$1',rider.id);
  if(mode==='unavailable') await disable();
  const find = f.locations.findNearbyRiders;
  if(mode==='invalidated') f.locations.findNearbyRiders = async (...args) => {
    const result = await find(...args);
    await disable();
    return result;
  };
  expect((await dispatchOrder(f,id)).offer.rider_id).toBe(other.id);
});

it('delays one job without spending attempts and survives worker restart',async()=>{
  const id = await seed();
  const w = f.worker();
  await f.publisher(q).poll();
  await until(async()=>await q.getDelayedCount()===1);
  await w.close();
  expect((await q.getJob(jobIdFor(id))).attemptsMade).toBe(0);
  await online();
  f.worker();
  await until(async()=> (await offers()).length===1);
  expect(await q.getDelayedCount()).toBe(0);
});

it('recovers exhausted worker retries from indexed outbox checks',async()=>{
  await online();
  await seed();
  await f.redis.set(f.keys.geo,'invalid');
  let failures=0;
  f.worker().worker.on('failed',()=>failures++);
  const pub=f.publisher(q);
  await pub.poll();
  await until(()=>failures===2);
  await f.redis.unlink(f.keys.geo);
  await online();
  await f.rows('UPDATE outbox_events SET dispatch_check_at=now()');
  await pub.poll();
  await until(async()=> (await offers()).length===1);
  expect((await event()).dispatch_check_at).toBeNull();
},15000);

it.each(['missing','unpaid','assigned','cancelled'])('ignores %s order',async mode=>{
  await online();
  const id = mode==='missing'?randomUUID():await seed();
  if(mode==='assigned') await f.rows('UPDATE orders SET assigned_rider_id=$1',other.id);
  if(mode==='unpaid') await f.rows("UPDATE orders SET payment_status='PENDING'");
  if(mode==='cancelled') await change(f.base,a.shop,id,'CANCELLED');
  expect((await dispatchOrder(f,id)).outcome).toBe('ineligible');
  expect(await offers()).toHaveLength(0);
});

it('expires stale pending rows on retry and prefers another rider',async()=>{
  await online();
  const id=await seed();
  await dispatchOrder(f,id);
  await f.rows("UPDATE dispatch_offers SET created_at=now()-interval '1 minute',expires_at=now()-interval '1 second'");
  expect((await list()).body.offers).toEqual([]);
  expect((await dispatchOrder(f,id)).outcome).toBe('retry');
  await second();
  expect((await dispatchOrder(f,id)).offer.rider_id).toBe(other.id);
  expect(await f.rows("SELECT rider_id FROM dispatch_offers WHERE status='EXPIRED'")).toEqual([{rider_id:rider.id}]);
});

it('serializes simultaneous duplicate dispatches',async()=>{
  await online();
  const id=await seed();
  await Promise.all(Array.from({length:12},()=>dispatchOrder(f,id)));
  expect(await offers()).toHaveLength(1);
});

it('two workers respect one remaining slot across distinct orders',async()=>{
  await online();
  await f.rows('UPDATE riders SET active_load=1 WHERE id=$1',rider.id);
  await f.seed(a,10);
  f.worker();
  f.worker();
  await f.publisher(q).poll();
  await until(async()=>await q.getDelayedCount()===9);
  expect(await offers()).toHaveLength(1);
  expect((await f.rows('SELECT active_load FROM riders WHERE id=$1',rider.id))[0].active_load).toBe(1);
});

it('serializes dispatch with concurrent cancellation',async()=>{
  await online();
  const id=await seed();
  await Promise.all([change(f.base,a.shop,id,'CANCELLED'),dispatchOrder(f,id)]);
  expect(await offers()).toHaveLength(0);
});

it('rolls back offer insertion when disarming recovery fails',async()=>{
  await online();
  const id=await seed();
  await f.publisher(q).poll();
  await f.rows('ALTER TABLE outbox_events ADD CHECK (dispatch_check_at IS NOT NULL)');
  await expect(dispatchOrder(f,id)).rejects.toMatchObject({code:'23514'});
  expect(await offers()).toHaveLength(0);
});

it('returns only valid own pending offers with exact shape',async()=>{
  expect((await list()).body).toEqual({offers:[]});
  await online();
  for(const status of ['EXPIRED','REJECTED','CANCELLED','ACCEPTED']){
    const id=await seed();
    await dispatchOrder(f,id);
    await f.rows('UPDATE dispatch_offers SET status=$1 WHERE order_id=$2',status,id);
  }
  const expected=[];
  for(const {id} of await f.seed(a,2)){
    const {offer}=await dispatchOrder(f,id);
    expected.push({offer_id:offer.id,order_id:id});
  }
  const result=await list();
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.body).toEqual({offers:expected});
});

it('enforces identity and role',async()=>{
  await list(other).expect(403);
  await list(a.customer).expect(403);
  await list({token:'invalid'}).expect(401);
});

it('hides both route and Swagger when evaluation is disabled',async()=>{
  const off=createApp({...f,env:{...f.env,ENABLE_EVAL_ENDPOINTS:false}});
  await list(rider,off).expect(404);
  for(const app of [off,f.app]){
    const res=await request(app).get('/docs/openapi.json');
    expect(Boolean(res.body.paths['/api/riders/{id}/offers'])).toBe(app===f.app);
  }
});

it('stops polling and drains worker connections',async()=>{
  const p=f.publisher(q);
  const w=f.worker();
  await w.worker.waitUntilReady();
  p.start();
  await p.stop();
  await w.close();
  await seed();
  await until(()=>w.connection.status==='end');
  await new Promise(resolve=>setTimeout(resolve,130));
  expect((await event()).attempt_count).toBe(0);
  expect(f.pool.idleCount).toBe(f.pool.totalCount);
});

it('leaves riders outside the first ranked pair unlocked', async()=>{
  await Promise.all([online(),second(),ping(f.base,a.riders[2],{...a.origin,lat:a.origin.lat+.004})]);
  const read=f.locations.readLocations;
  let unlocked;
  f.locations.readLocations=async ids=>{
    unlocked=await f.rows('SELECT id FROM riders FOR UPDATE SKIP LOCKED');
    return read(ids);
  };
  const id=await seed();
  const {offer}=await dispatchOrder(f,id);
  expect(offer.rider_id).toBe(rider.id);
  expect(unlocked).toEqual([{id:a.riders[2].id}]);
});

it('expands past an invalidated pair without double reserving under contention',async()=>{
  await Promise.all([online(),second(),ping(f.base,a.riders[2],{...a.origin,lat:a.origin.lat+.004})]);
  const find=f.locations.findNearbyRiders;
  f.locations.findNearbyRiders=async (...args)=>{
    const ranked=await find(...args);
    await f.pool.query('UPDATE riders SET is_available=false WHERE id<>$1',[a.riders[2].id]);
    return ranked;
  };
  const id=await seed();
  await Promise.all([dispatchOrder(f,id),dispatchOrder(f,id)]);
  expect(await offers()).toMatchObject([{rider_id:a.riders[2].id}]);
});

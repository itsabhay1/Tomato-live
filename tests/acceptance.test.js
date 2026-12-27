import { afterEach, beforeEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { createExpiryScheduler } from '../src/modules/dispatch/expiration.js';
import { dispatchOrder } from '../src/modules/dispatch/service.js';
import { claimReady, acknowledge } from '../src/modules/outbox/repository.js';
import { enqueue } from '../src/modules/dispatch/queue.js';
import { dispatchFixture, change, ping, until } from './support/dispatch-fixture.js';

let f,a,r,other,id,offer,scheduler;
const sql=(...args)=>f.rows(...args);
const path=(rid=r.id,oid=offer)=>'/api/riders/'+rid+'/offers/'+oid+'/accept';
const accept=(actor=r,oid=offer,app=f.base)=>request(app).post(path(actor.id,oid)).auth(actor.token,{type:'bearer'});
const order=async()=> (await sql('SELECT * FROM orders WHERE id=$1',id))[0];
const load=async()=> (await sql('SELECT active_load FROM riders WHERE id=$1',r.id))[0].active_load;
const offers=()=>sql('SELECT * FROM dispatch_offers ORDER BY created_at');
const expire=()=>sql("UPDATE dispatch_offers SET created_at=now()-interval '31 seconds',expires_at=now() WHERE id=$1",offer);
const alternative=()=>ping(f.base,other,{...a.origin,lat:a.origin.lat+0.001});
const dispatch=async()=> {
  const [o]=await f.seed(a);
  return {order:o.id,offer:(await dispatchOrder(f,o.id)).offer?.id};
};
beforeEach(async()=>{
  f=await dispatchFixture({config:{DISPATCH_EXPIRY_POLL_INTERVAL_MS:60,OUTBOX_POLL_INTERVAL_MS:60,
    DISPATCH_RETRY_DELAY_MS:350}});
  scheduler=createExpiryScheduler(f);
  a=await f.actors(2);
  [r,other]=a.riders;
  await ping(f.base,r,a.origin);
  ({order:id,offer}=await dispatch());
});
afterEach(async()=>{
  await scheduler.stop();
  await f.close();
  expect(f.pool.ended).toBe(true);
  expect(f.pool.totalCount).toBe(0);
});

it('accepts with evaluation disabled, preserves READY and replays after deadline',async()=>{
  const app=createApp({...f,env:{...f.env,ENABLE_EVAL_ENDPOINTS:false}});
  const docs=await request(app).get('/docs/openapi.json');
  expect(docs.body.paths['/api/riders/{id}/offers/{offerId}/accept'].post).toBeTruthy();
  const res=await accept(r,offer,app).expect(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.body).toEqual({offer_id:offer,order_id:id,rider_id:r.id,status:'ACCEPTED'});
  const initial=await order();
  expect(initial).toMatchObject({assigned_rider_id:r.id,status:'READY',payment_status:'SUCCESS'});
  expect(initial.assigned_at).toEqual((await offers())[0].responded_at);
  await expire();
  await scheduler.poll();
  expect((await accept().send({})).body).toEqual(res.body);
  expect(await load()).toBe(1);
  expect((await order()).assigned_at).toEqual(initial.assigned_at);
  expect((await offers())[0].status).toBe('ACCEPTED');
  expect(await sql('SELECT id FROM order_status_history')).toEqual([]);
});

it('rejects invalid auth, cross-profile and foreign offers without leakage',async()=>{
  await request(f.base).post(path()).expect(401);
  await accept({...r,token:'invalid'}).expect(401);
  await accept(a.customer).expect(403);
  await accept(a.shop).expect(403);
  await accept({...r,id:other.id}).expect(403);
  await accept(other).expect(404,{error:{code:'OFFER_NOT_FOUND'}});
  await accept(r,randomUUID()).expect(404,{error:{code:'OFFER_NOT_FOUND'}});
  await accept(r,'invalid').expect(400);
  await accept({...r,id:'malformed'}).expect(400);
  await accept().send({order_id:id}).expect(400);
  await accept().send('capacity=30').expect(400);
  expect(await load()).toBe(0);
});

it.each([
  ["UPDATE dispatch_offers SET status='REJECTED'",'OFFER_NOT_PENDING'],
  ["UPDATE dispatch_offers SET status='CANCELLED'",'OFFER_NOT_PENDING'],
  ["UPDATE dispatch_offers SET status='ACCEPTED'",'ASSIGNMENT_INCONSISTENT'],
  ["UPDATE orders SET payment_status='PENDING'",'PAYMENT_REQUIRED'],
  ["UPDATE orders SET status='ACCEPTED'",'INVALID_ORDER_STATE'],
  ['UPDATE orders SET assigned_rider_id=(SELECT id FROM riders LIMIT 1)','ORDER_ALREADY_ASSIGNED'],
  ['UPDATE riders SET is_available=false','RIDER_UNAVAILABLE'],
  ['UPDATE riders SET active_load=1','RIDER_LOAD_INCONSISTENT'],
])('rejects %s',async(statement,code)=>{
  await sql(statement);
  await accept().expect(409,{error:{code}});
});
it('rejects offline and unavailable Redis',async()=>{
  await f.redis.unlink(f.keys.location(r.id));
  await accept().expect(409,{error:{code:'RIDER_OFFLINE'}});
  await f.redis.set(f.keys.seen,'wrong-type');
  await accept().expect(503,{error:{code:'LOCATION_SERVICE_UNAVAILABLE'}});
  expect(await load()).toBe(0);
});

it.each(['riders','outbox_events'])('rolls back all writes on %s failure',async table=>{
  await sql(table==='riders'?'ALTER TABLE riders ADD CHECK (active_load=0)':
    "ALTER TABLE outbox_events ADD CHECK (status='PENDING')");
  await accept().expect(500,{error:{code:'INTERNAL_ERROR'}});
  expect((await offers())[0].status).toBe('PENDING');
  expect((await order()).assigned_rider_id).toBeNull();
  expect(await load()).toBe(0);
});

it('50 simultaneous HTTP retries produce a single assignment',async()=>{
  const results=await Promise.all(Array.from({length:50},()=>accept()));
  expect(results.every(x=>x.status===200 && x.body.order_id===id)).toBe(true);
  expect(await load()).toBe(1);
  expect(await offers()).toHaveLength(1);
},15000);

it.each([1,2])('limits competing HTTP assignments to capacity %i',async capacity=>{
  const second=await dispatch();
  await sql('UPDATE riders SET capacity=$1',capacity);
  const results=await Promise.all([accept(),accept(r,second.offer)]);
  expect(results.filter(x=>x.status===200)).toHaveLength(capacity);
  if(capacity===1) expect(results.find(x=>x.status===409).body.error.code).toBe('RIDER_CAPACITY_EXCEEDED');
  expect(await load()).toBe(capacity);
});

it('orders acceptance against competing dispatch under the rider lock',async()=>{
  await sql('UPDATE riders SET capacity=1');
  const [res,next]=await Promise.all([accept(),dispatch()]);
  expect(res.status).toBe(200);
  expect(next.offer).toBeUndefined();
  expect(await load()).toBe(1);
});

it('rejects acceptance when the order lock is obtained after the deadline',async()=>{
  await sql("UPDATE dispatch_offers SET expires_at=clock_timestamp()+interval '1 second'");
  const db=await f.pool.connect();
  try{
    await db.query('BEGIN');
    await db.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE',[id]);
    const response=accept().then(x=>x);
    // Observe the waiter from a separate autocommit connection for fresh activity snapshots.
    await until(async()=> (await sql(`SELECT 1 FROM pg_stat_activity
      WHERE $2=ANY(pg_blocking_pids(pid)) AND query_start <
      (SELECT expires_at FROM dispatch_offers WHERE id=$1)`,offer,db.processID)).length,900,10);
    await db.query("SELECT pg_sleep(1.05)");
    await db.query('COMMIT');
    expect((await response).body.error.code).toBe('OFFER_EXPIRED');
    expect(await load()).toBe(0);
  }finally{await db.query('ROLLBACK');db.release();}
});

it('races expiration and late acceptance, excluding the offer before polling',async()=>{
  await expire();
  const listing=await request(f.base).get('/api/riders/'+r.id+'/offers').auth(r.token,{type:'bearer'});
  expect(listing.body.offers).toEqual([]);
  const [res]=await Promise.all([accept(),scheduler.poll(),createExpiryScheduler(f).poll()]);
  expect(res.body.error.code).toBe('OFFER_EXPIRED');
  expect((await offers())[0].status).toBe('EXPIRED');
  expect(await load()).toBe(0);
  expect(await sql('SELECT status,dispatch_generation FROM outbox_events')).toEqual([
    {status:'PENDING',dispatch_generation:offer}]);
});

it('fences old publication, survives restart and bypasses an old waiting job',async()=>{
  await alternative();
  const q=f.newQueue();
  const [claim]=await claimReady(f.pool,f.env);
  await enqueue(q,id);
  await expire();
  await scheduler.poll();
  await scheduler.stop();
  expect(await acknowledge(f.pool,claim,f.env)).toBe(false);
  const pub=f.publisher(q);
  await pub.poll();
  expect(await q.getWaitingCount()).toBe(2);
  f.worker();
  const next=await until(async()=> (await offers())[1]);
  expect(next.rider_id).toBe(other.id);
  const [lost,won]=await Promise.all([accept(),accept(other,next.id)]);
  expect([lost.status,won.status]).toEqual([409,200]);
  expect((await order()).assigned_rider_id).toBe(other.id);
  expect((await offers()).filter(x=>x.status==='ACCEPTED')).toHaveLength(1);
});

it('recovers historical expiry and retries until a second rider appears',async()=>{
  await sql("UPDATE outbox_events SET status='PROCESSED',dispatch_check_at=NULL");
  await expire();
  const q=f.newQueue();
  f.worker();
  f.publisher(q).start();
  scheduler.start();
  await until(async()=>await q.getDelayedCount()===1);
  expect(await offers()).toHaveLength(1);
  await alternative();
  expect((await until(async()=> (await offers())[1])).rider_id).toBe(other.id);
});

it.each(['missing','disarmed','failed'])('repairs %s historical work',async mode=>{
  const [orphan]=await f.seed(a);
  if(mode==='missing') await sql('DELETE FROM outbox_events WHERE aggregate_id=$1',orphan.id);
  else await sql("UPDATE outbox_events SET status=$1 WHERE aggregate_id=$2",mode==='failed'?'FAILED':'PROCESSED',orphan.id);
  await Promise.all([scheduler.poll(),createExpiryScheduler(f).poll()]);
  expect(await sql('SELECT status FROM outbox_events WHERE aggregate_id=$1',orphan.id)).toEqual([{status:'PENDING'}]);
  expect((await offers())[0].status).toBe('PENDING');
});

it('keeps expiration and rearming atomic on database failure',async()=>{
  await expire();
  await sql('ALTER TABLE outbox_events ADD CHECK (dispatch_generation IS NULL)');
  await scheduler.poll();
  expect((await offers())[0].status).toBe('PENDING');
});

it('does not release another assignment when expiring a reservation',async()=>{
  const second=await dispatch();
  await accept(r,second.offer).expect(200);
  await expire();
  await scheduler.poll();
  expect(await load()).toBe(1);
  expect((await dispatch()).offer).toBeTruthy();
});

it('serializes acceptance versus cancellation',async()=>{
  const [res]=await Promise.all([accept(),change(f.base,a.shop,id,'CANCELLED')]);
  expect([200,409]).toContain(res.status);
  expect((await order()).status).toBe('CANCELLED');
  expect(await load()).toBe(0);
  expect((await offers())[0].status).toBe(res.status===200?'ACCEPTED':'CANCELLED');
});

it('cancellation racing expiry and redispatch prevents new work',async()=>{
  await alternative();
  await expire();
  await Promise.all([scheduler.poll(),dispatchOrder(f,id),change(f.base,a.shop,id,'CANCELLED')]);
  await scheduler.poll();
  expect((await offers()).some(x=>x.status==='PENDING')).toBe(false);
  expect((await dispatchOrder(f,id)).outcome).toBe('ineligible');
});

it.each(['DELIVERED','CANCELLED'])('release and replay after %s',async status=>{
  await sql('UPDATE riders SET capacity=1');
  await accept().expect(200);
  if(status==='DELIVERED'){
    for(const state of ['PICKED_UP','DELIVERED']){
      await request(f.base).post('/api/orders/'+id+'/status').auth(other.token,{type:'bearer'})
        .send({status:state}).expect(404);
    }
    await change(f.base,r,id,'PICKED_UP');
  }
  const actor=status==='DELIVERED'?r:a.shop;
  await change(f.base,actor,id,status);
  await change(f.base,actor,id,status);
  await accept().expect(200);
  expect((await order()).status).toBe(status);
  expect(await load()).toBe(0);
  expect((await dispatch()).offer).toBeTruthy();
});

it('delivery and a new acceptance leave one occupied slot',async()=>{
  await accept().expect(200);
  const second=await dispatch();
  await change(f.base,r,id,'PICKED_UP');
  await Promise.all([change(f.base,r,id,'DELIVERED'),accept(r,second.offer).expect(200)]);
  expect(await load()).toBe(1);
});

it('bounds expiry configuration and processes one configured page',async()=>{
  const {JWT_SECRET,DATABASE_URL,REDIS_URL}=f.env;
  const base={JWT_SECRET,DATABASE_URL,REDIS_URL};
  expect(parseEnv(base)).toMatchObject({DISPATCH_EXPIRY_POLL_INTERVAL_MS:500,DISPATCH_EXPIRY_BATCH_SIZE:50});
  expect(()=>parseEnv({...base,DISPATCH_EXPIRY_POLL_INTERVAL_MS:0})).toThrow();
  expect(()=>parseEnv({...base,DISPATCH_EXPIRY_BATCH_SIZE:201})).toThrow();
  await dispatch();
  await sql("UPDATE dispatch_offers SET created_at=now()-interval '40 seconds',expires_at=now()");
  const limited=createExpiryScheduler({...f,env:{...f.env,DISPATCH_EXPIRY_BATCH_SIZE:1}});
  await limited.poll();
  expect((await offers()).filter(o=>o.status==='EXPIRED')).toHaveLength(1);
  await limited.poll();
  expect((await offers()).filter(o=>o.status==='EXPIRED')).toHaveLength(2);
});

it('stops the scheduler and prevents overlapping polls',async()=>{
  scheduler.start();
  expect(scheduler.poll()).toBe(scheduler.poll());
  await scheduler.stop();
  await expire();
  await new Promise(resolve=>setTimeout(resolve,150));
  expect((await offers())[0].status).toBe('PENDING');
});

it('keeps a concurrent acceptance reserved through expiry and cancellation of the other order',async()=>{
  const second=await dispatch();
  await expire();
  await Promise.all([
    accept(r,second.offer).expect(200),accept(r,second.offer).expect(200),
    scheduler.poll(),change(f.base,a.shop,id,'CANCELLED')
  ]);
  expect(await load()).toBe(1);
  expect((await offers()).filter(x=>x.status==='ACCEPTED')).toMatchObject([{order_id:second.order}]);
  await Promise.all([dispatch(),dispatch(),dispatch()]);
  expect((await offers()).filter(x=>x.status==='PENDING')).toHaveLength(1);
  expect(await load()).toBe(1);
});

import { afterEach, beforeEach, expect, it } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { dispatchFixture, ping, change, until } from './support/dispatch-fixture.js';
import { stream } from './support/stream.js';
import { provisionActor } from '../src/modules/auth/actors.js';
import { signToken } from '../src/modules/auth/credentials.js';
import { dispatchOrder } from '../src/modules/dispatch/service.js';
import { verifyTracking } from '../scripts/verify-tracking.js';

let f,a,r,other,id,hub,clients;
beforeEach(async()=>{
  f=await dispatchFixture({config:{TRACKING_HEARTBEAT_INTERVAL_MS:250,TRACKING_RECONCILE_INTERVAL_MS:500,
    TRACKING_MAX_CONNECTIONS:4,TRACKING_MAX_CONNECTIONS_PER_USER:3}});
  hub=f.app.locals.tracking;
  clients=[];
  a=await f.actors(2);
  [r,other]=a.riders;
  id=(await f.seed(a))[0].id;
});
afterEach(async()=>{
  for(const c of clients) c.close();
  await hub.close();
  expect(hub.stats()).toMatchObject({active:0,orders:0,riders:0,users:0,timer:false});
  expect(hub.subscriber).toBeUndefined();
  await f.close();
  expect(f.pool.totalCount).toBe(0);
});
const path=oid=>'/api/orders/'+oid+'/track';
const get=(actor,oid=id)=>request(f.app).get(path(oid)).auth(actor.token,{type:'bearer'});
async function open(actor=a.customer,oid=id){
  const c=await stream(f.base,oid,actor);
  clients.push(c);
  c.initial=await c.next('tracking_snapshot');
  return c;
}
const move=(offset=0,actor=r)=>ping(f.base,actor,{...a.origin,lat:a.origin.lat+offset});
async function assign(oid=id){
  const {offer}=await dispatchOrder(f,oid);
  await request(f.app).post('/api/riders/'+r.id+'/offers/'+offer.id+'/accept')
    .auth(r.token,{type:'bearer'}).expect(200);
}
async function admin(seconds){
  const actor=await provisionActor(f.pool,f.env,{name:'Test',email:'test@example.org',role:'ADMIN'},{tokenOnly:true});
  return {token:signToken(actor,{...f.env,JWT_EXPIRES_IN:seconds})};
}

it('reconciles a batch ETA change even without a new GPS ping',async()=>{
  await move();
  await assign();
  const c=await open();
  const second=(await f.seed(a))[0].id;
  await assign(second);
  const refreshed=await c.next('tracking_snapshot',3000);
  expect(refreshed.eta_seconds).toBe(c.initial.eta_seconds+f.env.ETA_PICKUP_BUFFER_SECONDS);
  expect(refreshed.rider_location).toEqual(c.initial.rider_location);
  expect(JSON.stringify(refreshed)).not.toContain(second);
});

it('returns JSON authentication, UUID and ownership errors before SSE',async()=>{
  await request(f.app).get(path(id)).expect('Content-Type',/json/).expect(401);
  await get({token:'bad'}).expect(401);
  await get(a.customer,'bad').expect(400);
  await get(a.customer,randomUUID()).expect(404);
  const stranger=await f.actors(1);
  await get(stranger.customer).expect(404);
  await get(stranger.shop).expect(404);
  await get(r).expect(404);
  expect(hub.stats().active).toBe(0);
});
it('documents SSE, sends headers, minimal fields and heartbeat',async()=>{
  const docs=await request(f.app).get('/docs/openapi.json');
  expect(docs.body.paths[path('{id}')].get.responses[200].content['text/event-stream']).toBeTruthy();
  const c=await open();
  expect(c.response.headers).toMatchObject({'content-type':'text/event-stream; charset=utf-8',
    'cache-control':'no-cache, no-transform','x-accel-buffering':'no',connection:'keep-alive'});
  expect(c.initial).toEqual({version:1,order_id:id,status:'READY',payment_status:'SUCCESS',
    assigned_rider_id:null,rider_location:null,rider_online:null,eta_method:null,eta_seconds:null,
    estimated_delivery_at:null,updated_at:expect.any(String)});
  await until(()=>c.comments);
  expect(f.pool.idleCount).toBe(f.pool.totalCount);
});
it('allows owning restaurant, customer, assigned rider and admin',async()=>{
  await move();
  await assign();
  for(const actor of [a.shop,a.customer,r,await admin(60)]){
    expect((await open(actor)).initial).toMatchObject({assigned_rider_id:r.id,rider_online:true,
      rider_location:a.origin,eta_method:'via_pickup'});
  }
  await get(other).expect(404);
});
it('terminates on role revocation',async()=>{
  const c=await open();
  await f.rows("UPDATE users SET role='ADMIN' WHERE id=(SELECT user_id FROM customers WHERE id=$1)",a.customer.id);
  await c.eof();
  expect(c.events).toHaveLength(1);
});
it('expires active tokens and rejects the expired JWT on reconnect',async()=>{
  const actor=await admin(2);
  const c=await open(actor);
  await c.eof();
  await get(actor).expect(401);
});
it('closes former rider access on assignment change',async()=>{
  await move();
  await assign();
  const c=await open(r);
  await f.rows('UPDATE orders SET assigned_rider_id=$1',other.id);
  await move(0.002,other);
  await c.eof();
  expect(c.events).toHaveLength(1);
});
it('delivers assignment and GPS to two orders and three tabs with one subscriber',async()=>{
  const second=(await f.seed(a))[0].id;
  const c=await open();
  const sub=hub.subscriber;
  const tabs=[c,await open(),await open(a.customer,second)];
  await move();
  await assign();
  await assign(second);
  for(const tab of tabs) expect((await tab.next('rider_assigned')).status).toBe('READY');
  expect(hub.subscriber).toBe(sub);
  expect(hub.stats()).toMatchObject({orders:2,riders:1,active:3});
  await move(0.002,other);
  await move(0.003);
  for(const tab of tabs){
    expect((await tab.next('rider_location')).rider_location.lat).toBe(a.origin.lat+0.003);
    expect(tab.events).toHaveLength(3);
  }
});
it('ignores malformed, stale, out-of-order, duplicate and fabricated GPS hints',async()=>{
  await move();
  await assign();
  const c=await open();
  const stored=JSON.parse(await f.redis.get(f.keys.location(r.id)));
  for(const event of ['bad',stored,{...stored,lat:3,timestamp:0},
    {...stored,lat:1,timestamp:stored.timestamp-1},{...stored,lat:9,timestamp:Date.now()}]){
    await f.redis.publish(f.keys.channel,JSON.stringify(event));
  }
  await sleep(120);
  expect(c.events).toHaveLength(1);
  await move(0.004);
  expect((await c.next('rider_location')).rider_location.lat).toBe(a.origin.lat+0.004);
});
it('recovers a ping concurrent with the first location snapshot',async()=>{
  await move();
  await assign();
  const read=f.locations.readLocations;
  let first=true;
  f.locations.readLocations=async ids=>{
    const saved=await read(ids);
    if(first){first=false;await move(0.005);}
    return saved;
  };
  const c=await open();
  expect(c.initial.rider_location.lat).toBe(a.origin.lat);
  expect((await c.next('rider_location')).rider_location.lat).toBe(a.origin.lat+0.005);
});
it('resubscribes and repairs a missed update after connection loss',async()=>{
  f.env.TRACKING_RECONCILE_INTERVAL_MS=60000;
  await move();
  await assign();
  const c=await open();
  const sub=hub.subscriber;
  await until(()=>sub.status==='ready');
  sub.disconnect();
  await until(()=>sub.status==='end');
  await move(0.006);
  await sub.connect();
  expect((await c.next('rider_location',3000)).rider_location.lat).toBe(a.origin.lat+0.006);
  await move(0.007);
  expect((await c.next('rider_location',3000)).rider_location.lat).toBe(a.origin.lat+0.007);
});
it('removes stale coordinates and ETA without changing assignment',async()=>{
  await move();
  await assign();
  const c=await open();
  const key=f.keys.location(r.id);
  const old=JSON.parse(await f.redis.get(key));
  old.timestamp-=61000;
  await f.redis.multi().set(key,JSON.stringify(old)).zadd(f.keys.seen,old.timestamp,r.id).exec();
  expect(await c.next('rider_offline')).toMatchObject({rider_location:null,eta_seconds:null,assigned_rider_id:r.id});
  await move(0.003);
  expect((await c.next('rider_online')).eta_seconds).toBeGreaterThan(0);
});
it('reconciles missed status and ends with an authoritative terminal snapshot',async()=>{
  const c=await open();
  await f.rows("UPDATE orders SET status='CANCELLED',updated_at=now()");
  expect((await c.next('tracking_complete')).status).toBe('CANCELLED');
  await c.eof();
  const again=await open();
  expect(again.initial.status).toBe('CANCELLED');
  await again.eof();
});
it('receives committed notifications from another API instance before reconciliation',async()=>{
  f.env.TRACKING_RECONCILE_INTERVAL_MS=60000;
  const c=await open();
  await until(async()=>Number((await f.redis.pubsub('NUMSUB',f.env.RIDER_REDIS_NAMESPACE+':tracking:orders'))[1])===1);
  const remote=createApp(f);
  await request(remote).post('/api/orders/'+id+'/status').auth(a.shop.token,{type:'bearer'})
    .send({status:'CANCELLED',reason:'test'}).expect(200);
  expect((await c.next('tracking_complete',2500)).status).toBe('CANCELLED');
  await c.eof();
});
it('returns JSON on initial location failure and releases the registry',async()=>{
  await move();
  await assign();
  await f.redis.set(f.keys.seen,'wrong-type');
  await get(a.customer).expect('Content-Type',/json/).expect(503,{error:{code:'TRACKING_UNAVAILABLE'}});
  expect(hub.stats().active).toBe(0);
});
it('does not publish rolled-back cancellation',async()=>{
  const c=await open();
  await f.rows('ALTER TABLE order_status_history ADD CHECK (false)');
  await request(f.app).post('/api/orders/'+id+'/status').auth(a.shop.token,{type:'bearer'})
    .send({status:'CANCELLED',reason:'Test'}).expect(500);
  await sleep(650);
  expect(c.events).toHaveLength(1);
  await f.rows('ALTER TABLE order_status_history DROP CONSTRAINT order_status_history_check');
  await change(f.base,a.shop,id,'CANCELLED');
  expect((await c.next('tracking_complete')).status).toBe('CANCELLED');
  await c.eof();
});
it('limits admission per user and globally, frees slots after abort',async()=>{
  const c=await open();
  await open();
  await open();
  await get(a.customer).expect(429);
  await open(a.shop);
  await get(a.shop).expect(429);
  c.close();
  await until(()=>hub.stats().active===3);
  await open();
});
it('repeated disconnects release subscribers, timers and listeners',async()=>{
  for(let i=0;i<8;i++){
    const c=await open();
    const sub=hub.subscriber;
    c.close();
    await until(()=>!hub.stats().active && sub.status==='end');
    expect(sub.listenerCount('message')).toBe(0);
    expect(hub.stats().timer).toBe(false);
  }
});
it('disconnects a blocked socket while keeping a healthy stream',async()=>{
  await move();
  await assign();
  let blocked;
  const capture=(req,res)=>{if(req.url===path(id)) blocked=res;};
  const server=f.app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  server.prependListener('request',capture);
  const healthy=await open();
  try{
    const slow=await stream('http://127.0.0.1:'+server.address().port,id,a.customer,{pause:true});
    clients.push(slow);
    blocked.cork();
    blocked.write(':'+ ' '.repeat(blocked.writableHighWaterMark)+'\n\n');
    await move(0.001);
    await until(()=>hub.stats().backpressure===1);
    expect((await healthy.next('rider_location')).rider_online).toBe(true);
  }finally{
    blocked?.destroy();
    await new Promise(resolve=>server.close(resolve));
  }
},15000);
it('closes active streams on shutdown and rejects further admission',async()=>{
  const c=await open();
  await hub.close();
  await c.eof();
  await get(a.customer).expect(503);
});
it('runs public signed payment through assignment, pickup, delivery and closure',async()=>{
  f.worker();
  f.publisher(f.newQueue()).start();
  await verifyTracking(f.base,f.env.PAYMENT_WEBHOOK_SECRET);
},25000);

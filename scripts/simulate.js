import pino from 'pino';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { dispatchFixture } from '../tests/support/dispatch-fixture.js';
import { stream } from '../tests/support/stream.js';
import { signedDelivery } from './verify-payment.js';
import { createExpiryScheduler } from '../src/modules/dispatch/expiration.js';

const defaults = { orders: 200, riders: 100, restaurants: 10, concurrency: 15, seed: 42 };
const { values } = parseArgs({ options: Object.fromEntries(Object.entries(defaults)
  .map(([key,n]) => [key,{ type:'string', default:String(n) }])) });
const options = Object.fromEntries(Object.entries(values).map(([key,value]) => [key,Number(value)]));
const { orders, riders, restaurants, concurrency, seed } = options;
for (const [key,max] of Object.entries({orders:1000,riders:999,restaurants:500,concurrency:100,seed:0xffffffff})) {
  assert(Number.isInteger(options[key]) && options[key] >= (key==='seed'?0:1) && options[key]<=max,key);
}
assert(orders+riders+restaurants+1<=2000,'Evaluation batch too large');
let state=seed;
function random() {
  state=(Math.imul(1664525,state)+1013904223)>>>0;
  return state/2**32;
}

function percentiles(samples) {
  samples.sort((a,b)=>a-b);
  return [0.5,0.95,0.99].map(p=>Number(samples[Math.ceil(p*samples.length)-1]?.toFixed(2)));
}

// Drain outstanding work on failure before tearing down the isolated fixture.
async function batch(list,fn) {
  let index=0, failure;
  await Promise.all(Array.from({length:Math.min(concurrency,list.length)},async()=>{
    while(!failure && index<list.length) {
      const i=index++;
      try { await fn(list[i],i); } catch(error) { failure=error; }
    }
  }));
  if(failure) throw failure;
}

let batches=0,surgeDecisions=0,peakRatio=0;
const incompatible=new Set();
const logger=pino({level:'silent'});
logger.info=(data,message)=>{
  if(message==='Offer accepted' && data.batched) batches++;
  if(message==='Dispatch candidates' && data.surge) {
    surgeDecisions++;
    peakRatio=Math.max(peakRatio,data.ratio);
  }
};
const f=await dispatchFixture({logger,production:true,config:{SUPPORT_AI_ENABLED:false}});
const expiry=createExpiryScheduler(f);
const feeds=new Map(), gps=[], starts=new Map(), tasks=new Map();
const started=performance.now();
let timer, moving, failed, late, replayed=false, peakWaiting=0, samples=0;
async function request(path,actor,body,headers={},expected=200,init) {
  const response=await fetch(f.base+'/api/'+path,{
    ...(init??{method:body===undefined?'GET':'POST',
      headers:{'Content-Type':'application/json',...headers,...(actor && {Authorization:'Bearer '+actor.token})},
      body:body===undefined?undefined:JSON.stringify(body)}),
    signal:AbortSignal.timeout(10000),redirect:'error'
  });
  const data=await response.json();
  if(expected===200 && path.endsWith('/accept') && response.status===409 &&
     data.error?.code==='ROUTE_INCOMPATIBLE') return null;
  assert.equal(response.status,expected,path+' '+response.status+' '+data.error?.code);
  return data;
}

async function checkLoads() {
  const [row]=await f.rows(`WITH loads AS (
    SELECT r.id,r.capacity,r.active_load,
      (SELECT count(*) FROM orders WHERE assigned_rider_id=r.id AND status IN ('READY','PICKED_UP')) actual,
      (SELECT count(*) FROM dispatch_offers WHERE rider_id=r.id AND status='PENDING'
        AND expires_at>statement_timestamp()) pending FROM riders r)
    SELECT count(*) FILTER (WHERE actual<>active_load OR active_load+pending>capacity)::int violations,
      (SELECT count(*) FROM orders o WHERE status='READY' AND assigned_rider_id IS NULL
        AND NOT EXISTS (SELECT FROM dispatch_offers WHERE order_id=o.id AND status='PENDING'
          AND expires_at>statement_timestamp()))::int waiting,
      sum(capacity-active_load-pending)::int free FROM loads`);
  assert.equal(row.violations,0,'Load or reservation violation');
  peakWaiting=Math.max(peakWaiting,row.waiting-row.free+2); // exclude distant control rider
  samples++;
}

async function run() {
  const near={lat:28.61,lng:77.21};
  const actors=await request('eval/actors',null,{riders:riders+1,restaurants,customers:orders,near,rider_capacity:2});
  const control=actors.riders.pop();
  const distant={lat:29,lng:77};
  await request('riders/'+control.id+'/location',control,distant);
  const lastPing=Date.now();
  assert((await f.locations.findNearbyRiders(distant)).some(x=>x.rider_id===control.id));
  const fleet=actors.riders.map(actor=>({actor,angle:random()*2*Math.PI,
    lat:near.lat+(random()-.5)*.01,lng:near.lng+(random()-.5)*.01}));
  // Travel roughly 25 metres per tick, steering toward the first active stop.
  async function move(r) {
    const goal=r.stop;
    const angle=goal?Math.atan2(goal.lat-r.lat,(goal.lng-r.lng)*.88):r.angle;
    const step=goal?Math.min(.000225,Math.hypot(goal.lat-r.lat,(goal.lng-r.lng)*.88)):.000225;
    r.lat+=step*Math.sin(angle);
    r.lng+=step*Math.cos(angle)/.88;
    const start=performance.now();
    const result=await request('riders/'+r.actor.id+'/location',r.actor,{lat:r.lat,lng:r.lng});
    starts.set(r.actor.id+result.updated_at,start);
    gps.push(performance.now()-start);
  }
  await batch(fleet,move);
  timer=setInterval(()=>{
    if(!moving && !failed) moving=batch(fleet,move).catch(e=>{failed=e;}).finally(()=>{moving=null;});
  },5000);
  const shops=actors.restaurants;
  await batch(shops,async shop=>{
    const {profile}=await request('auth/me',shop);
    shop.point={lat:profile.latitude,lng:profile.longitude};
  });
  const plans=actors.customers.map((customer,i)=>({customer,shop:shops[i%restaurants],key:'simulation-'+i,
    target:{lat:near.lat+(random()-.5)*.02,lng:near.lng+(random()-.5)*.02}}));
  await f.worker().worker.waitUntilReady();
  f.publisher(f.newQueue()).start();
  expiry.start();
  const begin=performance.now();
  await batch(plans,async (p,i)=>{
    const create=expected=>request('orders',p.customer,{restaurant_id:p.shop.id,
      delivery_lat:p.target.lat,delivery_lng:p.target.lng,items:[{name:'Pizza',quantity:2,unit_price:25000}]},
      {'Idempotency-Key':p.key},expected);
    const order=await create(201);
    p.id=order.id;
    if(i%10===0) assert.equal((await create(200)).id,p.id);
    tasks.set(p.id,p);
  });
  const creationRps=orders*1000/(performance.now()-begin);
  assert.equal(tasks.size,orders);
  const status=(p,actor,status)=>request('orders/'+p.id+'/status',actor,{status});
  await batch(plans,async(p,i)=>{
    const bytes=Buffer.from(JSON.stringify({id:'evt_'+p.key,type:'payment.succeeded',data:{order_id:p.id,amount:50000}}));
    const pay=()=>request('payments/webhook',null,null,{},200,signedDelivery(f.env.PAYMENT_WEBHOOK_SECRET,bytes));
    await pay();
    if(i%10===0) await pay();
    if(i<5) feeds.set(p.id,await stream(f.base,p.id,p.customer));
    await status(p,p.shop,'ACCEPTED');
    await status(p,p.shop,'READY');
  });

  let delivered=0;
  const accept=(r,id,expected)=>request('riders/'+r.actor.id+'/offers/'+id+'/accept',r.actor,{}, {},expected);
  while(delivered<orders || !late?.checked) {
    if(failed) throw failed;
    if(performance.now()-started>120000) {
      console.error(await f.rows('SELECT status,assigned_rider_id IS NULL unassigned,count(*) FROM orders GROUP BY 1,2'));
      throw Error('120s simulation deadline exceeded');
    }
    await checkLoads();
    if(late && !late.checked && performance.now()>late.at+30100) {
      assert.equal((await accept(late.r,late.id,409)).error.code,'OFFER_EXPIRED');
      late.checked=true;
    }
    await batch(fleet,async r=>{
      const {offers}=await request('riders/'+r.actor.id+'/offers',r.actor);
      r.jobs??=[];
      for(const {offer_id:id,order_id} of offers) {
        if(!late) late={id,r,at:performance.now()};
        if(id===late.id || incompatible.has(id)) continue;
        const p=tasks.get(order_id);
        assert(!p.rider,'Double assignment');
        const accepted=await accept(r,id);
        if(!accepted) {
          // Leave this reservation to normal expiration and redispatch.
          incompatible.add(id);
          continue;
        }
        assert.equal(accepted.order_id,p.id);
        if(!replayed) {
          replayed=true;
          assert.equal((await accept(r,id)).order_id,p.id);
        }
        p.rider=r.actor.id;
        p.at=performance.now();
        r.jobs.push(p);
      }
      for(const p of [...r.jobs]) {
        const age=performance.now()-p.at;
        if(!p.picked && age>=3000) {
          await status(p,r.actor,'PICKED_UP');
          p.picked=true;
        } else if(p.picked && age>=11000) {
          await status(p,r.actor,'DELIVERED');
          r.jobs.splice(r.jobs.indexOf(p),1);
          delivered++;
        }
      }
      const next=r.jobs[0];
      r.stop=next && (next.picked?next.target:next.shop.point);
    });
    await sleep(600);
  }
  const completionMs=Math.round(performance.now()-started);
  await sleep(Math.max(0,60050-(Date.now()-lastPing)));
  assert.equal((await f.locations.getRiderLocation(control.id))?.online??false,false);
  assert(!(await f.locations.findNearbyRiders(distant)).some(x=>x.rider_id===control.id));
  await checkLoads();
  // Replay every persisted assignment interval, including those between load samples.
  const [audit]=await f.rows(`WITH changes AS (
    SELECT assigned_rider_id rider,assigned_at t,1 delta FROM orders
    UNION ALL SELECT assigned_rider_id,delivered_at,-1 FROM orders
  ), timeline AS (
    SELECT rider,sum(delta) OVER (PARTITION BY rider ORDER BY t,delta) load FROM changes
  ) SELECT count(*) FILTER (WHERE load>capacity OR load<0)::int violations,
    max(load)::int peak FROM timeline JOIN riders ON riders.id=rider`);
  assert.equal(audit.violations,0);
  assert.equal((await f.rows('SELECT status FROM dispatch_offers WHERE id=$1',late.id))[0].status,'EXPIRED');
  const rows=await f.rows(`SELECT o.id,o.status,o.assigned_rider_id,
    extract(epoch from (o.assigned_at-o.ready_at))*1000::float8 assignment,
    extract(epoch from (min(d.created_at)-o.ready_at))*1000::float8 offer,
    count(*) FILTER (WHERE d.status='ACCEPTED')::int accepted,
    bool_or(d.status='ACCEPTED' AND (d.responded_at>=d.expires_at OR d.rider_id<>o.assigned_rider_id)) invalid,
    (SELECT count(*)::int FROM payments WHERE order_id=o.id AND status='SUCCESS') paid,
    (SELECT count(*)::int FROM idempotency_keys WHERE order_id=o.id) keys,
    (SELECT string_agg(coalesce(previous_status,'-')||'>'||new_status,',' ORDER BY created_at)
       FROM order_status_history WHERE order_id=o.id) history
    FROM orders o JOIN dispatch_offers d ON d.order_id=o.id GROUP BY o.id`);
  assert.equal(rows.length,orders);
  assert.equal(Number((await f.rows('SELECT count(*) FROM orders'))[0].count),orders);
  const latency=[];
  for(const row of rows) {
    assert.equal(row.status,'DELIVERED');
    assert.equal(row.assigned_rider_id,tasks.get(row.id).rider);
    assert.equal(row.accepted,1);
    assert.equal(row.invalid,false);
    assert.equal(row.paid,1);
    assert.equal(row.keys,1);
    assert.equal(row.history,'->PLACED,PLACED>ACCEPTED,ACCEPTED>READY,READY>PICKED_UP,PICKED_UP>DELIVERED');
    const feed=feeds.get(row.id);
    if(!feed) continue;
    await feed.eof();
    const final=feed.events.at(-1);
    assert.equal(final.type,'tracking_complete');
    assert.equal(final.data.status,row.status);
    assert.equal(final.data.assigned_rider_id,row.assigned_rider_id);
    assert.equal(final.data.eta_seconds,0);
    for(const event of feed.events) {
      if(event.type!=='rider_location') continue;
      assert(Number.isFinite(event.data.eta_seconds));
      const start=starts.get(row.assigned_rider_id+event.data.rider_location.updated_at);
      if(start!==undefined) latency.push(event.time-start);
    }
  }
  assert(latency.length,'Missing live GPS updates');
  if(failed) throw failed;
  console.log(JSON.stringify({options,creationRps:+creationRps.toFixed(2),delivered,completionMs,
    elapsedMs:Math.round(performance.now()-started),peakWaiting,samples,streams:feeds.size,
    gps:gps.length,sse:latency.length,p50_p95_p99_ms:{offer:percentiles(rows.map(x=>x.offer)),
      assignment:percentiles(rows.map(x=>x.assignment)),gps:percentiles(gps),sse:percentiles(latency)},
    batches,surgeDecisions,peakRatio,routeConflicts:incompatible.size,peakLoad:audit.peak,
    duplicateAssignments:0,capacityViolations:audit.violations,unexpectedErrors:0}));
}
try { await run(); }
finally {
  clearInterval(timer);
  await moving;
  for(const feed of feeds.values()) feed.close();
  try { await expiry.stop(); } finally { await f.close(); }
}

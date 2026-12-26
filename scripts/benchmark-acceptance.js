import assert from 'node:assert/strict';
import pino from 'pino';
import { setTimeout as sleep } from 'node:timers/promises';
import { dispatchFixture, ping, change, until } from '../tests/support/dispatch-fixture.js';
import { createExpiryScheduler } from '../src/modules/dispatch/expiration.js';

function stats(values) {
  if (!values.length) return null;
  values.sort((a,b)=>a-b);
  return [0.5,0.95,0.99].map(p=>+(values[Math.ceil(values.length*p)-1]).toFixed(1));
}
async function batch(items,fn) {
  for(let i=0;i<items.length;i+=10) await Promise.all(items.slice(i,i+10).map(fn));
}
async function run(name,riderCount,count) {
  const http=[],transactions=[],lag=[];
  let errors=0,replays=0,late=0,capacity=0,peak=0,busy=0,maxLoad=0;
  const logger=pino({level:'silent'});
  logger.info=(x,message)=>{
    if(Number.isFinite(x.assignmentMs)){
      if(x.replay) replays++;
      else transactions.push(x.assignmentMs);
    }
    if(message==='Offer expired') lag.push(x.expiryLagMs);
  };
  logger.error=()=>errors++;
  const accelerated=['E','F','G'].includes(name);
  const f=await dispatchFixture({logger,production:true,config:{
    DISPATCH_OFFER_TTL_SECONDS:accelerated?2:30, DISPATCH_RETRY_DELAY_MS:1000,
    DISPATCH_EXPIRY_POLL_INTERVAL_MS:100,OUTBOX_POLL_INTERVAL_MS:100,
  }});
  let scheduler=createExpiryScheduler(f), timer, refreshing, recovery;
  const {rows,base}=f;
  try {
    const a=await f.actors(riderCount);
    const actors=new Map(a.riders.map(r=>[r.id,r]));
    const heartbeat=()=>batch(a.riders,r=>ping(base,r,{...a.origin,lat:a.origin.lat+a.riders.indexOf(r)*0.00005}));
    await heartbeat();
    timer=setInterval(()=>{
      if(!refreshing) refreshing=heartbeat().catch(()=>errors++).finally(()=>{refreshing=null;});
    },12000);
    const orders=await f.seed(a,count,'ACCEPTED');
    const q=f.newQueue();
    const consumer=f.worker();
    await consumer.worker.waitUntilReady();
    let publisher=f.publisher(q);
    publisher.start();
    scheduler.start();
    f.pool.on('acquire',()=>{peak=Math.max(peak,++busy);});
    f.pool.on('release',()=>busy--);
    const pending=n=>until(async()=>{
      const result=await rows(`SELECT id,order_id,rider_id FROM dispatch_offers
        WHERE status='PENDING' AND expires_at>clock_timestamp() ORDER BY created_at`);
      return result.length===n && result;
    },25000,15);
    async function accept(p) {
      const actor=actors.get(p.rider_id);
      const t=performance.now();
      const res=await fetch(base+'/api/riders/'+actor.id+'/offers/'+p.id+'/accept',{
        method:'POST',headers:{Authorization:'Bearer '+actor.token},signal:AbortSignal.timeout(8000)});
      const body=await res.json();
      http.push(performance.now()-t);
      if(res.status===200) return assert.equal(body.order_id,p.order_id);
      assert.equal(res.status,409);
      if(body.error.code==='RIDER_CAPACITY_EXCEEDED') capacity++;
      else if(body.error.code==='OFFER_EXPIRED') late++;
      else throw Error(body.error.code);
    }
    async function verifyLoad(){
      const loads=await rows(`SELECT r.active_load,r.capacity,count(o.id)::int AS actual FROM riders r
        LEFT JOIN orders o ON o.assigned_rider_id=r.id AND o.status NOT IN ('DELIVERED','CANCELLED')
        GROUP BY r.id`);
      for(const r of loads){
        assert.equal(r.active_load,r.actual);
        assert(r.active_load<=r.capacity);
        maxLoad=Math.max(maxLoad,r.active_load);
      }
    }
    const start=performance.now();
    await batch(orders,o=>change(base,a.shop,o.id,'READY'));
    const first=await pending(Math.min(count,riderCount*2));
    if(name==='C') await Promise.all(Array.from({length:50},()=>accept(first[0])));
    else if(name==='E'||name==='G'){
      if(name==='G'){
        await scheduler.stop();
        await publisher.stop();
        await consumer.close();
        await sleep(2200);
        recovery=performance.now();
        scheduler=createExpiryScheduler(f);
        scheduler.start();
        publisher=f.publisher(q);
        publisher.start();
        f.worker();
      }
      const next=await until(async()=>{
        const [p]=await rows("SELECT * FROM dispatch_offers WHERE id<>$1 AND status='PENDING'",first[0].id);
        return p;
      });
      if(recovery) recovery=Math.round(performance.now()-recovery);
      assert.notEqual(next.rider_id,first[0].rider_id);
      await accept(next);
    } else if(name==='F'){
      // Target both sides of the DB deadline while the scheduler runs.
      await Promise.all(first.map(async(p,i)=>{
        const [row]=await rows('SELECT extract(epoch FROM expires_at-clock_timestamp())*1000 AS ms FROM dispatch_offers WHERE id=$1',p.id);
        await sleep(Math.max(0,Number(row.ms)+[-400,-10,350][i%3]));
        await accept(p);
      }));
      await until(()=>lag.length===late);
      assert(late>0 && late<count);
      await pending(late);
    } else {
      await batch(first,accept);
      await verifyLoad();
      if(name==='B'){
        await batch(first.slice(0,100),async p=>{
          const actor=actors.get(p.rider_id);
          await change(base,actor,p.order_id,'PICKED_UP');
          await change(base,actor,p.order_id,'DELIVERED');
        });
        await batch(await pending(100),accept);
      }
    }
    const elapsed=performance.now()-start;
    await verifyLoad();
    const records=await rows(`SELECT o.id,o.assigned_rider_id,
      extract(epoch FROM min(p.created_at)-o.ready_at)*1000 AS first,
      extract(epoch FROM o.assigned_at-o.ready_at)*1000 AS assigned,
      count(p.id) FILTER(WHERE p.status='ACCEPTED')::int AS successes,
      count(p.id) FILTER(WHERE p.status='ACCEPTED' AND p.rider_id=o.assigned_rider_id)::int AS matches
      FROM orders o LEFT JOIN dispatch_offers p ON p.order_id=o.id GROUP BY o.id`);
    const assigned=records.filter(o=>o.assigned_rider_id);
    assert.equal(assigned.length,transactions.length);
    assert.equal(assigned.length,name==='D'?10:count-late);
    assert(records.every(o=>o.successes===Number(Boolean(o.assigned_rider_id)) && o.matches===o.successes));
    const gaps=await rows(`SELECT extract(epoch FROM b.created_at-a.expires_at)*1000 AS ms
      FROM dispatch_offers a JOIN dispatch_offers b ON a.order_id=b.order_id AND b.created_at>a.created_at
      WHERE a.status='EXPIRED'`);
    console.log(JSON.stringify({name,ms:Math.round(elapsed),assigned:assigned.length,rate:+(assigned.length*1000/elapsed).toFixed(1),
      first:stats(records.filter(o=>o.first!==null).map(o=>Number(o.first))),http:stats(http),tx:stats(transactions),
      ready:stats(assigned.map(o=>Number(o.assigned))),lag:stats(lag),gap:stats(gaps.map(x=>Number(x.ms))),
      recovery,requests:http.length,replays,late,capacity,duplicates:0,maxLoad,peak,errors}));
  } finally {
    clearInterval(timer);
    await refreshing;
    await scheduler.stop();
    await f.close();
  }
}
for(const scenario of [['A',100,100],['B',100,300],['C',1,1],['D',5,40],['E',2,1],['F',10,10],['G',2,1]]){
  if(!process.argv[2] || process.argv[2]===scenario[0]) await run(...scenario);
}

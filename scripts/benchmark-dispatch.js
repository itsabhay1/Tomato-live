import assert from 'node:assert/strict';
import pino from 'pino';
import { dispatchFixture, change, ping, until } from '../tests/support/dispatch-fixture.js';
import { claimReady } from '../src/modules/outbox/repository.js';
import { enqueue } from '../src/modules/dispatch/queue.js';

async function batch(items, fn) {
  for (let i=0; i<items.length; i+=10) await Promise.all(items.slice(i,i+10).map(fn));
}
function percentiles(values) {
  values.sort((a,b)=>a-b);
  return [0.5,0.95,0.99].map(p=>Math.round(10*values[Math.ceil(values.length*p)-1])/10);
}

async function run(name, riders, orders, workers=1) {
  const logs=[];
  const logger=pino({level:'silent'});
  logger.info = fields => { if (typeof fields==='object') logs.push(fields); };
  let errors=0, failed=0;
  logger.error=logger.warn=()=>errors++;
  const f=await dispatchFixture({logger, production:true, config:{
    OUTBOX_POLL_INTERVAL_MS:100, DISPATCH_RETRY_DELAY_MS:2000, OUTBOX_LEASE_SECONDS:5,
  }});
  let timer, refreshing;
  try {
    const a=await f.actors(riders);
    const refresh=()=>batch(a.riders,r=>ping(f.base,r,{...a.origin,lat:a.origin.lat+a.riders.indexOf(r)*0.00004}));
    if (name!=='E') await refresh();
    const seeded=await f.seed(a,orders,'ACCEPTED');
    const queue=f.newQueue();
    await queue.waitUntilReady();
    const publisher=f.publisher(queue);
    async function startWorkers(){
      for(let i=0;i<workers;i++){
        const {worker}=f.worker();
        worker.on('failed',()=>failed++);
        await worker.waitUntilReady();
      }
    }
    if(name!=='F') await startWorkers();
    if(!['F','C'].includes(name)) publisher.start();
    let peak=0, used=0, geo=0, recovery;
    f.pool.on('acquire',()=>{peak=Math.max(peak,++used);});
    f.pool.on('release',()=>used--);
    const original=f.redis.geosearch.bind(f.redis);
    f.redis.geosearch=(...args)=>{geo++;return original(...args);};
    timer=setInterval(()=>{
      if(!refreshing) refreshing=refresh().catch(()=>errors++).finally(()=>{refreshing=null;});
    },15000);
    const start=performance.now();
    await batch(seeded,({id})=>change(f.base,a.shop,id,'READY'));
    if(name==='C'){
      await publisher.poll();
      await queue.addBulk(Array.from({length:49},(_,i)=>({
        name:'dispatch',data:{orderId:seeded[0].id},opts:{jobId:'probe-'+i},
      })));
    }
    if(name==='E'){
      await until(async()=>await queue.getDelayedCount()===orders);
      recovery=performance.now();
      await refresh();
    }
    if(name==='F'){
      // Lose the publisher after one enqueue and before acknowledging either claim.
      const claims=await claimReady(f.pool,f.env);
      await enqueue(queue,claims[0].aggregate_id);
      recovery=performance.now();
      await startWorkers();
      f.publisher(queue).start();
    }
    const expected=Math.min(orders,2*riders);
    await until(async()=>{
      const [row]=await f.rows(`SELECT
        (SELECT count(*)::int FROM dispatch_offers WHERE status='PENDING' AND expires_at>now()) AS n,
        (SELECT count(*)::int FROM outbox_events WHERE status='PROCESSED') AS published`);
      if(row.n!==expected || row.published!==orders) return false;
      if(name==='C' && logs.filter(x=>x.outcome).length!==50) return false;
      return await queue.getDelayedCount()===orders-expected;
    },27000,20);
    const end=performance.now();
    const records=await f.rows(`SELECT o.id, o.status,o.assigned_rider_id, e.dispatch_check_at,
      extract(epoch from p.created_at-o.ready_at)*1000 AS latency
      FROM orders o JOIN outbox_events e ON e.aggregate_id=o.id
      LEFT JOIN dispatch_offers p ON p.order_id=o.id AND p.status='PENDING' AND p.expires_at>now()`);
    assert.equal(records.length,orders);
    assert(records.every(x=>x.status==='READY' && !x.assigned_rider_id && (x.latency || x.dispatch_check_at)));
    const violations=await f.rows(`SELECT r.id FROM riders r LEFT JOIN dispatch_offers p
      ON p.rider_id=r.id AND p.status='PENDING' AND p.expires_at>now()
      GROUP BY r.id HAVING count(p.id)>r.capacity-r.active_load OR r.active_load<>0`);
    assert.equal(violations.length,0);
    const times=records.filter(x=>x.latency).map(x=>Number(x.latency));
    assert.equal(times.length,expected);
    const measured=key=>percentiles(logs.map(x=>x[key]).filter(Number.isFinite));
    console.log(JSON.stringify({name,ms:Math.round(end-start),offers:expected,retry:orders-expected,
      perSec:+(expected*1000/(end-start)).toFixed(1),ready:percentiles(times),publish:measured('publishMs'),
      wait:measured('queueMs'),worker:measured('durationMs'),nearby:measured('discoveryMs'),
      recovery:recovery?Math.round(end-recovery):null,geo,peak,errors,failed,duplicates:records.length-orders,
      violations:violations.length}));
  } finally {
    clearInterval(timer);
    await refreshing;
    await f.close();
  }
}
for(const scenario of [['A',100,100],['B',100,300],['C',1,1],['D',5,40,3],['E',10,10],['F',2,2]]){
  if(!process.argv[2] || process.argv[2]===scenario[0]) await run(...scenario);
}

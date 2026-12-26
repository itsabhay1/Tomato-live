import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dispatchFixture, ping, until } from '../tests/support/dispatch-fixture.js';
import { enqueue, jobIdFor } from '../src/modules/dispatch/queue.js';
import { verifyFlow } from './verify-payment.js';

const containerMode=process.argv.includes('--docker');
const f=await dispatchFixture({production:true});
let base=f.base, container;
function docker(...args){
  return execFileSync('docker',args,{encoding:'utf8'}).trim();
}
async function launch(){
  const [{name}]=await f.rows('SELECT current_schema() AS name');
  assert.match(name,/^eval_[a-f0-9]{32}$/);
  const db=new URL(f.env.DATABASE_URL);
  db.hostname='postgres';
  db.port='5432';
  db.searchParams.set('options','-c search_path='+name);
  const redis=new URL(f.env.REDIS_URL);
  redis.hostname='redis';
  redis.port='6379';
  const { JWT_SECRET,PAYMENT_WEBHOOK_SECRET,DISPATCH_QUEUE_PREFIX,RIDER_REDIS_NAMESPACE }=f.env;
  const settings={JWT_SECRET,PAYMENT_WEBHOOK_SECRET,DISPATCH_QUEUE_PREFIX,RIDER_REDIS_NAMESPACE,
    ENABLE_EVAL_ENDPOINTS:'true',DATABASE_URL:db.href,REDIS_URL:redis.href};
  const postgres=docker('compose','ps','-q','postgres');
  const networks=JSON.parse(docker('inspect','--format','{{json .NetworkSettings.Networks}}',postgres));
  container=execFileSync('docker',['run','-d','--network',Object.keys(networks)[0],
    '-p','127.0.0.1::3000',...Object.keys(settings).flatMap(key=>['-e',key]),'tomato-live:phase8-check'],
    {env:{...process.env,...settings},encoding:'utf8'}).trim();
  base='http://'+docker('port',container,'3000/tcp');
}
async function post(path,data,headers={}){
  const res=await fetch(base+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},
    body:JSON.stringify(data)});
  assert(res.ok,'HTTP '+res.status);
  return res.json();
}
try {
  if(containerMode) await launch();
  await until(async()=>fetch(base+'/ready').then(r=>r.ok).catch(()=>false));
  const {riders,restaurants:[shop],customers:[customer]}=await post('eval/actors',{
    riders:2,restaurants:1,customers:1,rider_capacity:2,near:{lat:28.61,lng:77.21}});
  const [origin]=await f.rows('SELECT latitude AS lat,longitude AS lng FROM restaurants WHERE id=$1',shop.id);
  await ping(base,riders[1],{...origin,lat:origin.lat+0.003});
  await ping(base,riders[0],origin);
  const {id}=await post('orders',{restaurant_id:shop.id,delivery_lat:10,delivery_lng:10,
    items:[{name:'Pizza',quantity:2,unit_price:25000}]},
    {Authorization:'Bearer '+customer.token,'Idempotency-Key':randomUUID()});
  await verifyFlow({port:new URL(base).port,db:f.pool,orderId:id,customerToken:customer.token,
    restaurantToken:shop.token,secret:f.env.PAYMENT_WEBHOOK_SECRET});
  const q=f.newQueue();
  if(!containerMode){
    assert.deepEqual(await f.rows('SELECT status FROM outbox_events'),[{status:'PENDING'}]);
    assert.deepEqual(await f.rows('SELECT id FROM dispatch_offers'),[]);
    f.worker();
    f.publisher(q).start();
  }
  const result=await until(async()=>{
    const res=await fetch(base+'/api/riders/'+riders[0].id+'/offers',{headers:{Authorization:'Bearer '+riders[0].token}});
    assert.equal(res.status,200);
    return (await res.json()).offers[0];
  });
  assert.equal(result.order_id,id);
  const drained=()=>until(async()=>!(await q.getJob(jobIdFor(id))));
  await drained();
  await enqueue(q,id);
  await drained();
  assert.deepEqual(await f.rows('SELECT status FROM outbox_events'),[{status:'PROCESSED'}]);
  assert.deepEqual(await f.rows('SELECT id FROM dispatch_offers'),[{id:result.offer_id}]);
  assert.deepEqual(await f.rows('SELECT status,assigned_rider_id FROM orders'),[{status:'READY',assigned_rider_id:null}]);
  assert.deepEqual(await f.rows('SELECT id FROM riders WHERE active_load<>0'),[]);
  console.log('Nearest rider, pending offer, acknowledgement, duplicate and capacity checks passed');
} finally {
  try {
    if(container){
      docker('stop','-t','13',container);
      const logs=docker('logs',container);
      docker('rm',container);
      for(const msg of ['Dispatch enqueued','Offer created','Dispatch stopped','Shutdown complete']) {
        assert(logs.includes(msg),msg);
      }
      console.log('Container publisher, worker and graceful shutdown verified');
    }
  } finally { await f.close(); }
}

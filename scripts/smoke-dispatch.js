import assert from 'node:assert/strict';
import { launch } from '../tests/support/container.js';
import { randomUUID } from 'node:crypto';
import { dispatchFixture, ping, until } from '../tests/support/dispatch-fixture.js';
import { enqueue, jobIdFor } from '../src/modules/dispatch/queue.js';
import { verifyFlow } from './verify-payment.js';

const containerMode=process.argv.includes('--docker');
const f=await dispatchFixture({production:true});
let base=f.base, container;
async function post(path,data,headers={}){
  const res=await fetch(base+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},
    body:JSON.stringify(data)});
  assert(res.ok,'HTTP '+res.status);
  return res.json();
}
try {
  if(containerMode) {
    container=await launch(f,'tomato-live:phase8-check');
    base=container.base;
  }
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
      const logs=container.stop();
      for(const msg of ['Dispatch enqueued','Offer created','Dispatch stopped','Shutdown complete']) {
        assert(logs.includes(msg),msg);
      }
      console.log('Container publisher, worker and graceful shutdown verified');
    }
  } finally { await f.close(); }
}

import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { signedDelivery } from './verify-payment.js';
import { stream } from '../tests/support/stream.js';
import { until } from '../tests/support/dispatch-fixture.js';

export async function verifyTracking(base,secret,offline=false) {
  if (!secret) throw Error('Set PAYMENT_WEBHOOK_SECRET');
  async function call(path,actor,body,headers={}) {
    const res=await fetch(base+'/api/'+path,{redirect:'error',signal:AbortSignal.timeout(8000),
      method:body===undefined?'GET':'POST',headers:{...headers,...(actor&&{Authorization:'Bearer '+actor.token}),
        ...(body&&{'Content-Type':'application/json'})},body:body?JSON.stringify(body):undefined});
    if(!res.ok) throw Error(path+' returned '+res.status);
    return res.json();
  }
  const {riders:[rider],restaurants:[shop],customers:[customer]}=await call('eval/actors',null,{
    riders:1,restaurants:1,customers:1,near:{lat:28.61,lng:77.21},rider_capacity:2});
  const {profile:p}=await call('auth/me',shop);
  const point={lat:p.latitude,lng:p.longitude};
  const order=await call('orders',customer,{restaurant_id:shop.id,delivery_lat:point.lat+0.02,
    delivery_lng:point.lng,items:[{name:'Pizza',quantity:2,unit_price:25000}]},{'Idempotency-Key':randomUUID()});
  const payload=Buffer.from(JSON.stringify({id:'evt_'+randomUUID(),type:'payment.succeeded',
    data:{order_id:order.id,amount:order.total}}));
  const payment=await fetch(base+'/api/payments/webhook',{...signedDelivery(secret,payload),signal:AbortSignal.timeout(8000)});
  assert(payment.ok && (await payment.json()).received);
  const feed=await stream(base,order.id,customer);
  const path='riders/'+rider.id;
  const move=offset=>call(path+'/location',rider,{...point,lat:point.lat+offset});
  const transition=(actor,status)=>call('orders/'+order.id+'/status',actor,{status});
  try {
    const initial=await feed.next('tracking_snapshot');
    assert.equal(initial.payment_status,'SUCCESS');
    assert.equal(initial.status,'PLACED');
    assert.equal(initial.eta_seconds,null);
    for(const status of ['ACCEPTED','READY']){
      await transition(shop,status);
      assert.equal((await feed.next('order_status')).status,status);
    }
    await move(0);
    const offer=await until(async()=> (await call(path+'/offers',rider)).offers.find(x=>x.order_id===order.id),20000,200);
    await call(path+'/offers/'+offer.offer_id+'/accept',rider,null);
    const assigned=await feed.next('rider_assigned');
    assert.equal(assigned.assigned_rider_id,rider.id);
    assert.equal(assigned.status,'READY');
    assert.equal(assigned.eta_method,'via_pickup');
    await move(-0.005);
    const moved=await feed.next('rider_location');
    assert(moved.eta_seconds>assigned.eta_seconds);
    console.log('Paid, ACCEPTED, READY, assigned. ETA seconds',assigned.eta_seconds,'then',moved.eta_seconds);
    if(offline){
      const lost=await feed.next('rider_offline',75000);
      assert.equal(lost.eta_seconds,null);
      assert.equal(lost.rider_location,null);
      await move(0);
      assert.equal((await feed.next('rider_online')).rider_online,true);
      console.log('Offline and online recovery verified');
    }
    await transition(rider,'PICKED_UP');
    const pickup=await feed.next('order_status');
    assert.equal(pickup.eta_method,'direct');
    await move(0.015);
    const near=await feed.next('rider_location');
    assert(near.eta_seconds<pickup.eta_seconds);
    await transition(rider,'DELIVERED');
    const final=await feed.next('tracking_complete');
    assert.equal(final.status,'DELIVERED');
    assert.equal(final.eta_seconds,0);
    assert.equal(final.rider_location,null);
    await feed.eof();
    assert.equal((await call('auth/me',rider)).profile.active_load,0);
    console.log('Pickup ETA',pickup.eta_seconds,'then',near.eta_seconds,'DELIVERED, EOF, load 0');
  } finally { feed.close(); }
}

if(import.meta.url===pathToFileURL(process.argv[1]).href) {
  await verifyTracking('http://127.0.0.1:'+Number(process.argv[2]),process.env.PAYMENT_WEBHOOK_SECRET,
    process.argv.includes('--offline'));
}

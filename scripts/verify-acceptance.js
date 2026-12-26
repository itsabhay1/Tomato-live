import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { verifyFlow } from './verify-payment.js';
import { change, ping, until } from '../tests/support/dispatch-fixture.js';

export async function verifyAcceptance(base, db, secret, expire) {
  const call = async (path, actor, body, expected=200, headers={}) => {
    const res = await fetch(base+'/api/'+path, {
      method:body===undefined?'GET':'POST', redirect:'error', signal:AbortSignal.timeout(8000),
      headers:{...headers,...(actor && {Authorization:'Bearer '+actor.token}),
        ...(body && {'Content-Type':'application/json'})},
      body:body ? JSON.stringify(body) : undefined,
    });
    assert.equal(res.status,expected,path);
    return res.json();
  };
  const {riders,restaurants:[shop],customers:[customer]}=await call('eval/actors',null,{
    riders:2,restaurants:1,customers:1,rider_capacity:2,near:{lat:28.61,lng:77.21}});
  const {profile}=await call('auth/me',shop);
  const heartbeat=()=>Promise.all(riders.map((r,i)=>ping(base,r,{
    lat:profile.latitude+0.003*i,lng:profile.longitude})));
  await heartbeat();
  const {id}=await call('orders',customer,{restaurant_id:shop.id,delivery_lat:10,delivery_lng:10,
    items:[{name:'Pizza',quantity:2,unit_price:25000}]},201,{'Idempotency-Key':randomUUID()});
  await verifyFlow({port:new URL(base).port,db,orderId:id,customerToken:customer.token,
    restaurantToken:shop.token,secret});
  const path=r=>'riders/'+r.id+'/offers';
  const accept=(r,p,status)=>call(path(r)+'/'+p.offer_id+'/accept',r,null,status);
  let nextPing=0;
  const waitFor=async (r,timeout)=>until(async()=>{
    if(Date.now()>=nextPing){
      await heartbeat();
      nextPing=Date.now()+4500;
    }
    return (await call(path(r),r)).offers.find(x=>x.order_id===id);
  },timeout,150).catch(error=>{throw new Error('Could not obtain order offer within '+timeout+'ms',{cause:error});});
  let rider=riders[0], offer=await waitFor(rider,15000);
  if(expire){
    const first=offer;
    rider=riders[1];
    offer=await waitFor(rider,45000);
    const {rows:[record]}=await db.query(`SELECT status,expires_at-created_at=interval '30 seconds' AS exact,
      (SELECT created_at FROM dispatch_offers WHERE id=$2)>=expires_at AS after_deadline
      FROM dispatch_offers WHERE id=$1`,[first.offer_id,offer.offer_id]);
    assert.deepEqual(record,{status:'EXPIRED',exact:true,after_deadline:true});
    assert.equal((await accept(riders[0],first,409)).error.code,'OFFER_EXPIRED');
    console.log('Verified real 30s expiration, alternative rider and late rejection');
  }
  const load=async()=> (await call('auth/me',rider)).profile.active_load;
  const result=await accept(rider,offer,200);
  assert.deepEqual(result,{...offer,rider_id:rider.id,status:'ACCEPTED'});
  assert.equal(await load(),1);
  const current=await call('orders/'+id,customer);
  assert.equal(current.status,'READY');
  assert.equal(current.assigned_rider_id,rider.id);
  assert.deepEqual(await accept(rider,offer,200),result);
  assert.equal(await load(),1);
  assert.equal((await db.query("SELECT id FROM dispatch_offers WHERE order_id=$1 AND status='ACCEPTED'",[id])).rowCount,1);
  for(const status of ['PICKED_UP','DELIVERED','DELIVERED']){
    assert.equal((await change(base,rider,id,status)).status,status);
    assert.equal(await load(),status==='DELIVERED'?0:1);
  }
  console.log('Assignment, replay, pickup, delivery and release verified',id);
}

if(import.meta.url===pathToFileURL(process.argv[1]).href){
  const db=new pg.Pool({connectionString:process.env.DATABASE_URL,max:1});
  try {
    await verifyAcceptance('http://127.0.0.1:'+Number(process.argv[2]),db,
      process.env.PAYMENT_WEBHOOK_SECRET,process.argv.includes('--expire'));
  } finally { await db.end(); }
}

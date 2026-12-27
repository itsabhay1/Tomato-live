import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { signedDelivery } from './verify-payment.js';
import { until } from '../tests/support/dispatch-fixture.js';

export async function verifySupport(base,secret){
  if (!secret) throw Error('Configure PAYMENT_WEBHOOK_SECRET');
  async function call(path,actor,data,expected=200,headers={}){
    const response=await fetch(base+'/api/'+path,{
      method:data===undefined?'GET':'POST',redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{...headers,...(actor&&{Authorization:'Bearer '+actor.token}),
        ...(data&&{'Content-Type':'application/json'})},
      body:data?JSON.stringify(data):undefined});
    if(response.status!==expected)throw Error(path+' returned HTTP '+response.status);
    return response.json();
  }
  const {riders:[r],customers:[customer,other],restaurants:[shop]}=await call('eval/actors',null,{
    riders:1,restaurants:1,customers:2,near:{lat:28.61,lng:77.21},rider_capacity:2});
  const {profile}=await call('auth/me',shop);
  const {id}=await call('orders',customer,{restaurant_id:shop.id,items:[{name:'Pizza',quantity:2,unit_price:25000}],
    delivery_lat:profile.latitude+0.02,delivery_lng:profile.longitude},201,{'Idempotency-Key':randomUUID()});
  const order='orders/'+id;
  const transition=(actor,status)=>call(order+'/status',actor,{status});
  async function check(status,reason){
    const before=await call(order,customer);
    const start=performance.now();
    const result=await call('support/ask',customer,{order_id:id,question:'Where is my order, is it delayed and when will it arrive?'});
    const ms=Math.round(performance.now()-start);
    if(result.source!=='fallback') throw Error('Run this seven-stage check with the server AI disabled');
    assert.equal(result.order_id,id);
    assert.equal(result.facts.status,status);
    assert.equal(result.facts.payment_status,before.payment_status);
    assert.equal(result.facts.rider_assigned,!!before.assigned_rider_id);
    if(reason) assert.equal(result.facts.delay_reason,reason);
    assert.equal(new Set(result.tools_used).size,4);
    assert.deepEqual(await call(order,customer),before);
    console.log({http:200,ms,source:result.source,answer:result.answer,facts:result.facts,tools:result.tools_used});
  }
  await check('PLACED','PAYMENT_PENDING');
  const denied=await call('support/ask',other,{order_id:id,question:'status?'},404);
  assert.equal(denied.error.code,'NOT_FOUND');
  console.log('Other customer HTTP 404');
  const bytes=Buffer.from(JSON.stringify({id:'evt_'+randomUUID(),type:'payment.succeeded',
    data:{order_id:id,amount:50000}}));
  const payment=await fetch(base+'/api/payments/webhook',{...signedDelivery(secret,bytes),signal:AbortSignal.timeout(8000)});
  assert(payment.ok && (await payment.json()).received);
  await check('PLACED','AWAITING_RESTAURANT');
  await transition(shop,'ACCEPTED');
  await check('ACCEPTED','PREPARING_FOOD');
  await transition(shop,'READY');
  await check('READY');
  const rider='riders/'+r.id;
  const heartbeat=()=>call(rider+'/location',r,{lat:profile.latitude,lng:profile.longitude});
  let next=0;
  const offer=await until(async()=>{
    if(Date.now()>=next){await heartbeat();next=Date.now()+4500;}
    return (await call(rider+'/offers',r)).offers.find(p=>p.order_id===id);
  },30000,250);
  await call(rider+'/offers/'+offer.offer_id+'/accept',r,null);
  await check('READY','RIDER_EN_ROUTE_TO_PICKUP');
  await transition(r,'PICKED_UP');
  await check('PICKED_UP','OUT_FOR_DELIVERY');
  await transition(r,'DELIVERED');
  await check('DELIVERED','ORDER_DELIVERED');
  assert.equal((await call('auth/me',r)).profile.active_load,0);
  console.log('Seven support stages, authorization, unchanged order and load release verified');
}

if(import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.env.GEMINI_API_KEY && process.env.SUPPORT_AI_ENABLED!=='false'){
    throw Error('Disable AI on both the API and verifier for the fallback workflow');
  }
  await verifySupport('http://127.0.0.1:'+Number(process.argv[2]),process.env.PAYMENT_WEBHOOK_SECRET);
}

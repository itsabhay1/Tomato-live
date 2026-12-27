import assert from 'node:assert/strict';
import {randomUUID,createHmac} from 'node:crypto';
const secret=randomUUID();
process.env.CLOUD_BASE_URL='https://test.invalid';
process.env.PAYMENT_WEBHOOK_SECRET=secret;
const log=console.log;
let delayed=false, passed=false, overlap=0, accepting=0;
let opts,stats,mode;
console.log=s=>stats=JSON.parse(s);
let orders,actors,feeds,offers,queued,unrelated,delivered,failures,attempts,reconnects,peak,active,rate,wrong;
const send=(data,status=200)=>Response.json(data,{status,headers:status===429?{'Retry-After':'1'}:{}});
const actor=()=>({id:randomUUID(),token:randomUUID(),capacity:2,active_load:0});
function emit(o,type,extra={}){
 const stream=feeds.get(o.id);
 if(stream)stream.enqueue(new TextEncoder().encode('event: '+type+'\r\ndata: '+JSON.stringify({order_id:o.id,status:o.status,payment_status:o.payment_status,assigned_rider_id:o.assigned_rider_id,eta_seconds:o.status==='DELIVERED'?0:100,...extra})+'\r\n\r\n'));
}
globalThis.fetch=async(url,init)=>{
 active++;peak=Math.max(peak,active);
 try{
 const path=new URL(url).pathname;
 const body=init.body?JSON.parse(init.body):null;
 const id=path.split('/')[3], o=orders.get(id);
 const a=actors.find(a=>'Bearer '+a.token===init.headers.Authorization);
 if(path==='/health')return send({status:'ok'});
 if(path==='/ready')return send({status:'ready'});
 if(path==='/api/eval/actors'){
 attempts++;
 if(mode==='provision')throw Error('private');
 const list=n=>Array.from({length:n},actor);
 const group={riders:list(body.riders),customers:list(body.customers),restaurants:list(body.restaurants)};
 actors=Object.values(group).flat();
 return send(group);
 }
 if(path==='/api/auth/me')return send({profile:{...a,latitude:28.61,longitude:77.21}});
 if(path.endsWith('/location')){
 const updated_at=new Date().toISOString();
 for(const order of orders.values())if(order.assigned_rider_id===a.id && order.status!=='DELIVERED')emit(order,'rider_location',{rider_location:{updated_at}});
 return send({online:true,rider_id:a.id,updated_at});
 }
 if(path==='/api/orders'){
 const key=init.headers['Idempotency-Key'];
 const old=[...orders.values()].find(x=>x.key===key);
 if(old)return send(old);
 const order={key,id:randomUUID(),customer_id:a.id,restaurant_id:body.restaurant_id,total:50000,
 status:'PLACED',payment_status:'PENDING',created_at:new Date().toISOString()};
 orders.set(order.id,order);
 if(mode==='success'&&!failures++)throw Error('lost order response');
 return send(order,201);
 }
 if(path==='/api/payments/webhook'){
 const [time,signature]=init.headers['X-Signature'].split(',');
 if(signature!=='v1='+createHmac('sha256',secret).update(time.slice(2)+'.').update(init.body).digest('hex'))wrong++;
 if(mode==='cleanup'||mode==='unresolved')return send({},400);
 orders.get(body.data.order_id).payment_status='SUCCESS';return send({received:true});
 }
 if(path.endsWith('/track')){
 const stream=new ReadableStream({start(ctrl){
 init.signal.addEventListener("abort",()=>feeds.delete(id),{once:true});feeds.set(id,ctrl);emit(o,'tracking_snapshot');
 if(o.status==='DELIVERED'){reconnects++;ctrl.close();feeds.delete(id);}
 }});
 return new Response(stream,{headers:{'Content-Type':'text/event-stream'}});
 }
 if(path.endsWith('/status')){
 if(body.status==='CANCELLED' && mode==='unresolved')return send({},403);
 if(body.status==='PICKED_UP' && mode==='pickup'){
 o.status='PICKED_UP';return send({},400);
 }
 if(body.status==='DELIVERED'){
 if(o.assigned_rider_id!==a.id||o.status!=='PICKED_UP')wrong++;
 delivered++;a.active_load--;
 }
 o.status=body.status;o[o.status.toLowerCase()+'_at']=new Date().toISOString();
 if(o.status==='READY')queued.push(o);
 if(o.status==='DELIVERED' && feeds.has(o.id)){
 if(delivered!==1)emit(o,'tracking_complete');
 feeds.get(o.id).close();feeds.delete(o.id);
 }else emit(o,'order_status');
 return send(o);
 }
 if(path.endsWith('/offers')){
 if(mode==='success' && !rate++)return send({},429);
 if(mode==='success' && !delayed) {
 delayed=true;
 await new Promise(resolve=>setTimeout(resolve,2400));
 passed=delayed && [...orders.values()].some(x=>x.assigned_rider_id);
 }
 const mine=[];
 while(a.active_load+mine.length<2 && queued.length){
 const order=queued.shift(),offer_id=randomUUID();offers.set(offer_id,order);
 mine.push({order_id:order.id,offer_id});
 }
 return send({offers:[{order_id:unrelated,offer_id:randomUUID()},...mine]});
 }
 if(path.endsWith('/accept')){
 overlap=Math.max(overlap,++accepting);
 await new Promise(resolve=>setTimeout(resolve,30));
 accepting--;
 const offer_id=path.split('/')[5],order=offers.get(offer_id);
 if(!order){wrong++;return send({},400);}
 if(!order.assigned_rider_id){
 order.assigned_rider_id=a.id;order.assigned_at=new Date().toISOString();a.active_load++;
 emit(order,'rider_assigned');
 }else if(mode==='overload')a.active_load++;
 return send({offer_id,order_id:order.id,rider_id:a.id,status:'ACCEPTED'});
 }
 if(o && o.customer_id===a.id)return send(o);
 wrong++;return send({},400);
 }finally{active--;}
};
for(mode of ['success','provision','cleanup','unresolved','pickup','overload','deadline']){
 orders=new Map();actors=[];feeds=new Map();offers=new Map();queued=[];unrelated=randomUUID();
 delivered=failures=attempts=reconnects=peak=active=rate=wrong=0;stats=null;
 process.exitCode=0;
 process.argv=['node','test',...(mode==='success'?[]:['--orders','1','--riders','1','--restaurants','1','--concurrency','1'])];
 if(mode==='deadline') process.argv.push('--timeout-seconds','1');
 await import('../../scripts/simulate-cloud.js?mock='+mode);
 log(mode,stats?.observed,stats?.errors,stats?.unresolvedCleanup.length);
 assert.equal(wrong,0);assert.equal(attempts,1);
 assert.equal(process.exitCode,mode==='success'?0:1);
 if(mode==='success'){
 assert(passed);assert(overlap>=2);assert(peak<=5);
 assert(Math.abs(stats.schedulingMs.gpsInterval.p50-5000)<800);
 assert.equal(stats.checks.verifiedOrders,10);
 assert.equal(stats.checks.orderReplays,1);
 assert.equal(orders.size,10);assert.equal(delivered,10);assert.equal(stats.checks.terminalStreams,5);
 assert.equal(reconnects,1);assert.equal(stats.network.rateLimited,1);assert.equal(stats.checks.zeroLoadRiders,5);
 assert(stats.checks.acceptanceReplays>0);assert(stats.clientLatencyMs.gpsToSse.samples>0);
 }
 if(mode==='deadline')assert(stats.errors.includes('Simulation deadline exceeded'));
 if(mode==='cleanup'||mode==='overload'||mode==='deadline')assert.equal([...orders.values()][0].status,'CANCELLED');
 if(mode==='unresolved')assert.equal(stats.unresolvedCleanup.length,1);
 if(mode==='pickup')assert.equal(delivered,1);
 if(mode==='overload')assert.equal(stats.checks.loadMismatches,1);
}
process.exitCode=0;log('All offline checks passed');

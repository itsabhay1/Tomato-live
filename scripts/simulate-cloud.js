import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

// Only locally defined errors are printable. Never dump transport errors or response bodies.
class Failure extends Error {}
function check(ok, message) {
  if (!ok) throw new Failure(message);
}
const safe = e => e instanceof Failure ? e.message : 'Unexpected client or response error';
const uuid = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
const now = () => performance.now();
const round = n => Math.round(n * 100) / 100;
function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a,b) => a-b);
  if (!sorted.length) return { samples: 0 };
  const p = n => round(sorted[Math.ceil(sorted.length * n / 100)-1]);
  return { samples: sorted.length, p50: p(50), p95: p(95), p99: p(99) };
}

function config() {
  const limits = { orders:[10,1000], riders:[5,1000], restaurants:[2,500],
    concurrency:[5,50], seed:[42,4294967295], 'timeout-seconds':[120,120] };
  let values;
  try {
    ({values} = parseArgs({options:Object.fromEntries(Object.keys(limits).map(k=>[k,{type:'string'}]))}));
  } catch { throw new Failure('Invalid arguments. Use --orders --riders --restaurants --concurrency --seed --timeout-seconds'); }
  const opts = {};
  for (const [k,[fallback,max]] of Object.entries(limits)) {
    const value = values[k] ?? String(fallback);
    const min = k==='seed' ? 0 : 1;
    check(/^\d+$/.test(value) && Number(value)>=min && Number(value)<=max,
      '--'+k+' must be an integer from '+min+' to '+max);
    opts[k] = Number(value);
  }
  check(opts.orders+opts.riders+opts.restaurants<=2000,'Evaluation actor limit is 2000');
  const { CLOUD_BASE_URL, PAYMENT_WEBHOOK_SECRET } = process.env;
  check(CLOUD_BASE_URL && URL.canParse(CLOUD_BASE_URL),'Set CLOUD_BASE_URL');
  const url = new URL(CLOUD_BASE_URL);
  check(url.protocol==='https:' && !url.username && !url.password && !url.search && !url.hash,
    'Use an HTTPS base URL without credentials, query or fragment');
  check(PAYMENT_WEBHOOK_SECRET?.trim(),'Set PAYMENT_WEBHOOK_SECRET');
  return { opts, api:url.href.replace(/\/+$/,'')+'/', secret:PAYMENT_WEBHOOK_SECRET };
}

async function simulate({opts, api, secret}) {
  const start = now(), deadline = start+opts['timeout-seconds']*1000;
  let seed = opts.seed;
  function random() {
    seed = (Math.imul(1664525,seed)+1013904223)>>>0;
    return seed/2**32;
  }
  const plans=[], fleet=[], orders=new Map(), riders=new Map(), background=[];
  const gps=[], gpsTimes=new Map(), locations=[], terminals=[], offers=[], assignments=[];
  const errors=[], unresolved=[], conflicts={}, events={};
  const count = {created:0,paid:0,ready:0,assigned:0,pickedUp:0,delivered:0};
  const checks = {orderReplays:0,acceptanceReplays:0,duplicateOrders:0,duplicateAssignments:0,
    loadChecks:0,peakObservedLoad:0,capacityViolations:0,loadMismatches:0,illegalTransitions:0,
    verifiedOrders:0,zeroLoadRiders:0,streams:0,terminalStreams:0};
  const counters=()=>({http:{},timeouts:0,rateLimited:0,retries:0,transportErrors:0,reconnects:0});
  const workloadNetwork=counters(), cleanupNetwork=counters();
  let network=workloadNetwork;
  const run = new AbortController(), cleanup = new AbortController();
  let cleaning=false, completeAt, creationStart, creationEnd, end, cleanupEnd, cleanupTimer;
  let gpsRunning=true, pauseUntil=0;
  const stop = message => {
    if (!run.signal.aborted) {
      if (message) errors.push(message);
      run.abort();
    }
  };
  const interrupt=()=>stop('Interrupted');
  process.on('SIGINT',interrupt);
  process.on('SIGTERM',interrupt);
  const timer=setTimeout(()=>stop('Simulation deadline exceeded'),opts['timeout-seconds']*1000);
  const signal=()=>cleaning ? cleanup.signal : run.signal;
  const wait=ms=>sleep(ms,undefined,{signal:signal()});

  // Weighted round robin across FIFO lanes, including stream setup only.
  const endpoints={workload:{},cleanup:{}};
  const delays={pickup:[],delivery:[],gpsInterval:[],gpsLate:[],offerToSend:[]};
  const lanes=[[],[],[],[]], cycle=[0,1,0,2,0,3,2,1,0,2];
  let available=opts.concurrency, cursor=0;
  async function slot(label,fn) {
    signal().throwIfAborted();
    const lane=['PICKED_UP','DELIVERED','Accept offer','Rider load'].includes(label)?0:
      label==='GPS'?1:label==='Poll offers'?3:2;
    const metric=(cleaning?endpoints.cleanup:endpoints.workload)[label]??={queue:[],request:[]};
    const queued=now();
    if (available) available--;
    else await new Promise(resolve=>lanes[lane].push(resolve));
    let started;
    try {
      signal().throwIfAborted();
      while(pauseUntil>now()) await wait(Math.min(60000,pauseUntil-now()));
      started=now();
      metric.queue.push(started-queued);
      return await fn();
    } finally {
      if(started!==undefined) metric.request.push(now()-started);
      let next;
      for(let i=0;i<cycle.length&&!next;i++) next=lanes[cycle[cursor++%cycle.length]].shift();
      if(next) next();
      else available++;
    }
  }
  async function batch(list,fn) {
    let index=0;
    await Promise.all(Array.from({length:Math.min(list.length,opts.concurrency)},async()=>{
      while(index<list.length && !signal().aborted) {
        const i=index++;
        try { await fn(list[i],i); }
        catch(e) {
          if (cleaning) unresolved.push({index:list[i].index,order:list[i].id ?? 'unknown',reason:safe(e)});
          else stop(safe(e));
        }
      }
    }));
    if (!cleaning) run.signal.throwIfAborted();
  }
  function spawn(fn) {
    const task=fn().catch(e=>stop(safe(e)));
    background.push(task);
    return task;
  }
  const bump=(map,key)=>{map[key]=(map[key]??0)+1;};
  function backoff(header) {
    const ms=header && /^\d+$/.test(header) ? Number(header)*1000 : Date.parse(header)-Date.now();
    return Number.isFinite(ms) ? Math.max(ms,250) : 1000;
  }
  async function call(label,path,actor,body,options={}) {
    const bytes=body===undefined ? undefined : Buffer.from(JSON.stringify(body));
    const expected=options.expected??[200];
    for (let attempt=0;;attempt++) {
      const result=await slot(label,async()=>{

        const headers={...options.headers};
        if (actor) headers.Authorization='Bearer '+actor.token;
        if (bytes) headers['Content-Type']='application/json';
        if (options.sign) {
          const t=Math.floor(Date.now()/1000);
          const mac=createHmac('sha256',secret).update(t+'.').update(bytes).digest('hex');
          headers['X-Signature']='t='+t+',v1='+mac;
        }
        const timeout=AbortSignal.timeout(options.timeout??12000);
        const sent=now();
        options.sent?.(sent);
        try {
          const res=await fetch(api+path,{method:bytes?'POST':'GET',headers,body:bytes,
            redirect:'error',signal:AbortSignal.any([signal(),timeout])});
          bump(network.http,res.status);
          if (res.status>=400 && res.status<500 && res.status!==408) options.refused?.();
          if (res.status===429) {
            network.rateLimited++;
            pauseUntil=Math.max(pauseUntil,now()+backoff(res.headers.get('retry-after')));
          }
          const data=await res.json().catch(()=>null);
          if (timeout.aborted) throw new Error();
          return {status:res.status,data,sent};
        } catch {
          signal().throwIfAborted();
          if (timeout.aborted) network.timeouts++;
          else network.transportErrors++;
          return {status:0};
        }
      });
      const {status,data,sent}=result;
      if (expected.includes(status) && data) {
        options.received?.(sent,status);
        return data;
      }
      if (status===409 && options.offer) {
        const code=data?.error?.code;
        if (['OFFER_EXPIRED','OFFER_NOT_PENDING','RIDER_OFFLINE','ROUTE_INCOMPATIBLE'].includes(code)) {
          bump(conflicts,code);
          return null;
        }
      }
      if (data?.error?.code==='INVALID_TRANSITION') checks.illegalTransitions++;
      // Retry reads and explicitly replay-safe mutations only. Provisioning has no replay key.
      const uncertain=!status || status>=500 || (expected.includes(status)&&!data);
      if (attempt<2 && (status===429 || (uncertain && (!bytes || options.replay)))) {
        network.retries++;
        await wait(250*2**attempt);
        continue;
      }
      throw new Failure(label+' failed'+(status?' (HTTP '+status+')':' (network or timeout)'));
    }
  }

  function bind(p,id) {
    if (!uuid(id) || (p.id && p.id!==id) || (orders.has(id)&&orders.get(id)!==p)) {
      checks.duplicateOrders++;
      throw new Failure('Invalid or conflicting order identity');
    }
    p.id=id;
    orders.set(id,p);
  }
  async function create(p,replay=false) {
    let priorAttempt;
    const row=await call('Create order','api/orders',p.customer,p.body,{
      expected:replay?[200]:[200,201],replay:true,headers:{'Idempotency-Key':p.key},
      sent:()=>{priorAttempt=p.attempted;p.attempted=true;},
      refused:()=>{p.attempted=priorAttempt;}
    });
    bind(p,row.id);
    check(row.customer_id===p.customer.id && row.restaurant_id===p.shop.id && row.total===50000,
      'Order ownership or amount mismatch');
    return row;
  }
  async function read(p) {
    const row=await call('Read order','api/orders/'+p.id,p.customer);
    check(row.id===p.id && row.customer_id===p.customer.id && row.restaurant_id===p.shop.id,
      'Order ownership mismatch');
    return row;
  }
  function sameRider(p,id) {
    if (p.observed && id!==p.observed) {
      checks.duplicateAssignments++;
      throw new Failure('Inconsistent assignment observations');
    }
    check(riders.has(id),'Order assigned outside this run');
    p.observed=id;
  }
  async function change(p,actor,status) {
    const body=status==='CANCELLED'?{status,reason:'Cloud simulator cleanup'}:{status};
    const row=await call(status,'api/orders/'+p.id+'/status',actor,body,{
      replay:true,sent:t=>{
        if(!cleaning && status==='PICKED_UP' && !p.pickStart) {p.pickStart=t; delays.pickup.push(t-p.assigned-3000);}
        if(!cleaning && status==='DELIVERED' && !p.deliveryStart) {p.deliveryStart=t; delays.delivery.push(t-p.assigned-11000);}
      }
    });
    check(row.id===p.id && row.status===status,'Unexpected lifecycle response');
    if (!cleaning) {
      check(row.payment_status==='SUCCESS','Missing payment confirmation');
      if (actor===p.rider) sameRider(p,row.assigned_rider_id);
    }
    return row;
  }

  async function ping(r) {
    const job=r.jobs[0], goal=job && (job.picked ? job.target : job.shop.point);
    const dy=goal?.lat-r.lat, dx=(goal?.lng-r.lng)*.88;
    const angle=goal?Math.atan2(dy,dx):r.angle;
    const step=goal?Math.min(.000225,Math.hypot(dx,dy)):.000225;
    r.lat+=step*Math.sin(angle);
    r.lng+=step*Math.cos(angle)/.88;
    const result=await call('GPS','api/riders/'+r.id+'/location',r,{lat:r.lat,lng:r.lng},{
      timeout:4500,sent:t=>{
        if(r.lastPing) delays.gpsInterval.push(t-r.lastPing);
        delays.gpsLate.push(Math.max(0,t-r.nextPing));
        r.lastPing=t;
      },received:t=>{gps.push(now()-t);r.sent=t;}
    });
    check(result.rider_id===r.id && result.online===true,'Invalid GPS acknowledgement');
    gpsTimes.set(r.id+result.updated_at,r.sent);
  }
  async function heartbeat(r,first) {
    r.nextPing=first;
    while(gpsRunning) {
      await wait(Math.max(0,r.nextPing-now()));
      if(!gpsRunning) break;
      await ping(r);
      r.online=true;
      r.nextPing+=5000;
      if(r.nextPing<now()) r.nextPing=now();
    }
  }

  async function track(p) {
    checks.streams++;
    while(!run.signal.aborted) {
      const controller=new AbortController();
      const streamSignal=AbortSignal.any([controller.signal,run.signal]);
      let watchdog;
      const arm=ms=>{
        clearTimeout(watchdog);
        watchdog=setTimeout(()=>{network.timeouts++;controller.abort();},ms);
      };
      try {
        const res=await slot('SSE',async()=>{
          arm(12000);
          return fetch(api+'api/orders/'+p.id+'/track',{redirect:'error',
            signal:streamSignal,
            headers:{Authorization:'Bearer '+p.customer.token,Accept:'text/event-stream'}});
        });
        bump(network.http,res.status);
        if (res.status===429) {
          network.rateLimited++;
          pauseUntil=Math.max(pauseUntil,now()+backoff(res.headers.get('retry-after')));
        } else if (res.status<500) {
          check(res.status===200 && res.headers.get('content-type')?.startsWith('text/event-stream'),
            'Invalid SSE response');
          const reader=res.body.pipeThrough(new TextDecoderStream(),{signal:streamSignal}).getReader();
          let pending='';
          for (;;) {
            arm(35000);
            const {done,value}=await reader.read();
            if (done) break;
            pending+=value;
            const frames=pending.split(/\r?\n\r?\n/);
            pending=frames.pop();
            check(pending.length<65536,'Oversized SSE frame');
            for (const frame of frames) {
              const lines=frame.split(/\r?\n/);
              const type=lines.find(l=>l.startsWith('event:'))?.slice(6).trim();
              const raw=lines.find(l=>l.startsWith('data:'));
              if (!raw) continue;
              const data=JSON.parse(raw.slice(5));
              check(data.order_id===p.id,'Wrong SSE order');
              bump(events,['tracking_snapshot','rider_location','rider_assigned','order_status',
                'rider_offline','rider_online','tracking_complete'].includes(type)?type:'other');
              if(data.assigned_rider_id) sameRider(p,data.assigned_rider_id);
              if(type==='rider_location' && data.rider_location) {
                locations.push({key:data.assigned_rider_id+data.rider_location.updated_at,time:now()});
              }
              // On reconnect the server can send DELIVERED as the initial snapshot.
              if(type==='tracking_complete' || (type==='tracking_snapshot' && data.status==='DELIVERED')) {
                check(data.status==='DELIVERED' && data.payment_status==='SUCCESS' &&
                  data.assigned_rider_id===p.rider?.id && data.eta_seconds===0,'SSE terminal mismatch');
                if(p.deliveryStart) terminals.push(now()-p.deliveryStart);
                checks.terminalStreams++;
                return;
              }
              p.live=true;
            }
          }
        }
      } catch(e) {
        if (e instanceof Failure) throw e;
        if (e instanceof SyntaxError) throw new Failure('Malformed SSE data');
        if (!controller.signal.aborted && !run.signal.aborted) network.transportErrors++;
      } finally {
        clearTimeout(watchdog);
        controller.abort();
      }
      if(run.signal.aborted) return;
      network.reconnects++;
      await wait(1000);
    }
  }

  async function prepare(p,i) {
    const paid=await call('Payment','api/payments/webhook',null,{
      id:'evt_'+p.key,type:'payment.succeeded',data:{order_id:p.id,amount:50000}
    },{sign:true,replay:true});
    check(paid.received===true,'Payment acknowledgement missing');
    count.paid++;
    if(i<5) {
      spawn(()=>track(p));
      while(!p.live) await wait(50);
    }
    await change(p,p.shop,'ACCEPTED');
    await change(p,p.shop,'READY');
    p.ready=now();
    count.ready++;
  }

  // Each rider has one serial lane. No other lane mutates this rider's assignments.
  // A list of pending offers is not a load snapshot. Only confirmed acceptances count.
  async function load(r) {
    const {profile}=await call('Rider load','api/auth/me',r);
    check(profile?.id===r.id && profile.capacity===2 && Number.isInteger(profile.active_load),
      'Invalid rider profile');
    checks.loadChecks++;
    checks.peakObservedLoad=Math.max(checks.peakObservedLoad,profile.active_load);
    if(profile.active_load>2 || profile.active_load<0 || r.jobs.length>2) {
      checks.capacityViolations++;
      throw new Failure('Rider capacity exceeded');
    }
    if(profile.active_load!==r.jobs.length) {
      checks.loadMismatches++;
      throw new Failure('Rider load differs from confirmed active assignments');
    }
  }
  async function accept(r,p,id,observed) {
    check(uuid(id),'Invalid offer identity');
    const path='api/riders/'+r.id+'/offers/'+id+'/accept';
    let submitted=false;
    const send=()=>call('Accept offer',path,r,{}, {offer:true,replay:true,sent:t=>{
      if(!submitted) delays.offerToSend.push(t-observed);
      submitted=true;
    }});
    const duplicate=p.index%10===0;
    // Drain both requests before checking load, including when one response is lost.
    const replies=await Promise.allSettled(duplicate?[send(),send()]:[send()]);
    const rejected=replies.find(x=>x.status==='rejected');
    if(rejected) throw rejected.reason;
    const valid=replies.map(x=>x.value).filter(Boolean);
    if(!valid.length) return;
    for(const row of valid) {
      check(row.offer_id===id && row.order_id===p.id && row.rider_id===r.id &&
        row.status==='ACCEPTED','Invalid acceptance response');
    }
    sameRider(p,r.id);
    if(p.rider) {
      checks.duplicateAssignments++;
      throw new Failure('Multiple accepted offers for one order');
    }
    p.rider=r;
    p.assigned=now();
    assignments.push(p.assigned-p.ready);
    count.assigned++;
    r.jobs.push(p);
    if(duplicate) {
      check(valid.length===2,'Duplicate acceptance did not replay');
      checks.acceptanceReplays++;
    }
    await load(r);
  }

  async function visit(r) {
    for(const p of [...r.jobs]) {
      const age=now()-p.assigned;
      if(!p.picked && age>=3000) {
        await change(p,r,'PICKED_UP');
        p.picked=true;
        count.pickedUp++;
      }
      if(p.picked && now()-p.assigned>=11000) {
        await change(p,r,'DELIVERED');
        p.delivered=true;
        spawn(()=>verify(p));
        r.jobs.splice(r.jobs.indexOf(p),1);
        if(++count.delivered===opts.orders) completeAt=now();
      }
    }
    if(!r.online || r.jobs.length>=2 || count.assigned>=count.ready || now()<r.pollDue) return;
    const result=await call('Poll offers','api/riders/'+r.id+'/offers',r);
    check(Array.isArray(result.offers),'Invalid offer list');
    const observed=now();
    r.empty=result.offers.length?0:Math.min(4,(r.empty??0)+1);
    r.pollDue=observed+600+350*r.empty+random()*250;
    for(const offer of result.offers) {
      const p=orders.get(offer.order_id);
      if(!p?.ready || p.rider || p.accepting) continue;
      if(!p.seen) {
        offers.push(observed-p.ready);
        p.seen=true;
      }
      if(r.jobs.length>=2 || p.retryAfter>now()) continue;
      p.accepting=true;
      try {
        await accept(r,p,offer.offer_id,observed);
        if(!p.rider) p.retryAfter=now()+3000;
      } finally { p.accepting=false; }
    }
  }

  async function runWorkload() {
    check((await call('Health','health')).status==='ok','Health check failed');
    check((await call('Readiness','ready')).status==='ready','Readiness check failed');
    const near={lat:28.61,lng:77.21};
    const actors=await call('Provision actors','api/eval/actors',null,{
      riders:opts.riders,customers:opts.orders,restaurants:opts.restaurants,rider_capacity:2,near
    },{timeout:30000});
    check(actors.riders?.length===opts.riders && actors.restaurants?.length===opts.restaurants &&
      actors.customers?.length===opts.orders,'Unexpected actor counts');
    const identities=new Set();
    for(const actor of [...actors.riders,...actors.restaurants,...actors.customers]) {
      check(uuid(actor.id) && !identities.has(actor.id) && actor.token,'Invalid actor identity');
      identities.add(actor.id);
    }
    await batch(actors.restaurants,async shop=>{
      const {profile}=await call('Restaurant profile','api/auth/me',shop);
      check(profile.id===shop.id && Number.isFinite(profile.latitude) && Number.isFinite(profile.longitude),
        'Missing restaurant coordinates');
      shop.point={lat:profile.latitude,lng:profile.longitude};
    });
    for(const r of actors.riders) {
      check(r.capacity===2,'Unexpected rider capacity');
      Object.assign(r,{jobs:[],angle:random()*2*Math.PI,
        lat:near.lat+(random()-.5)*.01,lng:near.lng+(random()-.5)*.01});
      riders.set(r.id,r);
      fleet.push(r);
    }
    for(const [index,customer] of actors.customers.entries()) {
      const shop=actors.restaurants[index%opts.restaurants];
      const target={lat:near.lat+(random()-.5)*.014,lng:near.lng+(random()-.5)*.014};
      plans.push({index,customer,shop,key:randomUUID(),target,body:{
        restaurant_id:shop.id,delivery_lat:target.lat,delivery_lng:target.lng,
        items:[{name:'Pizza',quantity:2,unit_price:25000}]
      }});
    }
    const firstPing=now();
    fleet.forEach((r,i)=>spawn(()=>heartbeat(r,firstPing+i*5000/fleet.length)));
    creationStart=now();
    spawn(()=>batch(plans,async (p,i)=>{
      const row=await create(p);
      count.created++;
      creationEnd=now();
      check(row.status==='PLACED' && row.payment_status==='PENDING','Invalid initial state');
      if(p.index%10===0) {
        await create(p,true);
        checks.orderReplays++;
      }
      await prepare(p,i);
    }));
    // One serialized lane per rider. A slow poll never blocks other riders.
    await Promise.all(fleet.map(r=>spawn(async()=>{
      while(!completeAt) {
        await visit(r);
        if(completeAt) break;
        const due=r.jobs.map(p=>p.assigned+(p.picked?11000:3000));
        if(r.online && r.jobs.length<2 && count.ready>count.assigned) due.push(r.pollDue??0);
        await wait(Math.max(10,Math.min(300,...due.map(t=>t-now()))));
      }
    })));
    run.signal.throwIfAborted();
    gpsRunning=false;
    while(checks.verifiedOrders<opts.orders) await wait(50);
    await batch(fleet,async r=>{await load(r);checks.zeroLoadRiders++;});
    while(checks.terminalStreams<checks.streams) await wait(50);
    check(checks.streams===Math.min(opts.orders,5) && checks.acceptanceReplays>0,'Incomplete coverage');
  }

  async function verify(p) {
      const row=await read(p);
      sameRider(p,row.assigned_rider_id);
      check(row.status==='DELIVERED' && row.payment_status==='SUCCESS','Persisted order not paid and delivered');
      const times=['created_at','accepted_at','ready_at','assigned_at','picked_up_at','delivered_at']
        .map(field=>Date.parse(row[field]));
      if(!times.every((t,i)=>Number.isFinite(t) && (!i || t>=times[i-1]))) {
        checks.illegalTransitions++;
        throw new Failure('Missing or out-of-order persisted lifecycle timestamps');
      }
      checks.verifiedOrders++;
  }

  // Cleanup uses a separate deadline. Never cancel from a cached status or accept
  // an unrelated offer. Reuse the exact creation key when its response was lost.
  async function reconcile(p) {
    if(!p.id) await create(p);
    for(let attempt=0;attempt<3;attempt++) {
      const row=await read(p);
      if(['CANCELLED','DELIVERED'].includes(row.status)) {
        p.resolved=true;
        return;
      }
      try {
        if(row.status==='PICKED_UP') {
          const rider=riders.get(row.assigned_rider_id);
          check(rider,'Pickup belongs to a rider outside this run');
          await change(p,rider,'DELIVERED');
        } else {
          check(['PLACED','ACCEPTED','READY'].includes(row.status),'Unknown cleanup state');
          await change(p,p.shop,'CANCELLED');
        }
      } catch(e) {
        if(attempt===2) throw e;
      }
    }
    const final=await read(p);
    check(['CANCELLED','DELIVERED'].includes(final.status),'Cleanup not confirmed');
    p.resolved=true;
  }
  try {
    await runWorkload();
    run.signal.throwIfAborted();
    check(now()<=deadline,'Simulation deadline exceeded');
  } catch(e) {
    stop(safe(e));
  } finally {
    clearTimeout(timer);
    stop();
    await Promise.allSettled(background);
    end=now();
    if(errors.length || count.delivered!==opts.orders) {
      cleaning=true;
      network=cleanupNetwork;
      cleanupTimer=setTimeout(()=>cleanup.abort(),60000);
      const pending=plans.filter(p=>p.attempted&&!p.delivered);
      try {
        await batch(pending,reconcile);
        for(const p of pending) {
          if(!p.resolved && !unresolved.some(x=>x.index===p.index)) {
            unresolved.push({order:p.id??'unknown',reason:'Cleanup deadline or ambiguous creation',index:p.index});
          }
        }
      } finally { clearTimeout(cleanupTimer); }
    }
    cleanupEnd=now();
    process.off('SIGINT',interrupt);
    process.off('SIGTERM',interrupt);
  }
  const unfinished=opts.orders-count.delivered;
  const latencies=locations.map(x=>x.time-gpsTimes.get(x.key)).filter(n=>n>=0);
  for(const phase of Object.values(endpoints)) for(const metric of Object.values(phase)) {
    metric.count=metric.request.length;
    metric.queue=stats(metric.queue);
    metric.request=stats(metric.request);
  }
  console.log(JSON.stringify({
    endpointsMs:endpoints,cleanupMs:round(cleanupEnd-end),
    schedulingMs:Object.fromEntries(Object.entries(delays).map(([k,v])=>[k,stats(v)])),
    workload:opts,observed:count,unfinished,completionPercent:round(100*count.delivered/opts.orders),
    totalMs:round(cleanupEnd-start),workloadMs:round(end-start),
    completionMs:completeAt?round(completeAt-start):null,
    createdPerSecond:creationEnd?round(count.created*1000/(creationEnd-creationStart)):null,
    clientLatencyMs:{readyToFirstObservedOffer:stats(offers),readyToAcceptance:stats(assignments),
      gps:stats(gps),gpsToSse:stats(latencies),deliveryRequestToTerminalSse:stats(terminals)},
    sseEvents:events,checks,network:workloadNetwork,cleanupNetwork,expectedConflicts:conflicts,
    unexpectedErrors:errors.length,errors,unresolvedCleanup:unresolved
  },null,2));
  if(errors.length || unfinished || unresolved.length) process.exitCode=1;
}

try { await simulate(config()); }
catch(e) { console.error(safe(e));process.exitCode=1; }

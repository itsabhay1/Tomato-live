import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { dispatchFixture, change, ping, until } from '../tests/support/dispatch-fixture.js';
import { stream } from '../tests/support/stream.js';

function stats(values){
  values.sort((a,b)=>a-b);
  return [0.50,0.95,0.99].map(p=>+values[Math.ceil(values.length*p)-1].toFixed(1));
}
async function batch(items,fn,size=15){
  for(let i=0;i<items.length;i+=size) await Promise.all(items.slice(i,i+size).map((item,j)=>fn(item,i+j)));
}
async function run(name,count,riderCount){
  const f=await dispatchFixture({production:true,config:name==='C'?{TRACKING_MAX_CONNECTIONS_PER_USER:100}:{}});
  const hub=f.app.locals.tracking, feeds=[], times=[], headers=[],initial=[];
  let monitor,slowServer,blocked,peak=0,used=0,queries=0,high=0,peakStreams=0,subscriberCount=0;
  const mem=()=>process.memoryUsage().rss/1048576;
  try{
    const a=await f.actors(riderCount,2);
    const shared=['C','F'].includes(name);
    const orders=await f.seed(a,shared?1:count);
    const resp=await fetch(f.base+'/api/eval/actors',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({riders:0,restaurants:0,customers:orders.length,rider_capacity:2,near:a.origin})});
    const {customers}=await resp.json();
    const point=(i,n)=>({...a.origin,lat:a.origin.lat+i*0.00001+n*0.000001});
    await batch(a.riders,(r,i)=>ping(f.base,r,point(i,0)));
    // Paired assignments and consistent rider loads in a single fixture statement.
    await f.rows(`WITH assigned AS (
      UPDATE orders o SET customer_id=x.customer,assigned_rider_id=x.rider,
        assigned_at=CASE WHEN x.rider IS NOT NULL THEN now() END
      FROM unnest($1::uuid[],$2::uuid[],$3::uuid[]) AS x(id,customer,rider)
      WHERE x.id=o.id RETURNING assigned_rider_id
    ) UPDATE riders SET active_load=(SELECT count(*) FROM assigned WHERE assigned_rider_id=riders.id)`,
      orders.map(o=>o.id),customers.map(c=>c.id),orders.map((_,i)=>i<2*riderCount?a.riders[i%riderCount].id:null));

    const query=f.pool.query.bind(f.pool);
    f.pool.query=(...args)=>{queries++;return query(...args);};
    f.pool.on('acquire',()=>{peak=Math.max(peak,++used);});
    f.pool.on('release',()=>used--);
    const start=performance.now(),cpu=process.cpuUsage(),rss=mem();
    const sample=()=>{high=Math.max(high,mem());peakStreams=Math.max(peakStreams,hub.stats().active);};
    monitor=setInterval(sample,50);
    async function open(i,base=f.base){
      const index=shared?0:i;
      const c=await stream(base,orders[index].id,customers[index]);
      feeds.push(c);
      const snapshot=await c.next('tracking_snapshot');
      if(name==='E') assert.equal(snapshot.rider_location.lat,point(i,0).lat);
      headers.push(c.headersMs);
      initial.push(c.events[0].time-c.start);
      return c;
    }
    async function checkSubscriber(){
      await until(async()=>{
        const [,gps,,ordersCount]=await f.redis.pubsub('NUMSUB',f.keys.channel,f.env.RIDER_REDIS_NAMESPACE+':tracking:orders');
        subscriberCount=Number(gps);
        return subscriberCount===1 && Number(ordersCount)===1;
      });
      sample();
    }
    let sequence=0,expected=0;
    async function wave(members){
      const starts=new Map();
      const n=++sequence;
      await batch(a.riders,async(r,i)=>{
        starts.set(r.id,performance.now());
        await ping(f.base,r,point(i,n));
      });
      await Promise.all(members.map(async c=>{
        const data=await c.next('rider_location');
        const index=a.riders.findIndex(r=>r.id===data.assigned_rider_id);
        assert.equal(data.rider_location.lat,point(index,n).lat);
        times.push(c.events.at(-1).time-starts.get(data.assigned_rider_id));
      }));
      expected+=members.length;
    }
    if(name==='E'){
      for(let n=0;n<10;n++){
        const group=await Promise.all(orders.map((_,i)=>open(i)));
        expected+=group.length;
        await checkSubscriber();
        await wave(group);
        for(const c of group)c.close();
        await until(()=>hub.stats().active===0);
        await batch(a.riders,(r,i)=>ping(f.base,r,point(i,0)));
      }
    }else{
      // Bound simultaneous TCP handshakes while retaining all open streams.
      const list=[];
      for(let i=0;i<count;i+=25){
        list.push(...await Promise.all(Array.from({length:Math.min(25,count-i)},(_,j)=>open(i+j))));
      }
      expected+=count;
      await checkSubscriber();
      assert.equal(hub.stats().active,count);
      if(name==='B'){
        await wave(list.slice(0,200));
        await batch(a.riders,async(r,i)=>{
          for(const status of ['PICKED_UP','DELIVERED']){
            await change(f.base,r,orders[i].id,status);
            await list[i].next(status==='DELIVERED'?'tracking_complete':'order_status');
          }
        });
        expected+=200;
        const offers=await f.rows(`INSERT INTO dispatch_offers (order_id,rider_id,status)
          SELECT oid,rid,'PENDING' FROM unnest($1::uuid[],$2::uuid[]) AS x(oid,rid)
          RETURNING id,rider_id`,orders.slice(200).map(o=>o.id),a.riders.map(r=>r.id));
        await batch(a.riders,async(r,i)=>{
          const offer=offers.find(p=>p.rider_id===r.id);
          const res=await fetch(f.base+'/api/riders/'+r.id+'/offers/'+offer.id+'/accept',{
            method:'POST',headers:{Authorization:'Bearer '+r.token}});
          assert.equal(res.status,200);
          await res.json();
          await list[i+200].next('rider_assigned');
        });
        expected+=100;
        await wave(list.slice(100));
        assert.equal((await f.rows('SELECT id FROM riders WHERE active_load<>2')).length,0);
      }else if(name==='D'){
        const t=performance.now();
        for(let i=0;i<=6;i++){
          await sleep(Math.max(0,t+i*5000-performance.now()));
          await wave(list);
        }
      }else if(name==='F'){
        slowServer=f.app.listen(0,'127.0.0.1');
        await once(slowServer,'listening');
        slowServer.on('request',(_,res)=>{blocked=res;});
        const slow=await open(0,'http://127.0.0.1:'+slowServer.address().port);
        expected++;
        slow.response.pause();
        // Deterministically model a saturated transport after the initial frame.
        blocked.cork();
        blocked.write(':'+ ' '.repeat(blocked.writableHighWaterMark)+'\n\n');
        sample();
        await wave(list);
        await until(()=>hub.stats().backpressure===1);
        assert.equal(hub.stats().active,1);
        await wave(list);
      }else await wave(list);
    }
    await sleep(100);
    sample();
    const sent=hub.stats().events,received=feeds.reduce((n,c)=>n+c.events.length,0);
    assert.equal(sent,expected);
    assert.equal(received,expected);
    const elapsed=performance.now()-start;
    const usage=process.cpuUsage(cpu);
    for(const c of feeds)c.close();
    await until(()=>!hub.stats().active && f.pool.idleCount===f.pool.totalCount);
    await until(async()=>{
      const counts=await f.redis.pubsub('NUMSUB',f.keys.channel,f.env.RIDER_REDIS_NAMESPACE+':tracking:orders');
      return Number(counts[1])===0 && Number(counts[3])===0;
    });
    assert(!hub.stats().timer && !hub.subscriber);
    console.log(JSON.stringify({name,ms:Math.round(elapsed),connections:headers.length,peakStreams,
      headers:stats(headers),snapshot:stats(initial),gps:stats(times),gpsSamples:times.length,
      sent,received,expected,backpressure:hub.stats().backpressure,queries,peak,subscriberCount,
      rssStart:Math.round(rss),rssPeak:Math.round(high),cpuMs:Math.round((usage.user+usage.system)/1000),
      remaining:hub.stats().active}));
  }finally{
    clearInterval(monitor);
    blocked?.destroy();
    for(const c of feeds)c.close();
    slowServer?.close();
    await f.close();
  }
}
for(const args of [['A',100,100],['B',300,100],['C',50,1],['D',100,100],['E',10,10],['F',1,1]]){
  if(!process.argv[2] || args[0]===process.argv[2]) await run(...args);
}

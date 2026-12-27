import { it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { dispatchFixture, ping } from './support/dispatch-fixture.js';
import { dispatchOrder } from '../src/modules/dispatch/service.js';
import { planPair, pressure, rankRoutes } from '../src/modules/dispatch/routes-plan.js';
import { estimate } from '../src/modules/tracking/eta.js';

let f;
afterEach(async()=>{await f?.close(); f=null;});
const point={lat:0,lng:0,online:true,rider_id:'a'};
const first={id:'1',status:'READY',latitude:0,longitude:0,delivery_latitude:0,
  delivery_longitude:.01,assigned_rider_id:'a'};
const second={...first,id:'2',assigned_rider_id:null};
const riders=[{...point,distance_km:.2},{...point,rider_id:'b',distance_km:.1}];

it('prefers aligned batches and otherwise preserves nearest idle rider',()=>{
  expect(rankRoutes(riders,[],second,false)[0].rider_id).toBe('b');
  expect(rankRoutes(riders,[first],second,false)[0].rider_id).toBe('a');
  expect(rankRoutes(riders,[first],{...second,delivery_latitude:1},false).map(x=>x.rider_id)).toEqual(['b']);
});
it('expands the efficient batch preference under surge',()=>{
  const options=[{...riders[0],distance_km:1},riders[1]];
  expect(rankRoutes(options,[first],second,false)[0].rider_id).toBe('b');
  expect(rankRoutes(options,[first],second,true)[0].rider_id).toBe('a');
});
it('rejects excess detour even with nearby restaurant and identical drops',()=>{
  const plan=planPair(first,{...second,longitude:-.017},point);
  expect(plan.detour).toBeGreaterThan(3);
  expect(plan.compatible).toBe(false);
});
it('includes both outstanding handovers in ETA',()=>{
  const env={ETA_AVERAGE_SPEED_KMH:20,ETA_ROAD_DISTANCE_MULTIPLIER:1.3,ETA_PICKUP_BUFFER_SECONDS:120};
  expect(estimate({...first,companion:second},point,env,0).eta_seconds)
    .toBe(estimate(first,point,env,0).eta_seconds+120);
});
it('bounds local paid demand and activates surge only under pressure',async()=>{
  f=await dispatchFixture();
  const a=await f.actors(1);
  const shop={latitude:a.origin.lat,longitude:a.origin.lng};
  await f.seed(a,1);
  expect((await pressure(f.pool,shop,1,5)).surge).toBe(false);
  await f.seed(a,12);
  expect(await pressure(f.pool,shop,1,5)).toMatchObject({surge:true,ratio:10});
  expect((await pressure(f.pool,shop,20,5)).surge).toBe(false);
});
const post=(path,actor)=>request(f.base).post('/api/'+path).auth(actor.token,{type:'bearer'});
const accept=(r,id)=>post('riders/'+r.id+'/offers/'+id+'/accept',r);
it('serializes concurrent conversion of two reservations and prevents a third',async()=>{
  f=await dispatchFixture();
  const a=await f.actors(1),[r]=a.riders;
  await ping(f.base,r,a.origin);
  const results=await Promise.all((await f.seed(a,3)).map(o=>dispatchOrder(f,o.id)));
  const offers=results.filter(x=>x.offer);
  expect(offers).toHaveLength(2);
  await Promise.all(offers.map(x=>accept(r,x.offer.id).expect(200)));
  expect(await f.rows('SELECT active_load FROM riders')).toEqual([{active_load:2}]);
});
it('rechecks compatibility of simultaneous offers after the first commits',async()=>{
  f=await dispatchFixture();
  const a=await f.actors(1),[r]=a.riders;
  await ping(f.base,r,a.origin);
  const [x,y]=await f.seed(a,2);
  await f.rows('UPDATE orders SET delivery_latitude=11 WHERE id=$1',y.id);
  const [one,two]=await Promise.all([x,y].map(o=>dispatchOrder(f,o.id)));
  await accept(r,one.offer.id).expect(200);
  const res=await accept(r,two.offer.id).expect(409);
  expect(res.body.error.code).toBe('ROUTE_INCOMPATIBLE');
  expect(await f.rows('SELECT active_load FROM riders')).toEqual([{active_load:1}]);
});
it('isolates shared Redis limits by actor and action with Retry-After',async()=>{
  f=await dispatchFixture({config:{LOCATION_RATE_LIMIT:1,OFFER_ACCEPT_RATE_LIMIT:1,ORDER_CREATE_RATE_LIMIT:1}});
  const a=await f.actors(2),[r,s]=a.riders;
  await ping(f.base,r,a.origin);
  await ping(f.base,s,a.origin);
  const limited=async req=>{
    const res=await req.expect(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  };
  await limited(post('riders/'+r.id+'/location',r).send(a.origin));
  await accept(r,randomUUID()).expect(404);
  await limited(accept(r,randomUUID()));
  await post('orders',a.customer).send({}).expect(400);
  await limited(post('orders',a.customer).send({}));
});

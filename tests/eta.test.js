import { it, expect } from 'vitest';
import { distanceKm, estimate } from '../src/modules/tracking/eta.js';
import { parseEnv } from '../src/config/env.js';

const env={ETA_AVERAGE_SPEED_KMH:20,ETA_PICKUP_BUFFER_SECONDS:120,ETA_ROAD_DISTANCE_MULTIPLIER:1.3};
const origin={lat:0,lng:0};
const location={...origin,rider_id:'r',online:true};
const order={status:'READY',assigned_rider_id:'r',latitude:0,longitude:1,delivery_latitude:0,delivery_longitude:2};
const eta=(changes={},point=location,config=env)=>estimate({...order,...changes},point,config,0);

it('identical coordinates yield zero distance',()=>expect(distanceKm(origin,origin)).toBe(0));
it('equator degree in km',()=>expect(distanceKm(origin,{lat:0,lng:1})).toBeCloseTo(111.195,2));
it('uses short antimeridian arc',()=>expect(distanceKm({lat:0,lng:179},{lat:0,lng:-179})).toBeCloseTo(222.39,2));
it.each([null,{lat:91,lng:1},{lat:0,lng:-181},{lat:Infinity,lng:1},{lat:0,lng:NaN},{lat:'0',lng:1}])
  ('invalid point %j',p=>expect(distanceKm(p,origin)).toBeNull());
it('no preparation or unassigned prediction',()=>expect(eta({assigned_rider_id:null}).eta_seconds).toBeNull());
it('sums two legs and handover',()=>{
  expect(eta().eta_seconds).toBe(Math.ceil(222.389853*234+120));
  expect(eta().eta_method).toBe('via_pickup');
});
it('pickup skips restaurant and handover',()=>{
  const result=eta({status:'PICKED_UP',longitude:null});
  expect(result.eta_method).toBe('direct');
  expect(result.eta_seconds).toBe(eta().eta_seconds-120);
});
it('honors configurable speed, multiplier and buffer',()=>{
  expect(eta({},location,{ETA_AVERAGE_SPEED_KMH:60,ETA_PICKUP_BUFFER_SECONDS:5,
    ETA_ROAD_DISTANCE_MULTIPLIER:1}).eta_seconds).toBe(Math.ceil(222.389853*60+5));
});
it('returns actual delivery time without live GPS',()=>{
  expect(eta({status:'DELIVERED',delivered_at:new Date(1000)},null))
    .toEqual({eta_seconds:0,estimated_delivery_at:new Date(1000).toISOString(),eta_method:'actual'});
});
it('guards invalid dates and missing coordinates',()=>{
  expect(eta({status:'DELIVERED',delivered_at:'bad'}).estimated_delivery_at).toBeNull();
  expect(eta({delivery_latitude:null}).eta_seconds).toBeNull();
  expect(estimate(order,location,env,Infinity).eta_seconds).toBeNull();
});
it('offline, unrelated and cancelled have no ETA',()=>{
  expect(eta({},{...location,online:false}).eta_seconds).toBeNull();
  expect(eta({},{...location,rider_id:'other'}).eta_seconds).toBeNull();
  expect(eta({status:'CANCELLED'}).eta_seconds).toBeNull();
});
it('bounds tracking and ETA settings',()=>{
  const base={DATABASE_URL:'postgres://localhost/db',REDIS_URL:'redis://localhost',JWT_SECRET:crypto.randomUUID()};
  expect(parseEnv(base)).toMatchObject({...env,TRACKING_MAX_CONNECTIONS:1000,TRACKING_MAX_CONNECTIONS_PER_USER:5});
  for(const invalid of [{ETA_AVERAGE_SPEED_KMH:0},{ETA_ROAD_DISTANCE_MULTIPLIER:Infinity},
    {ETA_PICKUP_BUFFER_SECONDS:-1},{TRACKING_HEARTBEAT_INTERVAL_MS:0},{TRACKING_RECONCILE_INTERVAL_MS:0},
    {TRACKING_MAX_CONNECTIONS:1.5},{TRACKING_MAX_CONNECTIONS_PER_USER:-1}]){
    expect(()=>parseEnv({...base,...invalid})).toThrow();
  }
});

import { distanceKm } from '../tracking/distance.js';

const pickup = o => ({lat:o.latitude,lng:o.longitude});
const drop = o => ({lat:o.delivery_latitude,lng:o.delivery_longitude});

// At most two outstanding pickups, followed by the two drops. Stable ties by ID.
export function planPair(a,b,location) {
  const pair = [a,b].sort((x,y)=>x.id.localeCompare(y.id));
  const pickups = pair.filter(o=>o.status==='READY');
  if ([location,...pair.flatMap(o=>[pickup(o),drop(o)])].some(p=>distanceKm(p,p)===null)) return null;
  let best;
  for (const stops of pickups.length===2?[pickups,[...pickups].reverse()]:[pickups]) {
    for (const drops of [pair,[...pair].reverse()]) {
      let point=location, km=0, detour=0;
      const distances=new Map();
      for (const o of stops) {
        km+=distanceKm(point,pickup(o));
        point=pickup(o);
      }
      for (const o of drops) {
        km+=distanceKm(point,drop(o));
        point=drop(o);
        distances.set(o.id,km);
        const solo=o.status==='READY'?distanceKm(location,pickup(o))+distanceKm(pickup(o),point)
          :distanceKm(location,point);
        detour=Math.max(detour,km-solo);
      }
      const score=km+detour;
      if (!best || score<best.score) best={score,detour,distances,pickups:stops.length};
    }
  }
  best.compatible=best.detour<=3 && distanceKm(drop(a),drop(b))<=3 &&
    (pickups.length<2 || distanceKm(pickup(a),pickup(b))<=2);
  return best;
}

// Both tracking and support use the same private companion projection. Never serialize it.
export const companionSQL = `(SELECT json_build_object('id',x.id,'status',x.status,
  'latitude',p.latitude,'longitude',p.longitude,'delivery_latitude',x.delivery_latitude,
  'delivery_longitude',x.delivery_longitude)
  FROM orders x JOIN restaurants p ON p.id=x.restaurant_id
  WHERE x.assigned_rider_id=o.assigned_rider_id AND x.id<>o.id
    AND x.status NOT IN ('DELIVERED','CANCELLED') ORDER BY x.assigned_at LIMIT 1) AS companion`;

export const routeFields = 'o.id,o.status,o.delivery_latitude,o.delivery_longitude,r.latitude,r.longitude';

export async function pressure(pool,order,supply,radius) {
  const {rows}=await pool.query(`WITH sample AS MATERIALIZED (
    SELECT restaurant_id FROM orders WHERE status='READY' AND payment_status='SUCCESS'
      AND assigned_rider_id IS NULL ORDER BY id LIMIT 500)
    SELECT latitude AS lat, longitude AS lng FROM sample JOIN restaurants ON id=restaurant_id`);
  const demand=rows.filter(p=>distanceKm(pickup(order),p)<=radius).length;
  const ratio=Math.min(10,demand/Math.max(1,supply));
  return {demand,supply,ratio,surge:demand>=3 && ratio>=2};
}

export function rankRoutes(candidates,active,order,surge) {
  const byRider=new Map(active.map(o=>[o.assigned_rider_id,o]));
  return candidates.flatMap(c=>{
    const partner=byRider.get(c.rider_id);
    if (!partner) return [{...c,cost:c.distance_km}];
    const plan=planPair(partner,order,c);
    if (!plan?.compatible) return [];
    // Give a modest pickup-distance credit for sharing an efficient trip.
    const cost=c.distance_km+plan.detour*(surge?0.5:1)-(surge?1.5:0.6);
    return [{...c,cost}];
  }).sort((a,b)=>Number(a.attempted)-Number(b.attempted)||a.cost-b.cost);
}

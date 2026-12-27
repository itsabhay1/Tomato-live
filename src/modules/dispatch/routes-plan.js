import { distanceKm } from '../tracking/distance.js';

const pickup = o => ({lat:o.latitude,lng:o.longitude});
const drop = o => ({lat:o.delivery_latitude,lng:o.delivery_longitude});

// At most two outstanding pickups, followed by the two drops. Stable ties by ID.
export function planPair(a,b,location) {
  const pair = [a,b].sort((x,y)=>x.id.localeCompare(y.id));
  // Points 0,1 are pickups, 2,3 are drops and 4 is the current rider.
  // Each undirected leg is evaluated once across all feasible sequences.
  const points = [...pair.map(pickup), ...pair.map(drop), location];
  const km = Array.from({length:5},()=>Array(5).fill(0));
  for (let i=1;i<5;i++) for (let j=0;j<i;j++) {
    const distance=distanceKm(points[i],points[j]);
    if (distance===null) return null;
    km[i][j]=km[j][i]=distance;
  }
  const pickups=[0,1].filter(i=>pair[i].status==='READY');
  const solo=pair.map((o,i)=>o.status==='READY'?km[4][i]+km[i][i+2]:km[4][i+2]);
  let best;
  for (const stops of pickups.length===2?[pickups,[1,0]]:[pickups]) {
    let point=4, travel=0;
    for (const stop of stops) {
      travel+=km[point][stop];
      point=stop;
    }
    for (const first of [0,1]) {
      const last=1-first;
      const firstKm=travel+km[point][first+2];
      const total=firstKm+km[2][3];
      const detour=Math.max(0,firstKm-solo[first],total-solo[last]);
      const score=total+detour;
      if (!best || score<best.score) {
        const distances=new Map([[pair[first].id,firstKm],[pair[last].id,total]]);
        best={score,detour,distances,pickups:stops.length};
      }
    }
  }
  best.compatible=best.detour<=3 && km[2][3]<=3 && (pickups.length<2 || km[0][1]<=2);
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
    SELECT latitude AS lat,longitude AS lng,count(*)::int AS orders
    FROM sample JOIN restaurants ON id=restaurant_id GROUP BY id`);
  const demand=rows.reduce((sum,p)=>sum+(distanceKm(pickup(order),p)<=radius?p.orders:0),0);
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

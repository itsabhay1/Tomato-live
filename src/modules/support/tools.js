import { companionSQL } from '../dispatch/routes-plan.js';
import { estimate, distanceKm } from '../tracking/eta.js';
import { classify, elapsed } from './delay-classifier.js';
import { HttpError } from '../../errors.js';

export const descriptions = Object.freeze({
  get_order_status: 'Read lifecycle, payment and assignment state for the authorized order.',
  get_rider_location: 'Check live rider presence, heartbeat and approximate target distance.',
  get_order_eta: 'Read the server estimate or its unavailability reason.',
  get_delay_reason: 'Read operational delay classification, thresholds and dispatch evidence.',
});

// The only SQL parameters are the authorized order and authenticated customer.
export function supportTools({pool,locations,env}, id, customer, log) {
  const cache = new Map();
  let order, location, now, as_of;
  const handlers = {
    async get_order_status() {
      const {rows:[row]} = await pool.query(
        `SELECT ${companionSQL},o.id,o.status,o.payment_status,o.assigned_rider_id,o.created_at,o.accepted_at,o.ready_at,
           o.assigned_at,o.picked_up_at,o.delivered_at,o.cancelled_at,o.delivery_latitude,
           o.delivery_longitude,r.latitude,r.longitude,statement_timestamp() AS observed,
           (SELECT updated_at FROM payments WHERE order_id=o.id AND status='SUCCESS') AS paid_at,
           EXISTS(SELECT 1 FROM dispatch_offers WHERE order_id=o.id AND status='PENDING'
             AND expires_at>statement_timestamp()) AS pending,
           EXISTS(SELECT 1 FROM dispatch_offers WHERE order_id=o.id AND
             (status='EXPIRED' OR (status='PENDING' AND expires_at<=statement_timestamp()))) AS expired,
           EXISTS(SELECT 1 FROM outbox_events WHERE aggregate_id=o.id AND event_type='ORDER_READY'
             AND processed_at IS NOT NULL) AS published
         FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
         WHERE o.id=$1 AND o.customer_id=$2`, [id,customer]);
      if (!row) throw new HttpError(404,'NOT_FOUND');
      order = row;
      now = row.observed.getTime();
      as_of = row.observed.toISOString();
      const stage = {PLACED:row.created_at,ACCEPTED:row.accepted_at,READY:row.ready_at,
        PICKED_UP:row.picked_up_at,DELIVERED:row.delivered_at,CANCELLED:row.cancelled_at}[row.status];
      return {status:row.status,payment_status:row.payment_status,rider_assigned:!!row.assigned_rider_id,
        stage_since:stage?.toISOString() ?? null,stage_seconds:elapsed(stage,now),as_of};
    },
    async get_rider_location() {
      const status = await run('get_order_status');
      const empty = {rider_assigned:status.rider_assigned,rider_online:null,last_seen_at:null,distance_km:null};
      if (['DELIVERED','CANCELLED'].includes(order.status)) return {...empty,location_state:'TERMINAL'};
      if (!status.rider_assigned) return {...empty,location_state:'UNASSIGNED'};
      try { location = await locations.getRiderLocation(order.assigned_rider_id); }
      catch { return {...empty,location_state:'UNAVAILABLE'}; }
      if (!location) return {...empty,location_state:'MISSING'};
      const target = order.status === 'READY' ? {lat:order.latitude,lng:order.longitude}
        : {lat:order.delivery_latitude,lng:order.delivery_longitude};
      const km = location.online ? distanceKm(location,target) : null;
      return {rider_assigned:true,rider_online:location.online,
        location_state:location.online?'ONLINE':'STALE',last_seen_at:new Date(location.last_seen_ms).toISOString(),
        distance_km:km === null ? null : Math.round(km*10)/10};
    },
    async get_order_eta() {
      const presence = await run('get_rider_location');
      const eta = estimate(order, location, env, now);
      return {...eta,valid:eta.eta_seconds !== null,
        unavailable_reason:eta.eta_seconds !== null ? null :
          presence.rider_online ? 'INSUFFICIENT_DATA' : presence.location_state};
    },
    async get_delay_reason() {
      const presence = await run('get_rider_location');
      if (order.status==='READY' && !order.assigned_rider_id && order.published &&
          !order.pending && !order.expired && elapsed(order.ready_at,now)>=env.SUPPORT_DISPATCH_THRESHOLD_SECONDS) {
        try {
          const candidates = await locations.findNearbyRiders(
            {lat:order.latitude,lng:order.longitude,limit:1}, {orderId:id});
          order.empty_search = candidates.length===0;
        } catch { order.empty_search = null; }
      }
      return {...classify(order,presence,env,now),as_of,location_state:presence.location_state,
        pending_offer:order.pending,expired_offer:order.expired,dispatch_processed:order.published,
        empty_search:order.empty_search ?? null};
    },
  };

  function run(name) {
    if (!Object.hasOwn(handlers,name)) throw new Error('Unknown support tool');
    if (!cache.has(name)) {
      const start = performance.now();
      cache.set(name,Promise.resolve().then(handlers[name]).then(result=>{
        log({tool:name,toolMs:performance.now()-start},'Support tool executed');
        return Object.freeze(result);
      }));
    }
    return cache.get(name);
  }
  async function snapshot() {
    const status = await run('get_order_status');
    const presence = await run('get_rider_location');
    const eta = await run('get_order_eta');
    const delay = await run('get_delay_reason');
    return {facts:{...status,...presence,eta_seconds:eta.eta_seconds,eta_method:eta.eta_method,
      estimated_delivery_at:eta.estimated_delivery_at,eta_unavailable_reason:eta.unavailable_reason,...delay},
      tools_used:[...cache.keys()]};
  }
  return {run,snapshot};
}

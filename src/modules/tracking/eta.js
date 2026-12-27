import { distanceKm } from './distance.js';
export { distanceKm } from './distance.js';
import { planPair } from '../dispatch/routes-plan.js';

const unknown = Object.freeze({ eta_seconds: null, estimated_delivery_at: null, eta_method: null });

export function estimate(order, location, env, now) {
  if (order.status === 'DELIVERED') {
    const actual = order.delivered_at && new Date(order.delivered_at);
    return { eta_seconds: 0, estimated_delivery_at: Number.isFinite(actual?.getTime())
      ? actual.toISOString() : null, eta_method: 'actual' };
  }
  const pickup = order.status === 'READY';
  if ((!pickup && order.status !== 'PICKED_UP') || !order.assigned_rider_id || !location?.online ||
      location.rider_id !== order.assigned_rider_id || !Number.isFinite(now)) return unknown;
  const customer = { lat: order.delivery_latitude, lng: order.delivery_longitude };
  const restaurant = { lat: order.latitude, lng: order.longitude };
  const legs = pickup ? [distanceKm(location, restaurant), distanceKm(restaurant, customer)]
    : [distanceKm(location, customer)];
  if (legs.includes(null)) return unknown;
  const pair=order.companion && planPair(order,order.companion,location);
  const km=pair?.distances.get(order.id) ?? legs.reduce((a,b) => a+b, 0);
  const seconds = Math.ceil(km * env.ETA_ROAD_DISTANCE_MULTIPLIER *
    3600 / env.ETA_AVERAGE_SPEED_KMH + (pair?.pickups ?? Number(pickup)) * env.ETA_PICKUP_BUFFER_SECONDS);
  const arrival = new Date(now + seconds * 1000);
  if (!Number.isSafeInteger(seconds) || seconds < 0 || !Number.isFinite(arrival.getTime())) return unknown;
  return { eta_seconds: seconds, estimated_delivery_at: arrival.toISOString(),
    eta_method: pickup ? 'via_pickup' : 'direct' };
}

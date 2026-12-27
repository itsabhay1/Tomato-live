const radians = degrees => degrees * Math.PI / 180;
function valid(point) {
  return Number.isFinite(point?.lat) && Math.abs(point.lat) <= 90 &&
    Number.isFinite(point.lng) && Math.abs(point.lng) <= 180;
}

export function distanceKm(a, b) {
  if (!valid(a) || !valid(b)) return null;
  const h = Math.sin(radians(b.lat - a.lat) / 2) ** 2 +
    Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) *
    Math.sin(radians(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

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
  const seconds = Math.ceil(legs.reduce((a,b) => a+b, 0) * env.ETA_ROAD_DISTANCE_MULTIPLIER *
    3600 / env.ETA_AVERAGE_SPEED_KMH + (pickup ? env.ETA_PICKUP_BUFFER_SECONDS : 0));
  const arrival = new Date(now + seconds * 1000);
  if (!Number.isSafeInteger(seconds) || seconds < 0 || !Number.isFinite(arrival.getTime())) return unknown;
  return { eta_seconds: seconds, estimated_delivery_at: arrival.toISOString(),
    eta_method: pickup ? 'via_pickup' : 'direct' };
}

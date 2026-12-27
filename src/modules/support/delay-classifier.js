// A stage timer is an operational heuristic, never a promised delivery deadline.
export function elapsed(value, now) {
  const start = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(start) && Number.isFinite(now) && start <= now
    ? Math.floor((now - start) / 1000) : null;
}

export function classify(order, presence, env, now) {
  const result = (reason, seconds = null, threshold = null) => ({
    delay_reason: reason,
    delayed: threshold == null ? (reason === 'UNKNOWN' ? null : false)
      : seconds == null ? null : seconds >= threshold,
    elapsed_seconds: seconds, threshold_seconds: threshold,
  });
  const stage = (date, threshold, normal, late) => {
    const seconds = elapsed(date, now);
    return result(seconds === null ? 'UNKNOWN' : seconds >= threshold ? late : normal, seconds, threshold);
  };
  if (order.status === 'DELIVERED') return result('ORDER_DELIVERED');
  if (order.status === 'CANCELLED') return result('ORDER_CANCELLED');
  if (order.status === 'PLACED') {
    if (order.payment_status === 'PENDING') return result('PAYMENT_PENDING');
    if (order.payment_status !== 'SUCCESS') return result('UNKNOWN');
    return stage(order.paid_at, env.SUPPORT_RESTAURANT_ACCEPTANCE_THRESHOLD_SECONDS,
      'AWAITING_RESTAURANT', 'RESTAURANT_ACCEPTANCE_DELAY');
  }
  if (order.payment_status !== 'SUCCESS') return result('UNKNOWN');
  if (order.status === 'ACCEPTED') return stage(order.accepted_at, env.SUPPORT_PREPARATION_THRESHOLD_SECONDS,
    'PREPARING_FOOD', 'PREPARATION_DELAY');
  const ready = order.status === 'READY';
  if (!ready && order.status !== 'PICKED_UP') return result('UNKNOWN');
  if (!order.assigned_rider_id) {
    if (!ready) return result('UNKNOWN');
    const reason = order.pending ? 'AWAITING_RIDER_ACCEPTANCE' :
      order.expired ? 'RIDER_OFFER_EXPIRED' :
      order.empty_search === true ? 'NO_RIDER_AVAILABLE' : 'AWAITING_DISPATCH';
    return result(reason, elapsed(order.ready_at,now), env.SUPPORT_DISPATCH_THRESHOLD_SECONDS);
  }
  const date = ready ? order.assigned_at : order.picked_up_at;
  const threshold = ready ? env.SUPPORT_PICKUP_THRESHOLD_SECONDS : env.SUPPORT_DELIVERY_THRESHOLD_SECONDS;
  if (presence.rider_online === false) return result('RIDER_OFFLINE', elapsed(date,now), threshold);
  if (presence.rider_online !== true) return result('UNKNOWN', elapsed(date,now), threshold);
  return stage(date, threshold, ready ? 'RIDER_EN_ROUTE_TO_PICKUP' : 'OUT_FOR_DELIVERY',
    ready ? 'PICKUP_DELAY' : 'DELIVERY_DELAY');
}

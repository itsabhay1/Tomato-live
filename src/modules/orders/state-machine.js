import { HttpError } from '../../errors.js';

export const states = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];
const next = { PLACED: 'ACCEPTED', ACCEPTED: 'READY', READY: 'PICKED_UP', PICKED_UP: 'DELIVERED' };
const actions = {
  CUSTOMER: ['PLACED', 'CANCELLED'],
  RESTAURANT: ['ACCEPTED', 'READY', 'CANCELLED'],
  RIDER: ['PICKED_UP', 'DELIVERED'],
  ADMIN: ['CANCELLED'],
};

export function shouldTransition(order, role, target) {
  if (!actions[role]?.includes(target)) throw new HttpError(403, 'FORBIDDEN');
  if (target === order.status) return false;
  const cancellable = order.status === 'PLACED' ||
    (role !== 'CUSTOMER' && ['ACCEPTED', 'READY'].includes(order.status));
  if (target === 'CANCELLED' ? !cancellable : next[order.status] !== target) {
    throw new HttpError(409, 'INVALID_TRANSITION');
  }
  if (target === 'ACCEPTED' && order.payment_status !== 'SUCCESS') {
    throw new HttpError(409, 'PAYMENT_REQUIRED');
  }
  if (['PICKED_UP', 'DELIVERED'].includes(target) && !order.assigned_rider_id) {
    throw new HttpError(409, 'RIDER_REQUIRED');
  }
  return true;
}

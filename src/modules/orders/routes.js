import { actorLimit } from '../../infra/actor-limit.js';
import { Router } from 'express';
import { authenticate, requireRole, assertOrderAccess } from '../auth/access.js';
import { validate } from '../auth/credentials.js';
import { createSchema, keySchema, statusSchema } from './validation.js';
import { createOrder, changeStatus } from './service.js';

function serialize(row) {
  return {
    id: row.id, customer_id: row.customer_id, restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id, status: row.status,
    payment_status: row.payment_status, total: row.total_minor, items: row.items,
    delivery_lat: row.delivery_latitude, delivery_lng: row.delivery_longitude,
    created_at: row.created_at, updated_at: row.updated_at, accepted_at: row.accepted_at,
    ready_at: row.ready_at, assigned_at: row.assigned_at, picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at, cancelled_at: row.cancelled_at,
    cancellation_reason: row.cancellation_reason,
  };
}

export function ordersRouter(pool, env, tracking, redis) {
  const router = Router();
  router.use(authenticate(pool, env), (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.post('/', requireRole('CUSTOMER'), actorLimit(redis,env,'ORDER_CREATE_RATE_LIMIT'), async (req, res) => {
    const key = validate(keySchema, req.get('Idempotency-Key'));
    const input = validate(createSchema, req.body);
    const { order, created } = await createOrder(pool, req.auth, key, input);
    res.status(created ? 201 : 200).json(serialize(order));
  });
  router.get('/:id', async (req, res) => {
    const order = await assertOrderAccess(pool, req.auth, req.params.id, { allowAdmin: true });
    res.json(serialize(order));
  });
  router.post('/:id/status', async (req, res) => {
    const input = validate(statusSchema, req.body);
    const order = await changeStatus(pool, req.auth, req.params.id, input);
    tracking.changed(order.id);
    res.json(serialize(order));
  });
  return router;
}

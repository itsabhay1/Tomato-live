import { z } from 'zod';
import { createSchema, itemSchema, keySchema, statusSchema } from './validation.js';
import { states } from './state-machine.js';

const schema = value => z.toJSONSchema(value, { target: 'openapi-3.0' });
const uuid = { type: 'string', format: 'uuid' };
const date = { type: 'string', format: 'date-time' };
const optionalDate = { ...date, nullable: true };
const coordinate = limit => ({ type: 'number', minimum: -limit, maximum: limit });
const fields = {
  id: uuid, customer_id: uuid, restaurant_id: uuid, assigned_rider_id: { ...uuid, nullable: true },
  status: { type: 'string', enum: states },
  payment_status: { type: 'string', enum: ['PENDING', 'SUCCESS', 'FAILED', 'REFUNDED'] },
  total: { type: 'integer', minimum: 0, maximum: 2147483647, description: 'Minor currency units' },
  items: { type: 'array', nullable: true, items: schema(itemSchema) },
  delivery_lat: coordinate(90), delivery_lng: coordinate(180),
  created_at: date, updated_at: date, assigned_at: optionalDate, accepted_at: optionalDate,
  ready_at: optionalDate, picked_up_at: optionalDate, delivered_at: optionalDate,
  cancelled_at: optionalDate, cancellation_reason: { type: 'string', nullable: true },
};
export const orderSchemas = {
  Order: { type: 'object', properties: fields, required: Object.keys(fields), additionalProperties: false },
  CreateOrder: schema(createSchema),
  ChangeStatus: schema(statusSchema),
};
const json = name => ({ 'application/json': { schema: { $ref: '#/components/schemas/' + name } } });
const response = (description, type = 'Error') => ({ description, content: json(type) });
const security = [{ bearerAuth: [] }];
const id = { in: 'path', name: 'id', required: true, schema: uuid };
const errors = {
  400: response('Invalid body, JSON, key or monetary overflow'),
  401: response('Missing or invalid authentication'),
  403: response('Action forbidden for this role'),
  404: response('Missing, invalid or unowned order'),
  500: response('Internal error'),
};
const example = {
  restaurant_id: '470c7338-edb6-4b92-9363-ee968a970029',
  items: [{ name: 'Margherita Pizza', quantity: 2, unit_price: 25000 }],
  delivery_lat: 28.615, delivery_lng: 77.21,
};
export const orderPaths = {
  '/api/orders': { post: {
    security, summary: 'Create a customer order',
    description: 'CUSTOMER only. The server sums quantity × unit_price in integer minor units up to 2147483647. ' +
      'Reusing a customer key with equivalent input returns the same ID and current state. Item order matters.',
    parameters: [{ in: 'header', name: 'Idempotency-Key', required: true, schema: schema(keySchema),
      description: '1–128 visible ASCII characters excluding commas' }],
    requestBody: { required: true, content: {
      'application/json': { ...json('CreateOrder')['application/json'], example },
    } },
    responses: { ...errors, 201: response('Placed, payment pending', 'Order'),
      200: response('Idempotent replay', 'Order'), 404: response('Restaurant not found'),
      409: response('IDEMPOTENCY_CONFLICT for different input') },
  } },
  '/api/orders/{id}': { get: {
    security, summary: 'Read an order as its customer, restaurant, assigned rider or administrator',
    parameters: [id], responses: { 200: response('Current order', 'Order'), 401: errors[401],
      404: errors[404], 500: errors[500] },
  } },
  '/api/orders/{id}/status': { post: {
    security, parameters: [id], summary: 'Transition an owned order',
    description: 'Restaurant: PLACED → ACCEPTED (payment SUCCESS required) → READY. Assigned rider: ' +
      'READY → PICKED_UP → DELIVERED. Customer may cancel PLACED. Restaurant and ADMIN may cancel ' +
      'PLACED, ACCEPTED or READY. Cancellation requires a reason. Authorized repeats are no-ops.',
    requestBody: { required: true, content: { 'application/json': {
      ...json('ChangeStatus')['application/json'], examples: {
        accept: { value: { status: 'ACCEPTED' } },
        cancel: { value: { status: 'CANCELLED', reason: 'Customer requested cancellation' } },
      },
    } } },
    responses: { ...errors, 200: response('Updated or unchanged order', 'Order'),
      409: response('PAYMENT_REQUIRED, INVALID_TRANSITION, RIDER_REQUIRED or RIDER_LOAD_INCONSISTENT') },
  } },
};

import { authPaths, components } from './modules/auth/openapi.js';
import { orderPaths, orderSchemas } from './modules/orders/openapi.js';
import { paymentPaths } from './modules/payments/openapi.js';
import { riderPaths } from './modules/riders/openapi.js';
import { acceptancePath } from './modules/dispatch/offers.js';
import { trackingPath, trackingSchema } from './modules/tracking/openapi.js';
import { supportPath } from './modules/support/openapi.js';

function response(status) {
  return {
    description: status,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          required: ['status'],
          properties: { status: { type: 'string', enum: [status] } },
        },
      },
    },
  };
}

export const spec = {
  openapi: '3.0.3',
  components: { ...components, schemas: { ...components.schemas, ...orderSchemas, TrackingSnapshot: trackingSchema } },
  info: { title: 'Tomato Live', version: '0.1.0' },
  paths: {
    ...authPaths,
    ...orderPaths,
    ...paymentPaths,
    ...riderPaths,
    '/api/orders/{id}/track': trackingPath,
    '/api/support/ask': supportPath,
    '/api/riders/{id}/offers/{offerId}/accept': acceptancePath,
    '/health': { get: { summary: 'Process liveness', responses: { 200: response('ok') } } },
    '/ready': { get: {
      summary: 'PostgreSQL and Redis readiness',
      responses: { 200: response('ready'), 503: response('unavailable') },
    } },
  },
};

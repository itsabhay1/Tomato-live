import { z } from 'zod';
import { signaturePattern } from './signature.js';
import { paymentSchema } from './validation.js';

const error = description => ({
  description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
});

export const paymentPaths = {
  '/api/payments/webhook': { post: {
    summary: 'Record a signed payment success',
    description: 'No JWT. Sign the ASCII Unix timestamp in seconds, a period and the exact raw UTF-8 JSON bytes ' +
      'with HMAC-SHA256. Use the current time (default tolerance ±300 seconds). Maximum 16 KiB, uncompressed. ' +
      'Only payment.succeeded is supported. amount must be a decimal integer in minor units equal to the order total. ' +
      'Identical raw event retries and matching new events for a paid order return 200. Changed bytes for the same ID conflict. ' +
      'Success enables restaurant acceptance of PLACED orders only. Cancelled orders remain cancelled.',
    security: [],
    parameters: [{ name: 'X-Signature', in: 'header', required: true,
      description: 't=<unix seconds>,v1=<64 hexadecimal HMAC digits>',
      schema: { type: 'string', pattern: signaturePattern.source } }],
    requestBody: { required: true, content: { 'application/json': {
      schema: z.toJSONSchema(paymentSchema, { target: 'openapi-3.0' }),
      example: { id: 'evt_payment_001', type: 'payment.succeeded',
        data: { order_id: 'b35c447a-1a3b-4eb2-9903-a51f38e98c30', amount: 50000 } },
    } } },
    responses: {
      200: { description: 'Committed payment or acknowledged duplicate',
        content: { 'application/json': { schema: { type: 'object', required: ['received'],
          additionalProperties: false, properties: { received: { type: 'boolean', enum: [true] } } } } } },
      400: error('INVALID_JSON, INVALID_REQUEST or UNSUPPORTED_EVENT_TYPE'),
      401: error('INVALID_WEBHOOK_SIGNATURE or INVALID_WEBHOOK_TIMESTAMP'),
      404: error('ORDER_NOT_FOUND'),
      409: error('PAYMENT_AMOUNT_MISMATCH, WEBHOOK_EVENT_CONFLICT or PAYMENT_STATE_CONFLICT'),
      413: error('Payload exceeds 16 KiB'),
      415: error('Expected uncompressed application/json'),
      500: error('INTERNAL_ERROR'),
      503: error('WEBHOOK_NOT_CONFIGURED'),
    },
  } },
};

import { z } from 'zod';
import { batchSchema } from './actors.js';

const json = schema => ({ 'application/json': { schema } });
const error = description => ({
  description, content: json({ $ref: '#/components/schemas/Error' }),
});

export function evaluationPath(env) {
  const actor = z.strictObject({
    id: z.uuid().describe('Role profile UUID, distinct from the JWT subject'),
    token: z.string().describe('Signed JWT for Authorization: Bearer <token>'),
  });
  const response = z.strictObject({
    riders: z.array(actor.extend({ capacity: z.int().positive().max(env.EVAL_MAX_RIDER_CAPACITY) })),
    restaurants: z.array(actor),
    customers: z.array(actor),
  });
  const options = { target: 'openapi-3.0' };
  return { post: {
    summary: 'Provision competition evaluation actors',
    description: 'Public only with ENABLE_EVAL_ENDPOINTS=true. Maximum combined actors: ' +
      env.EVAL_MAX_TOTAL + '. Zero counts are allowed. Each successful request creates new profiles.',
    security: [],
    requestBody: { required: true, content: { 'application/json': {
      schema: z.toJSONSchema(batchSchema(env), options),
      example: { riders: 100, restaurants: 10, customers: 300,
        near: { lat: 28.6139, lng: 77.2090 }, rider_capacity: 2 },
    } } },
    responses: {
      200: { description: 'Committed actors', content: json(z.toJSONSchema(response, options)) },
      400: error('Malformed JSON, invalid fields or batch limits exceeded'),
      404: error('Evaluation mode disabled'),
      503: error('Evaluation queue full'),
    },
  } };
}

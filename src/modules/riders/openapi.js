import { z } from 'zod';
import { coordinates } from './validation.js';

const example = { lat: 28.6139, lng: 77.209 };
const schema = z.toJSONSchema(coordinates, { target: 'openapi-3.0' });
const error = description => ({ description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });

export const riderPaths = {
  '/api/riders/{id}/location': { post: {
    summary: 'Update your rider location and heartbeat',
    description: 'RIDER only. Use your profile UUID. Send a ping every five seconds. A valid ping opts in ' +
      'to availability. Offline at 60 seconds by default. Superseded requests return the newer fresh location.',
    security: [{ bearerAuth: [] }],
    parameters: [{ in: 'path', name: 'id', required: true, description: 'Rider profile UUID',
      schema: { type: 'string', format: 'uuid' } }],
    requestBody: { required: true, content: { 'application/json': { schema, example } } },
    responses: {
      200: { description: 'Current online location', content: { 'application/json': {
        schema: { type: 'object', additionalProperties: false,
          required: ['rider_id', 'lat', 'lng', 'online', 'updated_at'],
          properties: { ...schema.properties, rider_id: { type: 'string', format: 'uuid' },
            online: { type: 'boolean', enum: [true] }, updated_at: { type: 'string', format: 'date-time' } } },
        example: { rider_id: '2b70da36-cd6e-4646-a9c2-1fd73b912255', ...example,
          online: true, updated_at: '2026-12-26T09:00:00.000Z' },
      } } },
      400: error('Invalid coordinates, JSON or profile UUID'),
      401: error('Missing or invalid JWT'),
      403: error('Wrong role or another rider'),
      409: error('STALE_LOCATION'),
      413: error('Body exceeds 1 KiB'),
      503: error('LOCATION_SERVICE_UNAVAILABLE'),
    },
  } },
};

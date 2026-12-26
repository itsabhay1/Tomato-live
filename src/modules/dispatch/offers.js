import { authenticate, requireRole } from '../auth/access.js';
import { validate } from '../auth/credentials.js';
import { riderId } from '../riders/validation.js';
import { HttpError } from '../../errors.js';

export function registerOffers(router, pool, env) {
  if (!env.ENABLE_EVAL_ENDPOINTS) return;
  router.get('/:id/offers', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }, authenticate(pool, env), requireRole('RIDER'), async (req, res) => {
    if (validate(riderId, req.params.id) !== req.auth.profileId) throw new HttpError(403, 'FORBIDDEN');
    const { rows } = await pool.query(
      `SELECT p.id AS offer_id,p.order_id FROM dispatch_offers p JOIN orders o ON o.id=p.order_id
       WHERE p.rider_id=$1 AND p.status='PENDING' AND p.expires_at>statement_timestamp()
         AND o.status='READY' AND o.payment_status='SUCCESS' AND o.assigned_rider_id IS NULL
       ORDER BY p.expires_at,p.id`, [req.auth.profileId]);
    res.json({ offers: rows });
  });
}

const uuid = { type: 'string', format: 'uuid' };
export const offersPath = { get: {
  summary: 'List your current pending offers (evaluation only)',
  description: 'Requires ENABLE_EVAL_ENDPOINTS=true and the matching rider profile. Offers default to 30 seconds.',
  security: [{ bearerAuth: [] }],
  parameters: [{ in: 'path', name: 'id', required: true, schema: uuid }],
  responses: {
    200: { description: 'Valid pending offers, earliest expiry first', content: { 'application/json': {
      schema: { type: 'object', required: ['offers'], additionalProperties: false, properties: {
        offers: { type: 'array', items: { type: 'object', additionalProperties: false,
          required: ['offer_id', 'order_id'], properties: { offer_id: uuid, order_id: uuid } } },
      } },
    } } },
    400: { description: 'Invalid rider UUID' }, 401: { description: 'Authentication required' },
    403: { description: 'Wrong role or profile' }, 404: { description: 'Evaluation disabled' },
  },
} };

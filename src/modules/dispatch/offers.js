import { actorLimit } from '../../infra/actor-limit.js';
import { authenticate, requireRole } from '../auth/access.js';
import { validate } from '../auth/credentials.js';
import { riderId } from '../riders/validation.js';
import { HttpError } from '../../errors.js';
import { json } from 'express';
import { z } from 'zod';
import { acceptOffer } from './acceptance.js';

export function registerOffers(router, deps) {
  const { pool, env, redis } = deps;
  router.post('/:id/offers/:offerId/accept', (req,res,next) => {
    res.set('Cache-Control','no-store');
    next();
  }, authenticate(pool,env), requireRole('RIDER'), actorLimit(redis,env,'OFFER_ACCEPT_RATE_LIMIT'), json({limit:'1kb'}), async (req,res) => {
    const id = validate(riderId,req.params.id);
    if (id !== req.auth.profileId) throw new HttpError(403,'FORBIDDEN');
    const offerId = validate(riderId,req.params.offerId);
    if (req.body === undefined && (Number(req.get('content-length')) || req.get('transfer-encoding'))) {
      throw new HttpError(400,'INVALID_REQUEST');
    }
    validate(z.strictObject({}).optional(),req.body);
    const result = await acceptOffer(deps,id,offerId);
    deps.tracking.changed(result.order_id);
    res.json(result);
  });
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
export const acceptancePath = { post: {
  summary: 'Accept your pending offer',
  description: 'No body required. A matching accepted assignment replays even after expiry, cancellation or delivery. The order stays READY on initial acceptance.',
  security: [{bearerAuth:[]}],
  parameters: ['id','offerId'].map(name=>({in:'path',name,required:true,schema:uuid})),
  requestBody: {required:false,content:{'application/json':{schema:{type:'object',additionalProperties:false}}}},
  responses: {
    200: {description:'Assigned or replayed',content:{'application/json':{
      schema:{type:'object',additionalProperties:false,required:['offer_id','order_id','rider_id','status'],
        properties:{offer_id:uuid,order_id:uuid,rider_id:uuid,status:{type:'string',enum:['ACCEPTED']}}},
      example:{offer_id:'185c3100-953f-4f82-aa81-9de824fc82d6',order_id:'317819cc-da21-4bae-b43f-02d614314b84',
        rider_id:'041cc362-a9c5-4da9-a7b8-6bbc6f975d29',status:'ACCEPTED'},
    }}},
    400:{description:'Invalid UUID or nonempty payload'},401:{description:'Unauthorized'},
    403:{description:'Wrong role or rider'},404:{description:'OFFER_NOT_FOUND'},
    409:{description:'Expired, nonpending, invalid order, capacity or presence conflict',
      content:{'application/json':{example:{error:{code:'OFFER_EXPIRED'}}}}},
    503:{description:'LOCATION_SERVICE_UNAVAILABLE'},
  },
} };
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

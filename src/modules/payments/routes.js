import { createHash } from 'node:crypto';
import { Router, raw } from 'express';
import { HttpError } from '../../errors.js';
import { verifySignature } from './signature.js';
import { parsePayment } from './validation.js';
import { processPayment } from './service.js';

export function paymentsRouter(pool, env, tracking) {
  const router = Router();
  router.post('/webhook', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!env.PAYMENT_WEBHOOK_SECRET) throw new HttpError(503, 'WEBHOOK_NOT_CONFIGURED');
    if (!req.is('application/json')) throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE');
    next();
  }, raw({ type: 'application/json', limit: '16kb', inflate: false }), async (req, res) => {
    const bytes = req.body ?? Buffer.alloc(0);
    verifySignature(req.get('X-Signature'), bytes, env);
    const event = parsePayment(bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    await processPayment(pool, event, hash);
    tracking.changed(event.data.order_id);
    res.json({ received: true });
  });
  return router;
}

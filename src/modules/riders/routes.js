import { Router, json } from 'express';
import { HttpError } from '../../errors.js';
import { authenticate, requireRole } from '../auth/access.js';
import { validate } from '../auth/credentials.js';
import { coordinates, riderId } from './validation.js';
import { registerOffers } from '../dispatch/offers.js';

export function ridersRouter(pool, env, locations, logger, tracking) {
  const router = Router();
  registerOffers(router, { pool, env, locations, logger, tracking });
  router.post('/:id/location', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.locals.receipt = locations.receipt();
    next();
  }, authenticate(pool, env), requireRole('RIDER'), json({ limit: '1kb' }), async (req, res) => {
    const id = validate(riderId, req.params.id);
    if (id !== req.auth.profileId) throw new HttpError(403, 'FORBIDDEN');
    const point = validate(coordinates, req.body);
    res.json(await locations.updateLocation(req.auth.profileId, point,
      res.locals.identity.profile.is_available, res.locals.receipt));
  });
  return router;
}

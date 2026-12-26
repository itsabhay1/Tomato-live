import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { HttpError } from '../../errors.js';
import { registration, login, validate, verifyPassword, signToken } from './credentials.js';
import { provisionActor, findActor } from './actors.js';
import { authenticate } from './access.js';

export function authRouter(pool, env) {
  const router = Router();
  const limit = rateLimit({
    limit: env.AUTH_RATE_LIMIT, windowMs: env.AUTH_WINDOW_MS,
    standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (req, res, next) => next(new HttpError(429, 'RATE_LIMITED')),
  });
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.post('/register', limit, async (req, res) => {
    const input = validate(registration, req.body);
    const user = await provisionActor(pool, env, { ...input, role: 'CUSTOMER' });
    res.status(201).json({ user, token: signToken(user, env) });
  });
  router.post('/login', limit, async (req, res) => {
    const { email, password } = validate(login, req.body);
    const actor = await findActor(pool, { email });
    const valid = await verifyPassword(password, actor?.hash, env);
    if (!actor || !valid) throw new HttpError(401, 'INVALID_CREDENTIALS');
    res.json({ user: actor.user, token: signToken(actor.user, env) });
  });
  router.get('/me', authenticate(pool, env), (req, res) => res.json(res.locals.identity));
  return router;
}

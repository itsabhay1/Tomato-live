import { randomUUID } from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import swagger from 'swagger-ui-express';
import { spec as baseSpec } from './openapi.js';
import { evaluationEndpoint } from './modules/eval/actors.js';
import { evaluationPath } from './modules/eval/openapi.js';
import { healthRouter } from './modules/health.js';
import { authRouter } from './modules/auth/routes.js';
import { ordersRouter } from './modules/orders/routes.js';
import { paymentsRouter } from './modules/payments/routes.js';
import { ridersRouter } from './modules/riders/routes.js';
import { offersPath } from './modules/dispatch/offers.js';
import { createLocationService } from './modules/riders/service.js';
import { HttpError } from './errors.js';
import { createTracking } from './modules/tracking/service.js';
import { createSupport } from './modules/support/routes.js';

export function createApp({ pool, redis, env, logger, supportProvider, isClosing = () => false,
  locations = createLocationService({ pool, redis, env, logger }) }) {
  const app = express();
  const tracking = createTracking({pool, redis, env, logger, locations});
  app.locals.tracking = tracking;
  app.use(helmet({ contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } } }));
  app.use((req, res, next) => {
    const id = randomUUID();
    const start = performance.now();
    res.set('X-Request-Id', id);
    res.on('finish', () => logger.info({
      id, method: req.method, route: req.route?.path ?? 'unmatched',
      status: res.statusCode, durationMs: Math.round(performance.now() - start),
    }, 'Request completed'));
    next();
  });
  const path = '/api/eval/actors';
  const enabled = env.ENABLE_EVAL_ENDPOINTS === true;
  const spec = enabled
    ? { ...baseSpec, paths: { ...baseSpec.paths, [path]: evaluationPath(env),
      '/api/riders/{id}/offers': offersPath } }
    : baseSpec;
  app.post(path, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!enabled) return next(new HttpError(404, 'NOT_FOUND'));
    next();
  });
  // The webhook authenticates original bytes before any JSON parsing.
  app.use('/api/payments', paymentsRouter(pool, env, tracking));
  app.use('/api/riders', ridersRouter(pool, env, locations, logger, tracking, redis));
  const support = createSupport({ pool, env, locations, logger, supportProvider });
  app.locals.support = support;
  app.post('/api/support/ask', ...support.route);
  app.use(express.json({ limit: '100kb' }));
  if (enabled) app.post(path, evaluationEndpoint(pool, env));
  app.use(healthRouter({ pool, redis, isClosing }));
  app.use('/api/auth', authRouter(pool, env));
  app.get('/api/orders/:id/track', ...tracking.route);
  app.use('/api/orders', ordersRouter(pool, env, tracking, redis));
  app.get('/docs/openapi.json', (req, res) => res.json(spec));
  app.use('/docs', swagger.serveFiles(spec), swagger.setup(spec));
  app.use((req, res) => res.status(404).json({ error: { code: 'NOT_FOUND' } }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = Number.isInteger(err.status) && err.status >= 400 &&
      (err.status < 500 || (err instanceof HttpError && err.status === 503))
      ? err.status : 500;
    if (status === 500) logger.error({ id: res.get('X-Request-Id') }, 'Unhandled request error');
    const code = err instanceof HttpError ? err.code : status === 500 ? 'INTERNAL_ERROR' :
      err.type === 'entity.parse.failed' ? 'INVALID_JSON' : 'INVALID_REQUEST';
    res.status(status).json({ error: { code } });
  });
  return app;
}

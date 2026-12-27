import { performanceWindow } from './infra/performance.js';
import pino from 'pino';
import { createApp } from './app.js';
import { parseEnv } from './config/env.js';
import { createConnections } from './infra/connections.js';
import { createLocationService } from './modules/riders/service.js';
import { startCleanup } from './modules/riders/cleanup.js';
import { startDispatch } from './modules/dispatch/worker.js';
import { createExpiryScheduler } from './modules/dispatch/expiration.js';

const env = parseEnv(process.env);
const logger = pino({
  level: env.LOG_LEVEL,
  redact: ['authorization', 'headers.authorization', 'req.headers.authorization',
    'headers["x-signature"]', 'req.headers["x-signature"]',
    ...['password', 'password_hash', 'passwordHash', 'token', 'JWT_SECRET', 'PAYMENT_WEBHOOK_SECRET',
      'question', 'GEMINI_API_KEY', 'apiKey'].flatMap(
      field => [field, '*.' + field, 'req.body.' + field, 'res.body.' + field])],
});
const connections = createConnections(env, logger);
connections.metrics = performanceWindow(connections.pool, logger);
let closing = false;
const locations = createLocationService({ ...connections, env, logger });
const stopCleanup = startCleanup(locations, env, logger);
let dispatch;
const expiry = createExpiryScheduler({ ...connections, env, logger });
const app = createApp({ ...connections, env, logger, locations, isClosing: () => closing });
const server = app.listen(env.PORT, error => {
  if (error) {
    logger.error('HTTP listener failed');
    process.exitCode = 1;
    void shutdown();
    return;
  }
  dispatch = startDispatch({ ...connections, env, logger, locations });
  connections.metrics.start(dispatch.queue);
  expiry.start();
  logger.info({ port: env.PORT }, 'Listening');
});

async function shutdown() {
  if (closing) return;
  closing = true;
  connections.metrics.stop();
  logger.info('Shutting down');
  setTimeout(() => process.exit(1), 10000).unref();
  try {
    const http = server.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve();
    app.locals.support.close();
    await Promise.all([http, app.locals.tracking.close(), stopCleanup(), expiry.stop(), dispatch?.close()]);
    await connections.close();
    logger.info('Shutdown complete');
  } catch {
    logger.error('Shutdown failed');
    process.exitCode = 1;
  }
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

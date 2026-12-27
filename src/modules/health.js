import { Router } from 'express';

export function healthRouter({ pool, redis, isClosing }) {
  const router = Router();
  router.get('/health', (req, res) => res.json({ status: 'ok' }));
  router.get('/ready', async (req, res) => {
    if (!isClosing()) {
      const [db, cache] = await Promise.allSettled([
        // Resolve the dispatch column introduced by migration 005 without reading rows.
        pool.query({ text: 'SELECT dispatch_generation FROM outbox_events LIMIT 0', query_timeout: 2000 }),
        redis.ping(),
      ]);
      if (!isClosing() && db.status === 'fulfilled' && cache.value === 'PONG') {
        return res.json({ status: 'ready' });
      }
    }
    res.status(503).json({ status: 'unavailable' });
  });
  return router;
}

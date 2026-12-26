import { claimReady, acknowledge, retryPublish } from './repository.js';
import { enqueue } from '../dispatch/queue.js';

export function createPublisher({ pool, queue, env, logger }) {
  let timer, running;
  let stopped = true;

  async function publish(claim, claimedAt) {
    const fields = { eventId: claim.id, orderId: claim.aggregate_id, attempt: claim.attempt_count };
    logger.info(fields, 'Outbox claim');
    if (claim.eligible) {
      try {
        const job = await enqueue(queue, claim.aggregate_id, claim.dispatch_generation);
        logger.info({ ...fields, jobId: job.id, publishMs: claim.age_ms + performance.now() - claimedAt },
          'Dispatch enqueued');
      } catch {
        logger.warn(fields, 'Outbox publish failed');
        await retryPublish(pool, claim, env);
        return;
      }
    } else {
      logger.info(fields, 'Stale dispatch event skipped');
    }
    // Losing this acknowledgement leaves a recoverable lease, even after Redis accepted the job.
    if (!await acknowledge(pool, claim, env)) logger.warn(fields, 'Outbox lease lost');
  }

  function poll() {
    if (running) return running;
    running = (async () => {
      const claims = await claimReady(pool, env);
      const claimedAt = performance.now();
      const results = await Promise.allSettled(claims.map(claim => publish(claim, claimedAt)));
      for (const [i, result] of results.entries()) {
        if (result.status === 'rejected') logger.error({ eventId: claims[i].id }, 'Outbox update failed');
      }
      return claims.length;
    })().finally(() => { running = null; });
    return running;
  }

  async function tick() {
    try {
      await poll();
    } catch {
      logger.error('Outbox poll failed');
    }
    if (!stopped) timer = setTimeout(tick, env.OUTBOX_POLL_INTERVAL_MS);
  }

  return {
    poll,
    start() {
      if (!stopped) return;
      stopped = false;
      void tick();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running?.catch(() => {});
    },
  };
}

import { Worker, DelayedError } from 'bullmq';
import { createRedis } from '../../infra/connections.js';
import { createPublisher } from '../outbox/publisher.js';
import { createDispatchQueue, bounded } from './queue.js';
import { dispatchOrder } from './service.js';

export function createDispatchWorker(deps) {
  const { env, logger } = deps;
  const connection = createRedis(env.REDIS_URL, logger, { worker: true });
  const worker = new Worker(env.DISPATCH_QUEUE_NAME, async (job, token) => {
    const { orderId } = job.data;
    const fields = { orderId, jobId: job.id };
    const start = performance.now();
    logger.info({ ...fields, queueMs: job.attemptsStarted === 1 ? Date.now() - job.timestamp : undefined },
      'Dispatch started');
    try {
      const result = await dispatchOrder(deps, orderId);
      const durationMs = performance.now() - start;
      logger.info({ ...fields, outcome: result.outcome, durationMs }, 'Dispatch finished');
      if (result.outcome === 'retry') {
        // Do not keep obsolete delayed generations alive after redispatch.
        const stale = await deps.pool.query(
          `SELECT 1 FROM outbox_events WHERE aggregate_id=$1 AND event_type='ORDER_READY'
           AND dispatch_generation IS DISTINCT FROM $2::uuid`, [orderId,job.data.generation ?? null]);
        if (stale.rowCount) return 'superseded';
        await job.moveToDelayed(Date.now() + env.DISPATCH_RETRY_DELAY_MS, token);
        logger.info(fields, 'No eligible rider, dispatch retry scheduled');
        throw new DelayedError();
      }
      return result.outcome;
    } catch (error) {
      if (error instanceof DelayedError) throw error;
      const transient = error.status === 503 || /^(08|40|53|57|ECONN|ETIMEDOUT)/.test(error.code ?? '');
      // Do not persist driver messages, SQL or credentials in the BullMQ failure record.
      throw new Error(transient ? 'DISPATCH_UNAVAILABLE' : 'DISPATCH_FAILED');
    }
  }, { connection, prefix: env.DISPATCH_QUEUE_PREFIX, concurrency: env.DISPATCH_WORKER_CONCURRENCY });
  worker.on('error', () => logger.warn('Dispatch worker connection or processing error'));
  worker.on('failed', (job, error) => logger.error({ jobId: job?.id, orderId: job?.data.orderId,
    attempt: job?.attemptsMade, transient: error.message === 'DISPATCH_UNAVAILABLE' }, 'Dispatch worker failure'));
  return {
    worker, connection,
    async close() {
      try {
        await bounded(worker.close(), 5000);
      } catch {
        logger.warn('Dispatch worker drain timed out');
        await worker.disconnect().catch(() => {});
      } finally {
        connection.disconnect();
      }
    },
  };
}

export function startDispatch(deps) {
  const queue = createDispatchQueue(deps);
  const consumer = createDispatchWorker(deps);
  const publisher = createPublisher({ ...deps, queue });
  publisher.start();
  return {
    queue, consumer, publisher,
    async close() {
      deps.logger.info('Draining dispatch');
      await Promise.all([publisher.stop(), consumer.close()]);
      await bounded(queue.close(), 2000).catch(() => deps.logger.warn('Dispatch producer drain timed out'));
      deps.logger.info('Dispatch stopped');
    },
  };
}

import { Queue } from 'bullmq';

export const jobIdFor = orderId => 'dispatch-' + orderId;

export function createDispatchQueue({ redis, env, logger }) {
  // Use the bounded, non-blocking application command connection.
  const queue = new Queue(env.DISPATCH_QUEUE_NAME, {
    prefix: env.DISPATCH_QUEUE_PREFIX, connection: redis,
    defaultJobOptions: {
      attempts: env.DISPATCH_JOB_ATTEMPTS,
      backoff: { type: 'exponential', delay: env.DISPATCH_JOB_BACKOFF_MS },
      removeOnComplete: true, removeOnFail: true,
    },
  });
  queue.on('error', () => logger.warn('Dispatch producer unavailable'));
  return queue;
}

export async function bounded(work, ms) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Dispatch operation timed out')), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export function enqueue(queue, orderId, generation) {
  const jobId = jobIdFor(orderId) + (generation ? '-' + generation : '');
  return bounded(queue.add('dispatch', { orderId, generation: generation ?? null }, { jobId }), 3000);
}

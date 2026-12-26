import pg from 'pg';
import Redis from 'ioredis';

export function createRedis(url, logger, { worker = false } = {}) {
  const client = new Redis(url, {
    connectTimeout: 3000,
    maxRetriesPerRequest: worker ? null : 1,
    enableOfflineQueue: worker,
    ...(worker ? {} : { commandTimeout: 2000 }),
  });
  client.on('error', () => logger.warn('Redis connection error'));
  return client;
}

export function createConnections(env, logger) {
  const pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: 5,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 30000,
  });
  pool.on('error', () => logger.warn('PostgreSQL idle client error'));
  const redis = createRedis(env.REDIS_URL, logger);

  return {
    pool,
    redis,
    async close() {
      redis.disconnect();
      await pool.end();
    },
  };
}

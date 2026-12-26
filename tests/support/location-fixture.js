import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import pino from 'pino';
import { evaluationDatabase } from './evaluation-db.js';
import { parseEnv } from '../../src/config/env.js';
import { createRedis } from '../../src/infra/connections.js';
import { locationKeys } from '../../src/modules/riders/keys.js';
import { createLocationService } from '../../src/modules/riders/service.js';
import { createApp } from '../../src/app.js';

export async function locationFixture({ now = Date.now, logger = pino({ level: 'silent' }),
  production = false } = {}) {
  const db = await evaluationDatabase();
  let redis, env;
  async function close() {
    try {
      if (redis?.status === 'ready') {
        let cursor = '0';
        do {
          const [next, names] = await redis.scan(cursor, 'MATCH', env.RIDER_REDIS_NAMESPACE + ':*', 'COUNT', 200);
          if (names.length) await redis.unlink(...names);
          cursor = next;
        } while (cursor !== '0');
        await redis.quit();
      }
    } finally {
      redis?.disconnect();
      await db.close();
    }
  }
  try {
    const url = new URL(process.env.TEST_REDIS_URL ?? process.env.REDIS_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.port !== '6380') {
      throw new Error('Expected local Redis on port 6380');
    }
    env = parseEnv({
      NODE_ENV: production ? 'production' : 'test', BCRYPT_ROUNDS: production ? 12 : 4,
      ENABLE_EVAL_ENDPOINTS: 'true', DATABASE_URL: process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL,
      REDIS_URL: url.href, RIDER_REDIS_NAMESPACE: 'test_' + randomUUID(),
      JWT_SECRET: randomBytes(32).toString('hex'),
    });
    redis = createRedis(env.REDIS_URL, logger);
    if (redis.status !== 'ready') await once(redis, 'ready');
    const deps = { pool: db.pool, redis, env, logger, now };
    const locations = createLocationService(deps);
    const app = createApp({ ...deps, locations });
    return { ...deps, locations, app, keys: locationKeys(env), close };
  } catch (error) {
    await close();
    throw error;
  }
}

import { randomBytes } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { evaluationDatabase } from './support/evaluation-db.js';

const input = { DATABASE_URL: 'postgresql://localhost/test', REDIS_URL: 'redis://localhost',
  JWT_SECRET: randomBytes(32).toString('hex'), NODE_ENV: 'test', BCRYPT_ROUNDS: 4 };
let deps, api;
beforeEach(() => {
  deps = {
    env: parseEnv(input),
    pool: { query: vi.fn().mockResolvedValue({}) },
    redis: { ping: vi.fn().mockResolvedValue('PONG') },
    logger: { info: vi.fn(), error: vi.fn() },
    isClosing: vi.fn().mockReturnValue(false),
  };
  api = request(createApp(deps));
});

it('reports liveness independently of storage', async () => {
  await api.get('/health').expect('X-Content-Type-Options', 'nosniff')
    .expect('X-Request-Id', /.+/).expect(200, { status: 'ok' });
  expect(deps.pool.query).not.toHaveBeenCalled();
  expect(deps.redis.ping).not.toHaveBeenCalled();
});

it('checks both services for readiness', async () => {
  await api.get('/ready').expect(200, { status: 'ready' });
  expect(deps.pool.query).toHaveBeenCalledOnce();
  expect(deps.redis.ping).toHaveBeenCalledOnce();
});

it.each(['pool', 'redis', 'shutdown'])('returns 503 during %s outage or shutdown', async key => {
  if (key === 'shutdown') deps.isClosing.mockReturnValue(true);
  else (key === 'pool' ? deps.pool.query : deps.redis.ping).mockRejectedValue(new Error('private'));
  await api.get('/ready').expect(503, { status: 'unavailable' });
});

it('rejects readiness on a connected database without the dispatch schema', async () => {
  const db=await evaluationDatabase();
  try {
    const client=await db.pool.connect();
    try {
      const server=request(createApp({...deps,pool:client}));
      await server.get('/ready').expect(200);
      await client.query('BEGIN');
      await client.query('SET LOCAL search_path TO pg_catalog');
      await server.get('/ready').expect(503,{status:'unavailable'});
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  } finally { await db.close(); }
});

it('serves Swagger and the specification', async () => {
  await api.get('/docs').redirects(1).expect(200, /Swagger UI/);
  const { body } = await api.get('/docs/openapi.json').expect(200);
  expect(Object.keys(body.paths)).toEqual(expect.arrayContaining([
    '/health', '/ready', '/api/auth/login', '/api/auth/register', '/api/auth/me',
  ]));
  expect(body.components.securitySchemes.bearerAuth.scheme).toBe('bearer');
});

it('handles unknown routes and invalid JSON', async () => {
  await api.get('/missing').expect(404, { error: { code: 'NOT_FOUND' } });
  await api.post('/').type('json').send('{').expect(400, { error: { code: 'INVALID_JSON' } });
});

it('keeps internal errors out of responses and logs', async () => {
  deps.isClosing.mockImplementation(() => { throw new Error('private'); });
  await api.get('/ready?token=private').expect(500, { error: { code: 'INTERNAL_ERROR' } });
  for (const log of Object.values(deps.logger)) {
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  }
});

it('validates configuration without revealing values', () => {
  expect(parseEnv(input).PORT).toBe(3000);
  expect(() => parseEnv({ ...input, PORT: '65536' })).toThrow(/PORT/);
  expect(() => parseEnv({ ...input, REDIS_URL: 'private' }))
    .toThrow('Invalid environment variables: REDIS_URL');
});

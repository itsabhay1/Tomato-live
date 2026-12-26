import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { evaluationDatabase } from '../tests/support/evaluation-db.js';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { verifyToken } from '../src/modules/auth/credentials.js';
import pino from 'pino';

const scenarios = {
  A: { riders: 10, restaurants: 5, customers: 10 },
  B: { riders: 100, restaurants: 10, customers: 300 },
};
const counts = scenarios[process.argv[2]];
if (!counts) throw new Error('Choose scenario A or B');
const db = await evaluationDatabase();
const { pool } = db;
let server;
try {
  const env = parseEnv({ ...process.env, ENABLE_EVAL_ENDPOINTS: 'true',
    NODE_ENV: 'production', JWT_SECRET: randomBytes(32).toString('hex'), BCRYPT_ROUNDS: 12 });
  const app = createApp({ pool, env, logger: pino({ level: 'silent' }) });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const body = JSON.stringify({ ...counts, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 2 });
  let checkouts = 0;
  pool.on('acquire', () => checkouts++);
  const total = Object.values(counts).reduce((a, b) => a + b);
  for (const cache of ['cold', 'warm']) {
    checkouts = 0;
    const start = performance.now();
    const res = await fetch(base + '/api/eval/actors', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    assert.equal(res.status, 200);
    const result = await res.json();
    const elapsedMs = Math.round((performance.now() - start) * 10) / 10;
    const batchCheckouts = checkouts;
    const ids = new Set();
    for (const [group, count] of Object.entries(counts)) {
      assert.equal(result[group].length, count);
      for (const entry of result[group]) {
        const claims = verifyToken(entry.token, env);
        assert.equal(claims.profile_id, entry.id);
        assert.equal(claims.role, group.slice(0, -1).toUpperCase());
        ids.add(claims.sub);
      }
    }
    assert.equal(ids.size, total);
    const saved = await pool.query('SELECT count(*)::int AS n FROM users WHERE id=ANY($1::uuid[])', [[...ids]]);
    assert.equal(saved.rows[0].n, total);
    const me = await fetch(base + '/api/auth/me', {
      headers: { Authorization: 'Bearer ' + result.riders[0].token },
    });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).profile.id, result.riders[0].id);
    console.log({ port: server.address().port, cache, elapsedMs, batchCheckouts,
      saved: saved.rows[0].n, verified: ids.size, me: me.status, bcrypt: env.BCRYPT_ROUNDS });
  }
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await db.close();
}

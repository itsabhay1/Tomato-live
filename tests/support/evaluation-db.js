import { randomUUID } from 'node:crypto';
import { loadEnvFile } from 'node:process';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { migrate } from '../../src/db/migrate.js';

export async function evaluationDatabase() {
  if (existsSync('.env')) loadEnvFile('.env');
  const url = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.port !== '5433') {
    throw new Error('Expected local PostgreSQL on port 5433');
  }
  const schema = 'eval_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let created = false;
  let pool;
  async function close() {
    try {
      await pool?.end();
      if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally {
      await admin.end();
    }
  }
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    created = true;
    url.searchParams.set('options', '-c search_path=' + schema);
    pool = new pg.Pool({ connectionString: url.href, max: 5 });
    const client = await pool.connect();
    try {
      const result = await client.query('SELECT current_schema() AS name');
      if (result.rows[0].name !== schema) throw new Error('Isolation check failed');
      await migrate(client);
    } finally {
      client.release();
    }
    return { pool, close };
  } catch (error) {
    await close();
    throw error;
  }
}

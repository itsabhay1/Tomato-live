import { randomUUID } from 'node:crypto';
import { loadEnvFile } from 'node:process';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';

it('applies migrations once and rejects altered history on live PostgreSQL', async () => {
  if (existsSync('.env')) loadEnvFile('.env');
  const url = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.port !== '5433') {
    throw new Error('Expected local test PostgreSQL on port 5433');
  }
  const schema = 'test_' + randomUUID().replaceAll('-', '');
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try {
    await client.query('CREATE SCHEMA ' + schema);
    try {
      await client.query('SET search_path TO ' + schema);
      const count = await migrate(client);
      expect(count).toBeGreaterThan(0);
      const history = 'SELECT * FROM schema_migrations ORDER BY filename';
      const before = (await client.query(history)).rows;
      expect(before).toHaveLength(count);
      expect(await migrate(client)).toBe(0);
      expect((await client.query(history)).rows).toEqual(before);
      await client.query("UPDATE schema_migrations SET checksum = 'changed'");
      await expect(migrate(client)).rejects.toThrow('Migration history mismatch');
    } finally {
      await client.query('DROP SCHEMA ' + schema + ' CASCADE');
    }
  } finally {
    await client.end();
  }
});

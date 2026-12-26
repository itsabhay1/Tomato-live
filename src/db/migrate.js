import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const directory = new URL('./migrations/', import.meta.url);

export async function migrate(client) {
  const files = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
  if (files[0] !== '001_schema_migrations.sql') throw new Error('Missing migration baseline');
  await client.query('BEGIN');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('tomato-live:migrations'))");
    const { rows: [state] } = await client.query(
      "SELECT to_regclass('schema_migrations') IS NOT NULL AS initialized"
    );
    const history = state.initialized
      ? (await client.query('SELECT filename, checksum FROM schema_migrations ORDER BY filename COLLATE "C"')).rows
      : [];
    if (history.length > files.length) throw new Error('Missing migration files');
    for (const [index, file] of files.entries()) {
      const sql = (await readFile(new URL(file, directory), 'utf8')).replaceAll('\r\n', '\n');
      const checksum = createHash('sha256').update(sql).digest('hex');
      if (history[index]) {
        if (history[index].filename !== file || history[index].checksum !== checksum) {
          throw new Error('Migration history mismatch');
        }
        continue;
      }
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [file, checksum]);
    }
    await client.query('COMMIT');
    return files.length - history.length;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  try {
    await client.connect();
    console.log('Migrations applied:', await migrate(client));
  } catch (error) {
    console.error('Migration failed', error.code ?? 'Check migration files and history');
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

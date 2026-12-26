import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

export type Db = pg.Pool;
export type Q = Pick<pg.PoolClient, 'query'>;

export function connect(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 5000, statement_timeout: 15_000 });
  pool.on('error', () => { /* The next query reports it. Without this, an idle disconnect would stop the process. */ });
  return pool;
}

export async function transaction<T>(db: Db, work: (q: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('begin');
    const result = await work(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Runs new files in migrations/ in order, once each, even if two processes start together. */
export async function migrate(db: Db, folder = new URL('../migrations/', import.meta.url)): Promise<string[]> {
  const files = (await readdir(folder)).filter(f => f.endsWith('.sql')).toSorted();
  return transaction(db, async q => {
    await q.query("select pg_advisory_xact_lock(hashtext('breakday:migrate'))");
    await q.query('create table if not exists migrations (name text primary key, at timestamptz not null default now())');
    const done = new Set((await q.query<{ name: string }>('select name from migrations')).rows.map(r => r.name)), ran: string[] = [];
    for (const file of files.filter(f => !done.has(f))) {
      await q.query(await readFile(new URL(file, folder), 'utf8'));
      await q.query('insert into migrations (name) values ($1)', [file]);
      ran.push(file);
    }
    return ran;
  });
}

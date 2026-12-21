import { Pool, type PoolClient } from 'pg';
import { trackDatabasePool } from './database-runtime.js';
import { assertTestSafeDatabaseUrl } from './test-storage-guard.js';
import { poolMaxFromEnv } from './db-pool.js';

export const FOUNDING_MIGRATIONS = ['001-founding-interests', '002-versioned-offers'] as const;

export function foundingPool(url: string, env = process.env) {
  assertTestSafeDatabaseUrl(url, 'founding database URL', env);
  return trackDatabasePool(
    new Pool({
      connectionString: url,
      max: poolMaxFromEnv(env.FOUNDING_DATABASE_POOL_MAX, 'FOUNDING_DATABASE_POOL_MAX', 1),
      connectionTimeoutMillis: 3000,
      statement_timeout: 5000,
    }),
    url,
  );
}

export async function foundingTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function applyFoundingMigrations(pool: Pool, load: (id: string) => Promise<string>) {
  await foundingTransaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(6540380709)');
    await db.query(
      'CREATE TABLE IF NOT EXISTS founding_schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT statement_timestamp())',
    );
    for (const id of FOUNDING_MIGRATIONS) {
      if ((await db.query('SELECT 1 FROM founding_schema_migrations WHERE id = $1', [id])).rowCount) continue;
      await db.query(await load(id));
      await db.query('INSERT INTO founding_schema_migrations(id) VALUES($1)', [id]);
    }
  });
}

export async function recordFoundingAudit(db: PoolClient, actor: string, action: string, target: string | null, rowCount: number) {
  await db.query('INSERT INTO audit_logs(actor_id, action, target_id, row_count) VALUES($1, $2, $3, $4)', [actor, action, target, rowCount]);
}

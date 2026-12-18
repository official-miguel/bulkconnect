import pg from 'pg';
import { config } from './config.js';

// bigint columns (money) come back as strings by default; parse them to numbers.
// Safe: KES cents stay far below Number.MAX_SAFE_INTEGER.
pg.types.setTypeParser(20, (v) => Number(v));

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  // per process: with API_WORKERS=N the API opens up to N × (DB_POOL_MAX + 5) connections,
  // so keep that plus the worker's share under Postgres max_connections (200 in docker-compose).
  max: Number(process.env.DB_POOL_MAX ?? 20),
  idleTimeoutMillis: 30_000,
});

/**
 * For status updates that don't involve money (e.g. "accepted by SMSMobivas"). Commits without waiting
 * for the disk flush, so they cost ~1 ms instead of several. If the database server itself crashed,
 * at most the last fraction of a second of these updates could be lost; the stuck-message
 * reconciler repairs those. Never use this pool for wallet or ledger writes.
 */
export const relaxedPool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30_000,
  options: '-c synchronous_commit=off',
});

export type Tx = pg.PoolClient;

export async function withTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

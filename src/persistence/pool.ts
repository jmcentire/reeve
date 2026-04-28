// Postgres connection pool. Single shared instance for the application.

import pg from 'pg';
import { loadEnv } from '../config/env.js';
import { logger } from '../observability/logger.js';

const env = loadEnv();

let pool: pg.Pool | undefined;

export function getPool(): pg.Pool {
  if (pool) return pool;
  pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  pool.on('error', (err) => {
    logger.error({ err }, 'postgres pool error');
  });
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}

// Re-export the pg types we use commonly so callers can import from one place.
export type { PoolClient, QueryResult } from 'pg';

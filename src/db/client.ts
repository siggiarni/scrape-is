import type { PgDatabase } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { config } from '../shared/config.js';
import * as schema from './schema.js';

export const sql = postgres(config.DATABASE_URL, {
  max: Number(process.env.DB_POOL_MAX ?? 10),
  onnotice: () => {},
});

export const db = drizzle(sql, { schema });
/** Driver-agnostic type so tests can substitute PGlite. */
export type Db = PgDatabase<any, typeof schema>;

export async function closeDb(): Promise<void> {
  await sql.end({ timeout: 5 });
}

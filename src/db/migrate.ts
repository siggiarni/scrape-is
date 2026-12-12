import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { closeDb, db } from './client.js';
import { logger } from '../shared/logger.js';

// Works from both src/ (tsx) and dist/ (the Dockerfile copies migrations to dist/db/migrations).
const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));

try {
  await migrate(db, { migrationsFolder });
  logger.info({ migrationsFolder }, 'migrations applied');
} catch (err) {
  logger.fatal({ err }, 'migration failed');
  process.exitCode = 1;
} finally {
  await closeDb();
}

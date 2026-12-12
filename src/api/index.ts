import { closeDb, db } from '../db/client.js';
import { closeRedis, createRedis } from '../queue/connection.js';
import { createScrapeQueue } from '../queue/queues.js';
import { config } from '../shared/config.js';
import { logger } from '../shared/logger.js';
import { withTimeout } from '../shared/timeout.js';
import { buildServer } from './server.js';

// Fail-fast connection: when Redis is down, enqueue and /health error out instead of hanging.
const redis = createRedis('api', 'api');
const scrapeQueue = createScrapeQueue(redis);

const app = await buildServer({
  db,
  queue: scrapeQueue,
  pingRedis: () => redis.ping(),
  publicBaseUrl: config.PUBLIC_BASE_URL,
});

let stopping = false;
async function stop(signal: string) {
  if (stopping) return;
  stopping = true;
  app.log.info({ signal }, 'shutting down api');
  setTimeout(() => process.exit(1), 10_000).unref();
  await app.close(); // stops accepting connections, waits for in-flight requests
  await withTimeout(scrapeQueue.close(), 3_000, 'queue close').catch(() => {});
  await closeRedis(redis);
  await closeDb();
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));

try {
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (err) {
  logger.fatal({ err }, 'api failed to start');
  process.exit(1);
}

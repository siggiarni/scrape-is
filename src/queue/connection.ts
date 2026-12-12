import { Redis } from 'ioredis';
import { config } from '../shared/config.js';
import { logger } from '../shared/logger.js';

/**
 * Create a Redis connection. BullMQ requires `maxRetriesPerRequest: null` for blocking connections
 * (Workers); we use the same settings everywhere for simplicity.
 * Managed Redis on Fly/Railway may be IPv6-only on the private network, hence `family: 0` (dual stack).
 */
export function createRedis(name: string): Redis {
  const client = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    family: 0,
    connectionName: `scraper:${name}`,
  });
  // Without a listener ioredis prints every reconnect failure as an unhandled error. Log at most every 30s.
  let lastLogged = 0;
  client.on('error', (err) => {
    if (Date.now() - lastLogged < 30_000) return;
    lastLogged = Date.now();
    logger.error({ err, connection: name }, 'redis connection error');
  });
  return client;
}

/** Shared connection for non-blocking use (queues, rate limiter, health checks). */
export const redis = createRedis('shared');

/** quit() waits for the server; if it's unreachable, just drop the socket. */
export async function closeRedis(client: Redis): Promise<void> {
  if (client.status !== 'ready') return client.disconnect();
  await Promise.race([client.quit(), new Promise((r) => setTimeout(r, 2_000))]).catch(() => client.disconnect());
}

import { Redis, type RedisOptions } from 'ioredis';
import { config } from '../shared/config.js';
import { logger } from '../shared/logger.js';

/**
 * Connection profiles:
 * - `blocking`: BullMQ Worker connections. BullMQ requires `maxRetriesPerRequest: null` here, so commands
 *   wait for Redis indefinitely. Use it only for the Worker.
 * - `worker`: the worker's non-blocking commands (rate limiter, scheduler queue). Rides out short blips
 *   (offline queue on), but a command gives up after a few reconnect attempts instead of hanging forever.
 * - `api`: request-path commands (enqueue, health). Fails fast when Redis is down so HTTP requests never hang.
 */
const PROFILES: Record<'blocking' | 'worker' | 'api', RedisOptions> = {
  blocking: { maxRetriesPerRequest: null },
  worker: { maxRetriesPerRequest: 3 },
  api: { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 5_000 },
};

/** Managed Redis on Fly/Railway may be IPv6-only on the private network, hence `family: 0` (dual stack). */
export function createRedis(name: string, profile: keyof typeof PROFILES): Redis {
  const client = new Redis(config.REDIS_URL, {
    enableReadyCheck: true,
    family: 0,
    connectionName: `scraper:${name}`,
    ...PROFILES[profile],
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

/** quit() waits for the server; if it's unreachable, just drop the socket. */
export async function closeRedis(client: Redis): Promise<void> {
  if (client.status !== 'ready') return client.disconnect();
  await Promise.race([client.quit(), new Promise((r) => setTimeout(r, 2_000))]).catch(() => client.disconnect());
}

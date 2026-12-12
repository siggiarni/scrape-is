import { Redis, type RedisOptions } from 'ioredis';
import { config } from '../shared/config.js';
import { logger, type Logger } from '../shared/logger.js';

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

export interface RetryUntilReadyOptions {
  log: Pick<Logger, 'warn' | 'info'>;
  /** Stop retrying (and reject with its reason) when aborted, e.g. SIGTERM during startup. */
  signal?: AbortSignal;
  initialDelayMs?: number;
  maxDelayMs?: number;
}

/**
 * Run a startup step that needs Redis (e.g. syncing job schedulers), retrying with exponential backoff
 * until it succeeds. The worker uses a connection with bounded per-command retries, so a Redis that isn't
 * up yet makes commands reject rather than hang; this turns that into "wait for Redis" instead of a crash.
 */
export async function retryUntilReady<T>(what: string, fn: () => Promise<T>, opts: RetryUntilReadyOptions): Promise<T> {
  const { log, signal, initialDelayMs = 1_000, maxDelayMs = 30_000 } = opts;
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw signal.reason;
    try {
      const result = await fn();
      if (attempt > 1) log.info({ what, attempt }, 'redis available; startup step succeeded');
      return result;
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      const delayMs = Math.min(maxDelayMs, initialDelayMs * 2 ** (attempt - 1));
      log.warn({ what, attempt, delayMs, err: (err as Error).message }, 'redis not ready; retrying startup step');
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(t);
          reject(signal!.reason);
        };
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, delayMs);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

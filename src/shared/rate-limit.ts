import robotsParser from 'robots-parser';
import type { Redis } from 'ioredis';
import { config } from './config.js';
import { logger } from './logger.js';

/**
 * Per-domain rate limiting, shared across all worker processes via Redis.
 *
 * Each domain has a key holding the earliest time the next request may start. TRY_ACQUIRE claims the
 * slot only if it is free *now*; otherwise it returns how long to wait without reserving anything.
 * A caller that gives up (deadline, timeout, shutdown) therefore never burns a slot it didn't use.
 * Uses Redis server time so worker clocks don't need to agree.
 */
const TRY_ACQUIRE = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local interval = tonumber(ARGV[1])
local nextAt = tonumber(redis.call('GET', KEYS[1]) or '0')
if nextAt > now then
  return nextAt - now
end
redis.call('SET', KEYS[1], now + interval, 'PX', interval + 1000)
return 0
`;

export class RateLimitWaitError extends Error {
  constructor(host: string, budgetMs: number) {
    super(`rate-limit slot for ${host} not available within ${budgetMs}ms`);
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export interface WaitOptions {
  /** Give up (throw RateLimitWaitError) rather than acquire a slot after this many ms. */
  budgetMs?: number;
  signal?: AbortSignal;
}

export class DomainRateLimiter {
  private readonly extraDelayMs = new Map<string, number>();

  constructor(
    private readonly redis: Pick<Redis, 'eval'>,
    private readonly defaultMs = config.RATE_LIMIT_MS,
    private readonly overrides: Record<string, number> = config.RATE_LIMITS,
  ) {}

  /** Minimum interval for a host: max(configured, robots.txt Crawl-delay). */
  intervalFor(host: string): number {
    const configured = this.overrides[host] ?? this.defaultMs;
    return Math.max(configured, this.extraDelayMs.get(host) ?? 0);
  }

  setCrawlDelay(host: string, ms: number): void {
    this.extraDelayMs.set(host, ms);
  }

  /** Resolves once a request to `host` may start (the slot is then taken). */
  async wait(host: string, { budgetMs = Infinity, signal }: WaitOptions = {}): Promise<void> {
    const interval = this.intervalFor(host);
    if (interval <= 0) return;
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const waitMs = Number(await this.redis.eval(TRY_ACQUIRE, 1, `ratelimit:${host}`, interval));
      if (waitMs <= 0) return;
      if (Date.now() + waitMs > deadline) throw new RateLimitWaitError(host, budgetMs);
      // Small jitter so concurrent waiters don't all retry in the same millisecond.
      await sleep(waitMs + Math.floor(Math.random() * 25), signal);
    }
  }
}

export type RobotsVerdict = 'allow' | 'disallow' | 'unavailable';

interface RobotsEntry {
  robot: ReturnType<typeof robotsParser> | 'allow-all' | 'unavailable';
  expiresAt: number;
}

/**
 * robots.txt checks with an in-process cache per origin.
 * Follows RFC 9309: 4xx → everything allowed; 5xx / network error → nothing may be fetched. The latter is
 * reported as 'unavailable' (not 'disallow') so callers can treat it as a temporary, retryable condition.
 */
export class RobotsChecker {
  private readonly cache = new Map<string, RobotsEntry>();
  private readonly inflight = new Map<string, Promise<RobotsEntry>>();

  constructor(
    private readonly limiter: DomainRateLimiter,
    private readonly userAgent = config.USER_AGENT,
    private readonly ttlMs = config.ROBOTS_CACHE_TTL_MS,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Product token used to match robots.txt groups, e.g. "scraper-service" from "scraper-service/0.1 (+...)". */
  get productToken(): string {
    return this.userAgent.split(/[\s/]/)[0] ?? '*';
  }

  async check(url: string): Promise<RobotsVerdict> {
    const entry = await this.load(new URL(url).origin);
    if (entry.robot === 'allow-all') return 'allow';
    if (entry.robot === 'unavailable') return 'unavailable';
    return (entry.robot.isAllowed(url, this.productToken) ?? true) ? 'allow' : 'disallow';
  }

  async isAllowed(url: string): Promise<boolean> {
    return (await this.check(url)) === 'allow';
  }

  /** Drop a cached 'unavailable' result so the next check refetches (used when a job (re)starts). */
  forgetUnavailable(origin: string): void {
    if (this.cache.get(origin)?.robot === 'unavailable') this.cache.delete(origin);
  }

  private async load(origin: string): Promise<RobotsEntry> {
    const cached = this.cache.get(origin);
    if (cached && cached.expiresAt > Date.now()) return cached;
    let pending = this.inflight.get(origin);
    if (!pending) {
      pending = this.fetchRobots(origin).finally(() => this.inflight.delete(origin));
      this.inflight.set(origin, pending);
    }
    const entry = await pending;
    this.cache.set(origin, entry);
    return entry;
  }

  private async fetchRobots(origin: string): Promise<RobotsEntry> {
    const robotsUrl = `${origin}/robots.txt`;
    const host = new URL(origin).host;
    const unavailable = (): RobotsEntry => ({ robot: 'unavailable', expiresAt: Date.now() + 5 * 60_000 });
    try {
      await this.limiter.wait(host);
      const res = await this.fetchImpl(robotsUrl, {
        headers: { 'user-agent': this.userAgent },
        redirect: 'follow',
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status >= 400 && res.status < 500) {
        logger.debug({ robotsUrl, status: res.status }, 'no robots.txt, allowing all');
        return { robot: 'allow-all', expiresAt: Date.now() + this.ttlMs };
      }
      if (!res.ok) {
        logger.warn({ robotsUrl, status: res.status }, 'robots.txt unavailable; not crawling this origin for now');
        return unavailable();
      }
      const robot = robotsParser(robotsUrl, await res.text());
      const delaySec = robot.getCrawlDelay(this.productToken);
      if (delaySec && delaySec > 0) this.limiter.setCrawlDelay(host, delaySec * 1000);
      return { robot, expiresAt: Date.now() + this.ttlMs };
    } catch (err) {
      logger.warn({ robotsUrl, err }, 'robots.txt fetch failed; not crawling this origin for now');
      return unavailable();
    }
  }
}

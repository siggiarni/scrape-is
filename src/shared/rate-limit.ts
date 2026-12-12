import robotsParser from 'robots-parser';
import type { Redis } from 'ioredis';
import { config } from './config.js';
import { logger } from './logger.js';

/**
 * Per-domain rate limiting, shared across all worker processes via Redis.
 *
 * Each domain has a key holding the earliest time the next request may start. `reserve` atomically
 * claims the next slot and returns how long the caller must wait. Uses Redis server time so worker
 * clocks don't need to agree.
 */
const RESERVE_SLOT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local interval = tonumber(ARGV[1])
local nextAt = tonumber(redis.call('GET', KEYS[1]) or '0')
local slot = math.max(now, nextAt)
redis.call('SET', KEYS[1], slot + interval, 'PX', (slot - now) + interval + 1000)
return slot - now
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class DomainRateLimiter {
  private readonly extraDelayMs = new Map<string, number>();

  constructor(
    private readonly redis: Redis,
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

  /** Resolves when the caller may send a request to `host`. */
  async wait(host: string): Promise<void> {
    const interval = this.intervalFor(host);
    if (interval <= 0) return;
    const waitMs = Number(await this.redis.eval(RESERVE_SLOT, 1, `ratelimit:${host}`, interval));
    if (waitMs > 0) await sleep(waitMs);
  }
}

interface RobotsEntry {
  robot: ReturnType<typeof robotsParser> | 'allow-all' | 'disallow-all';
  expiresAt: number;
}

/**
 * robots.txt checks with an in-process cache per origin.
 * Follows RFC 9309: 4xx → everything allowed; 5xx / network error → everything disallowed (retried after a short TTL).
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

  async isAllowed(url: string): Promise<boolean> {
    const entry = await this.load(new URL(url).origin);
    if (entry.robot === 'allow-all') return true;
    if (entry.robot === 'disallow-all') return false;
    return entry.robot.isAllowed(url, this.productToken) ?? true;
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
    const shortTtl = Date.now() + 5 * 60_000;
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
        logger.warn({ robotsUrl, status: res.status }, 'robots.txt unavailable, disallowing all for now');
        return { robot: 'disallow-all', expiresAt: shortTtl };
      }
      const robot = robotsParser(robotsUrl, await res.text());
      const delaySec = robot.getCrawlDelay(this.productToken);
      if (delaySec && delaySec > 0) this.limiter.setCrawlDelay(host, delaySec * 1000);
      return { robot, expiresAt: Date.now() + this.ttlMs };
    } catch (err) {
      logger.warn({ robotsUrl, err }, 'robots.txt fetch failed, disallowing all for now');
      return { robot: 'disallow-all', expiresAt: shortTtl };
    }
  }
}

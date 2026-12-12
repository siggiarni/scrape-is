import { randomUUID } from 'node:crypto';
import robotsParser from 'robots-parser';
import type { Redis } from 'ioredis';
import { config } from './config.js';
import { logger } from './logger.js';

/**
 * Per-domain rate limiting, shared across all worker processes via Redis, with FIFO fairness.
 *
 * Each waiter takes a ticket in a per-host queue (ZSET ordered by an INCR sequence). Only the ticket at
 * the head may take the slot, and only once the host's next-allowed time has passed; everyone else gets
 * an estimate (time until the slot + rank * interval) and polls again. Slot times are computed, never
 * pre-assigned, so cancelling a ticket (abort, budget exhausted) just removes it: nobody behind it is
 * delayed. Waiters heartbeat on every poll; a head ticket whose waiter has gone quiet (crashed worker)
 * is evicted so it can't block the queue. Uses Redis server time so worker clocks don't need to agree.
 *
 * KEYS: queue zset, heartbeat hash, sequence counter, next-allowed key
 * ARGV: ticket, interval ms, stale ms, mode ('poll' | 'cancel'), key ttl ms
 * Returns {acquired (1|0), ms until the host's next slot opens, estimated ms until this ticket's turn, rank}.
 */
const RATE_QUEUE = `
local q, hb, seq, nxt = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local ticket = ARGV[1]
if ARGV[4] == 'cancel' then
  redis.call('ZREM', q, ticket)
  redis.call('HDEL', hb, ticket)
  return {0, 0, 0, 0}
end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local interval = tonumber(ARGV[2])
local staleMs = tonumber(ARGV[3])
local ttl = tonumber(ARGV[5])
if not redis.call('ZSCORE', q, ticket) then
  redis.call('ZADD', q, redis.call('INCR', seq), ticket)
end
redis.call('HSET', hb, ticket, now)
while true do
  local head = redis.call('ZRANGE', q, 0, 0)[1]
  if not head or head == ticket then break end
  local seen = tonumber(redis.call('HGET', hb, head) or '0')
  if now - seen <= staleMs then break end
  redis.call('ZREM', q, head)
  redis.call('HDEL', hb, head)
end
local rank = redis.call('ZRANK', q, ticket)
local nextAt = tonumber(redis.call('GET', nxt) or '0')
local wait = math.max(0, nextAt - now)
if rank == 0 and wait == 0 then
  redis.call('ZREM', q, ticket)
  redis.call('HDEL', hb, ticket)
  redis.call('SET', nxt, now + interval, 'PX', interval + 1000)
  return {1, 0, 0, 0}
end
redis.call('PEXPIRE', q, ttl)
redis.call('PEXPIRE', hb, ttl)
redis.call('PEXPIRE', seq, ttl)
return {0, wait, wait + rank * interval, rank}
`;

export interface LimiterTuning {
  /** Max time between polls (a waiter also re-polls whenever the host's next slot opens). */
  pollMs: number;
  /** A ticket not polled for this long is considered abandoned (must comfortably exceed pollMs). */
  staleTicketMs: number;
}
const DEFAULT_TUNING: LimiterTuning = { pollMs: 1_000, staleTicketMs: 10_000 };
/** When the slot is free but this ticket isn't at the head, wait briefly for the head to take it. */
const HEAD_HANDOFF_MS = 20;
/**
 * Waiters this close to the head re-poll every time a slot opens, so a cancellation ahead of them never leaves
 * a gap. Those further back sleep until ~this many slots before their turn (capped at pollMs), which keeps
 * polling per slot roughly constant instead of growing with the queue length.
 */
const NEAR_HEAD_RANK = 3;
const QUEUE_KEY_TTL_MS = 10 * 60_000;

export class RateLimitWaitError extends Error {
  constructor(
    host: string,
    budgetMs: number,
    /** Estimated wait at the time of giving up. */
    readonly estimateMs: number,
  ) {
    super(`rate-limit slot for ${host} not available within ${budgetMs}ms (estimated ${estimateMs}ms)`);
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
    private readonly tuning: LimiterTuning = DEFAULT_TUNING,
  ) {}

  /** Minimum interval for a host: max(configured, robots.txt Crawl-delay). */
  intervalFor(host: string): number {
    const configured = this.overrides[host] ?? this.defaultMs;
    return Math.max(configured, this.extraDelayMs.get(host) ?? 0);
  }

  setCrawlDelay(host: string, ms: number): void {
    this.extraDelayMs.set(host, ms);
  }

  /**
   * Resolves once a request to `host` may start (the slot is then taken). Waiters are served in FIFO order.
   * Throws RateLimitWaitError as soon as the estimated wait exceeds `budgetMs` (it never takes a slot after
   * the budget), or the signal's reason on abort. Either way the ticket is cancelled, leaving no gap.
   */
  async wait(host: string, { budgetMs = Infinity, signal }: WaitOptions = {}): Promise<void> {
    const interval = this.intervalFor(host);
    if (interval <= 0) return;
    const deadline = Date.now() + budgetMs;
    const ticket = randomUUID();
    const keys = ['q', 'hb', 'seq', 'next'].map((k) => `ratelimit:{${host}}:${k}`);
    const { pollMs, staleTicketMs } = this.tuning;
    const call = async (mode: 'poll' | 'cancel') =>
      ((await this.redis.eval(RATE_QUEUE, keys.length, ...keys, ticket, interval, staleTicketMs, mode, QUEUE_KEY_TTL_MS)) as
        number[]).map(Number) as [number, number, number, number];
    try {
      for (;;) {
        if (signal?.aborted) throw signal.reason;
        const [acquired, untilNextSlot, estimate, rank] = await call('poll');
        if (acquired === 1) return;
        if (estimate > deadline - Date.now()) throw new RateLimitWaitError(host, budgetMs, estimate);
        // Near the head: wake when the next slot opens and re-check rank, so if tickets ahead were cancelled we
        // move up immediately. Further back: wake a few slots before our expected turn. Never longer than pollMs.
        const wakeIn = rank <= NEAR_HEAD_RANK ? untilNextSlot : estimate - NEAR_HEAD_RANK * interval;
        await sleep(Math.min(Math.max(wakeIn, HEAD_HANDOFF_MS), pollMs), signal);
      }
    } catch (err) {
      await call('cancel').catch(() => {});
      throw err;
    }
  }
}

function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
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

  /** Rejects with `signal.reason` if aborted while robots.txt is being fetched (or waiting for its rate-limit slot). */
  async check(url: string, signal?: AbortSignal): Promise<RobotsVerdict> {
    const entry = await this.load(new URL(url).origin, signal);
    if (entry.robot === 'allow-all') return 'allow';
    if (entry.robot === 'unavailable') return 'unavailable';
    return (entry.robot.isAllowed(url, this.productToken) ?? true) ? 'allow' : 'disallow';
  }

  async isAllowed(url: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.check(url, signal)) === 'allow';
  }

  /** Drop a cached 'unavailable' result so the next check refetches (used when a job (re)starts). */
  forgetUnavailable(origin: string): void {
    if (this.cache.get(origin)?.robot === 'unavailable') this.cache.delete(origin);
  }

  private async load(origin: string, signal?: AbortSignal): Promise<RobotsEntry> {
    const cached = this.cache.get(origin);
    if (cached && cached.expiresAt > Date.now()) return cached;
    let pending = this.inflight.get(origin);
    if (!pending) {
      pending = this.fetchRobots(origin, signal).finally(() => this.inflight.delete(origin));
      // Every caller may stop waiting (abort) before it settles; never leave its rejection unhandled.
      pending.catch(() => {});
      this.inflight.set(origin, pending);
    }
    // A caller joining someone else's fetch still stops waiting when its own signal aborts.
    const entry = await abortable(pending, signal);
    this.cache.set(origin, entry);
    return entry;
  }

  private async fetchRobots(origin: string, signal?: AbortSignal): Promise<RobotsEntry> {
    const robotsUrl = `${origin}/robots.txt`;
    const host = new URL(origin).host;
    const unavailable = (): RobotsEntry => ({ robot: 'unavailable', expiresAt: Date.now() + 5 * 60_000 });
    try {
      await this.limiter.wait(host, { signal });
      const timeout = AbortSignal.timeout(10_000);
      const res = await this.fetchImpl(robotsUrl, {
        headers: { 'user-agent': this.userAgent },
        redirect: 'follow',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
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
      // Our own shutdown is not a robots.txt failure: propagate it and cache nothing.
      if (signal?.aborted) throw signal.reason;
      logger.warn({ robotsUrl, err }, 'robots.txt fetch failed; not crawling this origin for now');
      return unavailable();
    }
  }
}

import { readFileSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { Redis } from 'ioredis';
import RedisMock from 'ioredis-mock';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../src/db/schema.js';
import { DomainRateLimiter, RateLimitWaitError, RobotsChecker } from '../src/shared/rate-limit.js';
import { getSite } from '../src/sites/index.js';
import { logger } from '../src/shared/logger.js';
import { Persistence } from '../src/worker/persist.js';
import { retryUntilReady } from '../src/queue/connection.js';
import { crawlerTimeouts, HostScheduler, hostTiming, RobotsUnavailableError, runScrape, ShutdownError } from '../src/worker/run.js';
import { assessQuality, emptyStats } from '../src/worker/validate.js';

const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

let hostSeq = 0;
/** Unique host per test: ioredis-mock instances share one in-memory keyspace. */
const uniqueHost = (name: string) => `${name}-${++hostSeq}.test`;
/**
 * ioredis-mock 9's TIME is wrong: seconds are Math.round(Date.now()/1000) (up to 0.5s ahead) and
 * microseconds come from process.hrtime() (unrelated to wall-clock time), so inside Lua the clock jumps
 * back by up to ~1s about once a second. Real Redis is fine. Substitute a correct clock for the script's
 * TIME call; the rest of the Lua runs unchanged.
 */
const LUA_TIME = "redis.call('TIME')";
const mockRedis = () => {
  const redis = new RedisMock() as unknown as Redis & { eval: (...a: unknown[]) => Promise<unknown> };
  const evalWithBrokenClock = redis.eval.bind(redis);
  redis.eval = (script: unknown, ...rest: unknown[]) => {
    if (typeof script !== 'string' || !script.includes(LUA_TIME)) {
      if (typeof script === 'string' && /TIME/.test(script)) throw new Error('script reads TIME in an unexpected form');
      return evalWithBrokenClock(script, ...rest);
    }
    const now = Date.now();
    const clock = `{'${Math.floor(now / 1000)}', '${(now % 1000) * 1000}'}`;
    return evalWithBrokenClock(script.replace(LUA_TIME, clock), ...rest);
  };
  return redis as Redis;
};
/** Records when each wait() resolved, in resolution order. */
async function timedWait(limiter: DomainRateLimiter, host: string, opts?: Parameters<DomainRateLimiter['wait']>[1]) {
  await limiter.wait(host, opts);
  return Date.now();
}

describe('DomainRateLimiter (real Lua script on ioredis-mock)', () => {
  it('serves concurrent waiters in FIFO order, spaced by the interval, with none starving', async () => {
    const limiter = new DomainRateLimiter(mockRedis(), 40, {});
    const host = uniqueHost('fifo');
    const n = 25;
    const order: number[] = [];
    const t0 = Date.now();
    // Budget sized for the queue length: under FIFO every waiter gets its slot within n * interval.
    const results = await Promise.allSettled(
      Array.from({ length: n }, (_, i) =>
        limiter.wait(host, { budgetMs: n * 40 + 2_000 }).then(() => {
          order.push(i);
          return Date.now();
        }),
      ),
    );
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(0);
    expect(order).toEqual([...Array(n).keys()]);
    const times = results.map((r) => (r as PromiseFulfilledResult<number>).value).sort((a, b) => a - b);
    // Slots are granted on Redis server time; resolve times measured here include eval jitter.
    expect(times.at(-1)! - times[0]!).toBeGreaterThanOrEqual((n - 1) * 40 - 15);
    for (let i = 1; i < n; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(25);
    expect(Date.now() - t0).toBeLessThan(n * 40 + 2_000);
  });

  it('with ~60 waiters on one host, nobody is overtaken: strict FIFO, all served', async () => {
    // Asserts ordering, not wall-clock: ioredis-mock interprets the Lua in JS (~3ms/eval), so absolute
    // throughput here says nothing about real Redis. Under FIFO a waiter's wait depends only on its rank,
    // which is what keeps every request inside a budget sized for the queue (the racing loop starved ~22%).
    const limiter = new DomainRateLimiter(mockRedis(), 25, {});
    const host = uniqueHost('sixty');
    const n = 60;
    const order: number[] = [];
    await Promise.all(Array.from({ length: n }, (_, i) => limiter.wait(host).then(() => order.push(i))));
    expect(order).toEqual([...Array(n).keys()]);
  }, 30_000);

  it('a waiter that gives up (budget) or aborts mid-queue leaves no gap for those behind it', async () => {
    const limiter = new DomainRateLimiter(mockRedis(), 300, {});
    const host = uniqueHost('gap');
    const first = await timedWait(limiter, host); // slot taken; next opens at +300ms

    const ac = new AbortController();
    const aborted = limiter.wait(host, { signal: ac.signal }).catch((e) => e); // rank 0
    const giveUp = limiter.wait(host, { budgetMs: 350 }).catch((e) => e); // rank 1: estimate ~600ms > 350 → gives up
    const behind = timedWait(limiter, host); // rank 2
    setTimeout(() => ac.abort(new Error('shutdown')), 50);

    expect(await aborted).toMatchObject({ message: 'shutdown' });
    expect(await giveUp).toBeInstanceOf(RateLimitWaitError);
    // Without cancellation `behind` would wait ~900ms; with it, it gets the very next slot.
    const t = await behind;
    expect(t - first).toBeGreaterThanOrEqual(295);
    expect(t - first).toBeLessThan(300 + 150);
  });

  it('never takes a slot after the budget', async () => {
    const limiter = new DomainRateLimiter(mockRedis(), 500, {});
    const host = uniqueHost('budget');
    await limiter.wait(host);
    const t0 = Date.now();
    const err = await limiter.wait(host, { budgetMs: 100 }).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitWaitError);
    expect((err as RateLimitWaitError).estimateMs).toBeGreaterThan(100);
    expect(Date.now() - t0).toBeLessThan(100); // fails fast on the estimate, without sleeping
  });

  it('evicts an abandoned ticket (crashed worker) at the head of the queue', async () => {
    const shared = mockRedis();
    const tuning = { pollMs: 50, staleTicketMs: 200 };
    // A "crashed" waiter: its cancel never reaches Redis, so its ticket stays at the head.
    const crashedRedis = { eval: (...a: unknown[]) => (a[9] === 'cancel' ? Promise.resolve([0, 0, 0]) : (shared.eval as any)(...a)) };
    const crashed = new DomainRateLimiter(crashedRedis as never, 300, {}, tuning);
    const live = new DomainRateLimiter(shared, 300, {}, tuning);
    const host = uniqueHost('stale');

    const first = await timedWait(live, host);
    const ac = new AbortController();
    const dead = crashed.wait(host, { signal: ac.signal }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20)); // dead ticket registered at the head
    const behind = timedWait(live, host);
    ac.abort(new Error('crash'));
    expect(await dead).toMatchObject({ message: 'crash' });
    // Evicted once stale (200ms after its last heartbeat), then `behind` takes the slot at ~300ms.
    const t = await behind;
    expect(t - first).toBeLessThan(300 + 400);
  });

  it('honours a robots Crawl-delay larger than the configured interval', () => {
    const limiter = new DomainRateLimiter(mockRedis(), 2_000, {});
    limiter.setCrawlDelay('d.test', 30_000);
    expect(limiter.intervalFor('d.test')).toBe(30_000);
  });
});

describe('hostTiming', () => {
  it('keeps default concurrency for the default 2s interval', () => {
    expect(hostTiming(2_000, 4)).toEqual({ cap: 4, waitBudgetMs: 60_000 });
  });

  it('serialises a slow host, with a budget inside the fixed navigation window', () => {
    const t = hostTiming(30_000, 8); // Crawl-delay: 30 with 8 configured concurrency
    expect(t.cap).toBe(1);
    expect(t.waitBudgetMs).toBe(90_000);
    expect(crawlerTimeouts.navigationTimeoutSecs * 1000).toBeGreaterThanOrEqual(t.waitBudgetMs + 30_000);
    // Even a huge Crawl-delay never exceeds the window (such requests are deferred instead of failing).
    expect(hostTiming(600_000, 8).waitBudgetMs).toBeLessThanOrEqual(crawlerTimeouts.navigationTimeoutSecs * 1000 - 30_000);
  });
});

describe('HostScheduler', () => {
  const make = (caps: Record<string, number>, maxPages = 100) => {
    const added: string[] = [];
    let idle = 0;
    const s = new HostScheduler((h) => caps[h] ?? 4, maxPages, async (reqs) => void added.push(...reqs.map((r) => r.uniqueKey)), () => idle++);
    return { s, added, idle: () => idle };
  };

  it('caps in-flight requests per host and releases the next one when a request finishes', async () => {
    const { s, added } = make({ 'slow.test': 1 });
    await s.submit(['https://fast.test/1', 'https://slow.test/1', 'https://slow.test/2', 'https://fast.test/2', 'https://slow.test/3']);
    expect(added).toEqual(['https://fast.test/1', 'https://fast.test/2', 'https://slow.test/1']);
    expect(s.inFlightFor('slow.test')).toBe(1);
    await s.release('slow.test');
    expect(added.at(-1)).toBe('https://slow.test/2');
    expect(s.inFlightFor('slow.test')).toBe(1);
  });

  it('de-duplicates URLs (ignoring fragments) and enforces the page limit', async () => {
    const { s, added } = make({}, 3);
    await s.submit(['https://a.test/1', 'https://a.test/1#x', 'https://a.test/2', 'https://a.test/3', 'https://a.test/4']);
    expect(added).toEqual(['https://a.test/1', 'https://a.test/2', 'https://a.test/3']);
  });

  it('keeps a deferred request\'s slot until it is re-added, and only goes idle when everything is done', async () => {
    const { s, added, idle } = make({ 'h.test': 1 });
    await s.submit(['https://h.test/1', 'https://h.test/2']);
    s.defer('https://h.test/1', 'h.test', 1, 30);
    expect(s.inFlightFor('h.test')).toBe(1); // h.test/2 still waits
    expect(s.deferralTimers).toBe(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(added).toEqual(['https://h.test/1', 'https://h.test/1#deferred-1']);
    expect(s.deferralTimers).toBe(0);
    await s.release('h.test'); // deferred one done → /2 released
    expect(added.at(-1)).toBe('https://h.test/2');
    expect(idle()).toBe(0);
    await s.release('h.test');
    expect(idle()).toBe(1);
  });
});

describe('retryUntilReady (worker startup before Redis)', () => {
  const log = () => ({ warn: vi.fn(), info: vi.fn() });

  it('retries with backoff until the step succeeds', async () => {
    let calls = 0;
    const l = log();
    const result = await retryUntilReady(
      'sync',
      async () => {
        if (++calls < 3) throw new Error('ECONNREFUSED');
        return 'ok';
      },
      { log: l, initialDelayMs: 10 },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
    expect(l.warn).toHaveBeenCalledTimes(2);
    expect(l.warn.mock.calls[1]![0]).toMatchObject({ attempt: 2, delayMs: 20 });
  });

  it('stops retrying on shutdown', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('SIGTERM')), 30);
    await expect(
      retryUntilReady('sync', async () => Promise.reject(new Error('down')), { log: log(), signal: ac.signal, initialDelayMs: 1_000 }),
    ).rejects.toThrow('SIGTERM');
  });
});

describe('RobotsChecker', () => {
  const fetchSeq = (...responses: (number | string)[]) => {
    let i = 0;
    const calls: string[] = [];
    const impl = (async (url: string) => {
      calls.push(url);
      const r = responses[Math.min(i++, responses.length - 1)]!;
      if (r === 'network') throw new Error('ECONNRESET');
      return typeof r === 'number' ? new Response('oops', { status: r }) : new Response(r, { status: 200 });
    }) as unknown as typeof fetch;
    return { impl, calls };
  };
  const limiter = () => new DomainRateLimiter(mockRedis(), 0, {});

  it('reports 5xx and network errors as unavailable (not disallow), and refetches after forgetUnavailable', async () => {
    const f = fetchSeq(503, 'User-agent: *\nDisallow: /private\n');
    const robots = new RobotsChecker(limiter(), 'bot/1.0', 60_000, f.impl);
    expect(await robots.check('https://x.test/a')).toBe('unavailable');
    expect(await robots.check('https://x.test/a')).toBe('unavailable'); // cached
    expect(f.calls).toHaveLength(1);
    robots.forgetUnavailable('https://x.test');
    expect(await robots.check('https://x.test/a')).toBe('allow');
    expect(await robots.check('https://x.test/private/1')).toBe('disallow');
    expect(f.calls).toHaveLength(2);

    const n = fetchSeq('network');
    expect(await new RobotsChecker(limiter(), 'bot/1.0', 60_000, n.impl).check('https://y.test/')).toBe('unavailable');
  });

  it('treats a 4xx robots.txt as allow-all', async () => {
    const robots = new RobotsChecker(limiter(), 'bot/1.0', 60_000, fetchSeq(404).impl);
    expect(await robots.check('https://z.test/anything')).toBe('allow');
  });
});

describe('assessQuality: runs that fetched nothing never look successful', () => {
  it('flags zero-fetch runs and incomplete runs', () => {
    expect(assessQuality({ ...emptyStats(), pagesSkippedByRobots: 2 }, 0.2)).toMatch(/disallowed by robots/);
    expect(assessQuality(emptyStats(), 0.2)).toMatch(/nothing fetched/);
    const ok = { ...emptyStats(), pagesFetched: 3, itemsExtracted: 60, itemsValid: 60 };
    expect(assessQuality(ok, 0.2)).toBeNull();
    expect(assessQuality({ ...ok, pagesSkippedRobotsUnavailable: 1 }, 0.2)).toMatch(/robots.txt was temporarily unavailable/);
  });
});

describe('runScrape robots.txt handling', () => {
  let server: Server;
  let base: string;
  let robotsStatus = 503;
  let pg: PGlite;
  let db: ReturnType<typeof drizzle<typeof schema>>;

  beforeAll(async () => {
    pg = new PGlite();
    db = drizzle(pg, { schema });
    await migrate(db, { migrationsFolder });
    await db.insert(schema.jobs).values([
      { id: 'r1', site: 'ruv', trigger: 'api', urls: [] },
      { id: 'r2', site: 'ruv', trigger: 'api', urls: [] },
    ]);
    server = createServer((req, res) => {
      if (req.url === '/robots.txt') {
        res.statusCode = robotsStatus;
        return res.end(robotsStatus === 200 ? 'User-agent: *\nDisallow: /\n' : 'down');
      }
      res.end('<html></html>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    server.close();
    await pg.close();
  });

  const run = (jobId: string) => {
    const site = { ...getSite('ruv')!, domains: ['127.0.0.1'] };
    const limiter = new DomainRateLimiter(mockRedis(), 0, {});
    return runScrape({
      jobId,
      site,
      urls: [`${base}/rss/frettir`],
      followLinks: false,
      limiter,
      robots: new RobotsChecker(limiter),
      persistence: new Persistence(db),
      log: logger,
    });
  };

  it('throws a retryable error when robots.txt is temporarily unavailable for every start URL', async () => {
    robotsStatus = 503;
    await expect(run('r1')).rejects.toBeInstanceOf(RobotsUnavailableError);
  });

  it('returns (to be flagged) when robots.txt really disallows everything', async () => {
    robotsStatus = 200;
    const stats = await run('r2');
    expect(stats).toMatchObject({ pagesFetched: 0, pagesSkippedByRobots: 1 });
    expect(assessQuality(stats, 0.2)).toMatch(/disallowed by robots/);
  });
});

describe('runScrape per-host timing and shutdown', () => {
  let server: Server;
  let port: number;
  const hits: { host: string; path: string }[] = [];
  const active = new Map<string, number>();
  const maxActive = new Map<string, number>();
  let pg: PGlite;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let jobN = 0;

  beforeAll(async () => {
    pg = new PGlite();
    db = drizzle(pg, { schema });
    await migrate(db, { migrationsFolder });
    server = createServer((req, res) => {
      const host = (req.headers.host ?? '').split(':')[0]!;
      hits.push({ host, path: req.url! });
      if (req.url === '/robots.txt') {
        res.statusCode = 404;
        return res.end();
      }
      active.set(host, (active.get(host) ?? 0) + 1);
      maxActive.set(host, Math.max(maxActive.get(host) ?? 0, active.get(host)!));
      setTimeout(() => {
        active.set(host, active.get(host)! - 1);
        res.setHeader('content-type', 'text/html');
        res.end('<html><body>page</body></html>');
      }, 60);
    });
    await new Promise<void>((r) => server.listen(0, r)); // dual-stack, so "localhost" works via ::1 too
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => {
    server.close();
    await pg.close();
  });

  const capture = () => {
    const lines: string[] = [];
    const rec = (_o: unknown, msg?: string) => void lines.push(msg ?? String(_o));
    return { lines, log: { info: rec, warn: rec, error: rec, debug: () => {} } as never };
  };

  /** Start page on 127.0.0.1 links to `pages` pages on a second in-scope host, localhost. */
  const run = async (o: {
    pages: number;
    intervalMs: number;
    timing: (host: string) => { cap: number; waitBudgetMs: number };
    signal?: AbortSignal;
    limiter?: DomainRateLimiter;
  }) => {
    const jobId = `h${++jobN}`;
    await db.insert(schema.jobs).values({ id: jobId, site: 'ruv', trigger: 'api', urls: [] });
    const base = getSite('ruv')!;
    const site = {
      ...base,
      domains: ['127.0.0.1', 'localhost'],
      parse: () => [],
      crawler: {
        ...base.crawler,
        maxPages: 100, // the registered RÚV module reads a single feed page; these tests crawl several
        discoverLinks: (_b: string, url: string) =>
          url.includes('127.0.0.1') ? Array.from({ length: o.pages }, (_, i) => `http://localhost:${port}/p${i}`) : [],
      },
    };
    const limiter = o.limiter ?? new DomainRateLimiter(mockRedis(), 0, { [`localhost:${port}`]: o.intervalMs });
    const { lines, log } = capture();
    const t0 = Date.now();
    const stats = await runScrape({
      jobId,
      site,
      urls: [`http://127.0.0.1:${port}/start`],
      followLinks: true,
      limiter,
      robots: new RobotsChecker(limiter),
      persistence: new Persistence(db),
      log,
      signal: o.signal,
      hostTiming: (host) => o.timing(host.split(':')[0]!),
    });
    return { stats, lines, elapsed: Date.now() - t0 };
  };

  it('caps in-flight requests per host for discovered hosts too, without failing any', async () => {
    maxActive.clear();
    const { stats, elapsed } = await run({
      pages: 6,
      intervalMs: 80,
      timing: (h) => (h === 'localhost' ? { cap: 1, waitBudgetMs: 10_000 } : { cap: 4, waitBudgetMs: 10_000 }),
    });
    expect(stats).toMatchObject({ pagesFetched: 7, pagesFailed: 0 });
    expect(maxActive.get('localhost')).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(5 * 80);
  });

  it('defers (not fails) requests that cannot get a rate-limit slot within their budget', async () => {
    const { stats, lines } = await run({
      pages: 3,
      intervalMs: 200,
      timing: (h) => (h === 'localhost' ? { cap: 2, waitBudgetMs: 30 } : { cap: 4, waitBudgetMs: 10_000 }),
    });
    expect(stats).toMatchObject({ pagesFetched: 4, pagesFailed: 0 });
    expect(lines.filter((l) => l.includes('request deferred')).length).toBeGreaterThan(0);
  }, 20_000);

  it('throws ShutdownError when aborted while waiting for the robots.txt rate-limit slot, caching nothing', async () => {
    const host = `127.0.0.1:${port}`;
    const limiter = new DomainRateLimiter(mockRedis(), 0, { [host]: 5_000 });
    await limiter.wait(host); // slot taken: the robots.txt fetch must wait ~5s
    const robotsHitsBefore = hits.filter((h) => h.path === '/robots.txt').length;
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('SIGTERM')), 100);
    const t0 = Date.now();
    await expect(
      run({ pages: 1, intervalMs: 0, timing: () => ({ cap: 4, waitBudgetMs: 10_000 }), signal: ac.signal, limiter }),
    ).rejects.toBeInstanceOf(ShutdownError);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(hits.filter((h) => h.path === '/robots.txt').length).toBe(robotsHitsBefore); // never fetched
  });

  it('throws ShutdownError without fetching anything when the signal is already aborted', async () => {
    const before = hits.length;
    const ac = new AbortController();
    ac.abort(new Error('SIGTERM'));
    await expect(
      run({ pages: 1, intervalMs: 0, timing: () => ({ cap: 4, waitBudgetMs: 10_000 }), signal: ac.signal }),
    ).rejects.toBeInstanceOf(ShutdownError);
    expect(hits.length).toBe(before);
  });
});

describe('raw_pages retention', () => {
  let pg: PGlite;
  let p: Persistence;
  const page = (body: string) => ({ jobId: null, site: 's', url: 'https://s.test/p', httpStatus: 200, contentType: 'text/html', body });
  const rows = () => pg.query<{ body: string }>('select body from raw_pages order by fetched_at desc, id desc').then((r) => r.rows);

  beforeAll(async () => {
    pg = new PGlite();
    const db = drizzle(pg, { schema });
    await migrate(db, { migrationsFolder });
    p = new Persistence(db);
  });
  afterAll(() => pg.close());

  it('does not store identical re-fetches, and keeps only the newest N versions', async () => {
    expect(await p.saveRawPage(page('v1'), 3)).toBe(true);
    for (let i = 0; i < 5; i++) expect(await p.saveRawPage(page('v1'), 3)).toBe(false); // hourly, unchanged
    expect(await rows()).toHaveLength(1);

    for (const v of ['v2', 'v3', 'v4', 'v5']) expect(await p.saveRawPage(page(v), 3)).toBe(true);
    expect((await rows()).map((r) => r.body)).toEqual(['v5', 'v4', 'v3']);
  });
});

describe('migration 0001 on a database with existing raw_pages rows', () => {
  it('backfills hashes, collapses duplicates and prunes to 3 versions per URL', async () => {
    const pg = new PGlite();
    const files = readdirSync(migrationsFolder).filter((f) => f.endsWith('.sql')).sort();
    const exec = (f: string) => pg.exec(readFileSync(`${migrationsFolder}/${f}`, 'utf8').replaceAll('--> statement-breakpoint', ''));
    await exec(files[0]!);
    // Pre-fix behaviour: every hourly run inserted another copy.
    await pg.exec(`
      INSERT INTO raw_pages (site, url, body, fetched_at)
      SELECT 's', 'https://s.test/a', 'same', now() - (g || ' hours')::interval FROM generate_series(1, 10) g;
      INSERT INTO raw_pages (site, url, body, fetched_at)
      SELECT 's', 'https://s.test/b', 'v' || g, now() - (g || ' hours')::interval FROM generate_series(1, 6) g;`);
    await exec(files[1]!);
    const { rows } = await pg.query<{ url: string; body: string; body_hash: string }>(
      'select url, body, body_hash from raw_pages order by url, fetched_at desc',
    );
    expect(rows.map((r) => `${r.url.slice(-1)}:${r.body}`)).toEqual(['a:same', 'b:v1', 'b:v2', 'b:v3']);
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.body_hash))).toBe(true);
    await pg.close();
  });
});

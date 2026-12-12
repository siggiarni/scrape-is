import { readFileSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../src/db/schema.js';
import { DomainRateLimiter, RateLimitWaitError, RobotsChecker } from '../src/shared/rate-limit.js';
import { getSite } from '../src/sites/index.js';
import { logger } from '../src/shared/logger.js';
import { Persistence } from '../src/worker/persist.js';
import { crawlTiming, RobotsUnavailableError, runScrape } from '../src/worker/run.js';
import { assessQuality, emptyStats } from '../src/worker/validate.js';

const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

/** In-memory equivalent of the TRY_ACQUIRE Lua script (claim only if free now; never reserve ahead). */
function fakeRedis() {
  const nextAt = new Map<string, number>();
  const acquired: number[] = [];
  return {
    acquired,
    nextAt,
    eval: async (_script: string, _n: number, key: string, interval: number) => {
      const now = Date.now();
      const next = nextAt.get(key) ?? 0;
      if (next > now) return next - now;
      nextAt.set(key, now + Number(interval));
      acquired.push(now);
      return 0;
    },
  };
}

describe('DomainRateLimiter', () => {
  it('spaces requests by the interval', async () => {
    const redis = fakeRedis();
    const limiter = new DomainRateLimiter(redis as never, 100, {});
    await Promise.all([limiter.wait('a.test'), limiter.wait('a.test'), limiter.wait('a.test')]);
    const [a, b, c] = redis.acquired;
    expect(b! - a!).toBeGreaterThanOrEqual(95);
    expect(c! - b!).toBeGreaterThanOrEqual(95);
  });

  it('gives up past its budget without taking (and wasting) a slot', async () => {
    const redis = fakeRedis();
    const limiter = new DomainRateLimiter(redis as never, 300, {});
    await limiter.wait('b.test'); // takes the slot for the next 300ms
    const scheduled = redis.nextAt.get('ratelimit:b.test');
    await expect(limiter.wait('b.test', { budgetMs: 50 })).rejects.toBeInstanceOf(RateLimitWaitError);
    // The abandoned waiter neither took a slot nor pushed the schedule back.
    expect(redis.acquired).toHaveLength(1);
    expect(redis.nextAt.get('ratelimit:b.test')).toBe(scheduled);
    await limiter.wait('b.test');
    expect(redis.acquired[1]! - redis.acquired[0]!).toBeGreaterThanOrEqual(295);
  });

  it('stops waiting on abort', async () => {
    const limiter = new DomainRateLimiter(fakeRedis() as never, 5_000, {});
    await limiter.wait('c.test');
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('shutdown')), 20);
    await expect(limiter.wait('c.test', { signal: ac.signal })).rejects.toThrow('shutdown');
  });

  it('honours a robots Crawl-delay larger than the configured interval', () => {
    const limiter = new DomainRateLimiter(fakeRedis() as never, 2_000, {});
    limiter.setCrawlDelay('d.test', 30_000);
    expect(limiter.intervalFor('d.test')).toBe(30_000);
  });
});

describe('crawlTiming', () => {
  it('keeps default concurrency for the default 2s interval', () => {
    expect(crawlTiming(2_000, 4)).toMatchObject({ concurrency: 4, waitBudgetMs: 60_000, navigationTimeoutSecs: 90 });
  });

  it('serialises a slow host so requests never queue past the navigation timeout', () => {
    const t = crawlTiming(30_000, 8); // Crawl-delay: 30 with 8 configured concurrency
    expect(t.concurrency).toBe(1);
    expect(t.waitBudgetMs).toBeGreaterThanOrEqual(2 * 30_000); // room for another job on the same host
    expect(t.navigationTimeoutSecs * 1000).toBeGreaterThan(t.waitBudgetMs + 29_000); // HTTP still gets ~30s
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
  const limiter = () => new DomainRateLimiter(fakeRedis() as never, 0, {});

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
      { id: 'r1', site: 'example-shop', trigger: 'api', urls: [] },
      { id: 'r2', site: 'example-shop', trigger: 'api', urls: [] },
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
    const site = { ...getSite('example-shop')!, domains: ['127.0.0.1'] };
    const limiter = new DomainRateLimiter(fakeRedis() as never, 0, {});
    return runScrape({
      jobId,
      site,
      urls: [`${base}/catalogue/page-1.html`],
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

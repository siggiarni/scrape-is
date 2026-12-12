import {
  CheerioCrawler,
  Configuration,
  MemoryStorageBackend,
  PlaywrightCrawler,
  RequestQueue,
  type BasicCrawler,
} from 'crawlee';
import type { Logger } from '../shared/logger.js';
import { RateLimitWaitError, type DomainRateLimiter, type RobotsChecker } from '../shared/rate-limit.js';
import { config } from '../shared/config.js';
import type { SiteModule } from '../sites/types.js';
import type { Persistence } from './persist.js';
import { emptyStats, validateItems, type JobStats } from './validate.js';

export interface RunScrapeOptions {
  jobId: string;
  site: SiteModule;
  urls: string[];
  followLinks: boolean;
  limiter: DomainRateLimiter;
  robots: RobotsChecker;
  persistence: Persistence;
  log: Logger;
  /** Aborted on worker shutdown: the crawl stops and the job is retried later. */
  signal?: AbortSignal;
  /** Override per-host timing (tests). Defaults to hostTiming(limiter.intervalFor(host), CRAWLER_MAX_CONCURRENCY). */
  hostTiming?: (host: string) => { cap: number; waitBudgetMs: number };
}

export class ShutdownError extends Error {
  constructor() {
    super('crawl interrupted by worker shutdown');
  }
}

/** robots.txt couldn't be fetched for any start URL (5xx / network error). Temporary: the job should be retried. */
export class RobotsUnavailableError extends Error {
  constructor(origins: string[]) {
    super(`robots.txt unavailable for ${origins.join(', ')}; nothing could be crawled`);
  }
}

/** Upper bound on how long one job's requests to a host queue behind each other for its rate limit. */
const IN_JOB_QUEUE_TARGET_MS = 30_000;
/** Ceiling on any request's rate-limit wait. Crawlee's navigation window is fixed per crawler, so it must cover the largest per-host budget. */
const MAX_WAIT_BUDGET_MS = 120_000;
/** Crawlee's own default navigation budget (the HTTP request itself), on top of any rate-limit wait. */
const BASE_NAVIGATION_SECS = 30;
/** A request deferred this many times (no rate-limit slot within budget) is given up as failed. */
const MAX_DEFERRALS = 20;
/** Bounds on how long a deferred request waits before trying again. */
const MIN_DEFER_MS = 1_000;
const MAX_DEFER_MS = 60_000;

/**
 * Per-host timing, from that host's interval (configured rate or robots Crawl-delay):
 * - `cap`: max in-flight requests to the host within one job, so in-job queueing stays under ~30s
 *   (1 for slow hosts). Enforced by HostScheduler before requests reach Crawlee.
 * - `waitBudgetMs`: how long a request may wait for its slot, with headroom for other jobs/workers on the
 *   same host, capped by the fixed navigation window. If it's exceeded the request is deferred, not failed.
 */
export function hostTiming(intervalMs: number, maxConcurrency: number) {
  const cap =
    intervalMs > 0 ? Math.max(1, Math.min(maxConcurrency, Math.floor(IN_JOB_QUEUE_TARGET_MS / intervalMs))) : maxConcurrency;
  const waitBudgetMs = Math.min(MAX_WAIT_BUDGET_MS, Math.max(60_000, 3 * intervalMs * cap));
  return { cap, waitBudgetMs };
}

export const crawlerTimeouts = {
  navigationTimeoutSecs: BASE_NAVIGATION_SECS + MAX_WAIT_BUDGET_MS / 1000,
  requestHandlerTimeoutSecs: 120 + MAX_WAIT_BUDGET_MS / 1000,
};

interface RequestInput {
  url: string;
  uniqueKey: string;
  userData: { host: string; deferrals: number };
}

/**
 * Feeds URLs to the crawler while keeping each host's in-flight requests within its cap; the rest wait
 * here (not inside Crawlee's timed navigation). Also de-duplicates URLs and enforces the page limit.
 * A slot is released only when its request is finished (handled or failed for good), never on a retry;
 * a deferred request keeps its slot while it waits to be re-added. The crawler runs with keepAlive, and
 * `onIdle` fires once nothing is queued, in flight or waiting on a deferral timer.
 */
export class HostScheduler {
  private readonly pending = new Map<string, string[]>();
  private readonly inFlight = new Map<string, number>();
  private readonly seen = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly capFor: (host: string) => number,
    private readonly maxPages: number,
    private readonly add: (requests: RequestInput[]) => Promise<unknown>,
    private readonly onIdle: () => void = () => {},
  ) {}

  get outstanding(): number {
    let n = 0;
    for (const v of this.inFlight.values()) n += v;
    for (const q of this.pending.values()) n += q.length;
    return n;
  }

  get deferralTimers(): number {
    return this.timers.size;
  }

  async submit(urls: string[]): Promise<void> {
    const touched = new Set<string>();
    for (const raw of urls) {
      const u = new URL(raw);
      u.hash = '';
      const url = u.href;
      if (this.seen.has(url)) continue;
      if (this.seen.size >= this.maxPages) break;
      this.seen.add(url);
      const queue = this.pending.get(u.host) ?? [];
      queue.push(url);
      this.pending.set(u.host, queue);
      touched.add(u.host);
    }
    for (const host of touched) await this.pump(host);
  }

  /** The request for `host` is finished: free its slot and start the next queued URL for that host. */
  async release(host: string): Promise<void> {
    this.inFlight.set(host, Math.max(0, (this.inFlight.get(host) ?? 0) - 1));
    await this.pump(host);
    this.checkIdle();
  }

  /** Re-add a deferred request after `delayMs`; it keeps its host slot meanwhile. */
  defer(url: string, host: string, deferrals: number, delayMs: number): void {
    const t = setTimeout(() => {
      // Stays in `timers` until the add has landed, so the watchdog never sees an empty queue in between.
      this.add([{ url, uniqueKey: `${url}#deferred-${deferrals}`, userData: { host, deferrals } }])
        .then(
          () => this.timers.delete(t),
          () => {
            this.timers.delete(t);
            return this.release(host);
          },
        )
        .catch(() => {});
    }, delayMs);
    this.timers.add(t);
  }

  /** Drop pending deferrals (shutdown). */
  cancelTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private checkIdle(): void {
    if (this.outstanding === 0 && this.timers.size === 0) this.onIdle();
  }

  inFlightFor(host: string): number {
    return this.inFlight.get(host) ?? 0;
  }

  private async pump(host: string): Promise<void> {
    const queue = this.pending.get(host) ?? [];
    const batch: RequestInput[] = [];
    while (queue.length > 0 && this.inFlightFor(host) < this.capFor(host)) {
      const url = queue.shift()!;
      this.inFlight.set(host, this.inFlightFor(host) + 1);
      batch.push({ url, uniqueKey: url, userData: { host, deferrals: 0 } });
    }
    if (batch.length > 0) await this.add(batch);
  }
}

/**
 * Crawl a site's URLs with Cheerio (default) or Playwright, validate what the site parser extracts,
 * persist raw pages and items, and return per-job stats.
 *
 * Every request goes through robots.txt (checked before enqueueing) and the shared per-domain rate limiter.
 */
export async function runScrape(opts: RunScrapeOptions): Promise<JobStats> {
  const { jobId, site, limiter, robots, persistence, log, signal } = opts;
  const stats = emptyStats();
  const maxPages = site.crawler.maxPages ?? config.MAX_PAGES_PER_JOB;
  const throwIfAborted = () => {
    if (signal?.aborted) throw new ShutdownError();
  };
  const timingFor = opts.hostTiming ?? ((host: string) => hostTiming(limiter.intervalFor(host), config.CRAWLER_MAX_CONCURRENCY));

  // Isolated, in-memory storage per job: concurrent jobs never share a request queue, and Crawlee's
  // internal state (statistics, session pool) is never written to disk. Postgres is the source of truth.
  // The storage backend must be passed explicitly; otherwise Crawlee falls back to the global filesystem backend.
  const configuration = new Configuration({ persistStorage: false, purgeOnStart: true });
  const storageBackend = new MemoryStorageBackend({});
  const requestQueue = await RequestQueue.open(`job-${jobId.replace(/[^a-zA-Z0-9-]/g, '-')}`, { configuration, storageBackend });

  const inScope = (url: string) => {
    try {
      const host = new URL(url).hostname;
      return site.domains.some((d) => host === d || host.endsWith(`.${d}`));
    } catch {
      return false;
    }
  };

  /** Robots-checks URLs (loading each new host's robots.txt, and so its Crawl-delay). Honours the abort signal. */
  const allowed = async (urls: string[]): Promise<string[]> => {
    const out: string[] = [];
    for (const url of urls) {
      if (!inScope(url)) continue;
      const verdict = await robots.check(url, signal);
      if (verdict === 'allow') out.push(url);
      else if (verdict === 'disallow') {
        stats.pagesSkippedByRobots++;
        log.info({ url }, 'skipped: disallowed by robots.txt');
      } else {
        stats.pagesSkippedRobotsUnavailable++;
        log.warn({ url }, 'skipped: robots.txt temporarily unavailable');
      }
    }
    return out;
  };

  let crawler: BasicCrawler<any> | undefined;
  const scheduler = new HostScheduler(
    (host) => timingFor(host).cap,
    maxPages,
    (reqs) => crawler!.addRequests(reqs),
    () => crawler?.stop('all requests finished'),
  );

  const handlePage = async (url: string, body: string, httpStatus: number | undefined, contentType?: string) => {
    stats.pagesFetched++;
    if (config.STORE_RAW_HTML) {
      await persistence.saveRawPage({ jobId, site: site.name, url, httpStatus, contentType, body }, config.RAW_PAGES_KEEP);
    }

    const raw = site.parse(body, url);
    const { valid, invalid } = validateItems(raw, site.schema);
    stats.itemsExtracted += raw.length;
    stats.itemsValid += valid.length;
    stats.itemsInvalid += invalid.length;
    if (raw.length === 0) log.warn({ url }, 'page yielded no items');
    if (invalid.length > 0) {
      log.warn({ url, invalid: invalid.length, sample: invalid.slice(0, 3) }, 'items failed validation');
    }

    const { new: added, changed } = await persistence.upsertItems(site.name, valid, jobId);
    stats.itemsNew += added;
    stats.itemsChanged += changed;

    if (opts.followLinks && site.crawler.discoverLinks) {
      // allowed() loads robots.txt for new hosts first, so their Crawl-delay is known when their cap is computed.
      await scheduler.submit(await allowed(site.crawler.discoverLinks(body, url)));
    }
    log.debug({ url, items: valid.length }, 'page processed');
  };

  type Req = { url: string; headers?: Record<string, string>; skipNavigation?: boolean; userData: Record<string, any> };

  const rateLimitHook = async ({ request }: { request: Req }) => {
    throwIfAborted();
    const host = new URL(request.url).host;
    const { waitBudgetMs } = timingFor(host);
    try {
      await limiter.wait(host, { budgetMs: waitBudgetMs, signal });
    } catch (err) {
      if (!(err instanceof RateLimitWaitError)) throw err;
      // No slot within budget (other jobs/workers on this host, or a huge Crawl-delay): defer instead of
      // failing. Try again once the expected wait should fit the budget.
      request.userData.defer = true;
      request.userData.deferMs = Math.min(MAX_DEFER_MS, Math.max(MIN_DEFER_MS, err.estimateMs - waitBudgetMs / 2));
      request.skipNavigation = true;
      return;
    }
    request.headers = { ...request.headers, 'user-agent': config.USER_AGENT };
  };

  /** Shared request handling for both renderers. `read` is only called for requests that were actually fetched. */
  const onRequest = async (request: Req & { loadedUrl?: string }, read: () => Promise<[string, number | undefined, string]>) => {
    const { host, deferrals = 0 } = request.userData as { host: string; deferrals?: number };
    if (request.userData.defer) {
      if (deferrals + 1 > MAX_DEFERRALS) {
        stats.pagesFailed++;
        log.error({ url: request.url, deferrals }, 'no rate-limit slot after repeated deferrals; giving up on page');
        await scheduler.release(host);
      } else {
        const delayMs = request.userData.deferMs as number;
        log.info({ url: request.url, deferrals: deferrals + 1, delayMs }, 'rate-limit slot not available in time; request deferred');
        scheduler.defer(request.url, host, deferrals + 1, delayMs);
      }
      return;
    }
    const [body, status, contentType] = await read();
    await handlePage(request.loadedUrl ?? request.url, body, status, contentType);
    await scheduler.release(host);
  };

  const common = {
    requestManager: requestQueue,
    configuration,
    storageBackend,
    id: `job-${jobId.replace(/[^a-zA-Z0-9-]/g, '-')}`,
    // Page limit and per-host concurrency are enforced by HostScheduler; this is the job-wide ceiling.
    maxConcurrency: config.CRAWLER_MAX_CONCURRENCY,
    maxRequestRetries: 2,
    // Deferred requests are re-added from timers, so the queue can be briefly empty mid-crawl;
    // HostScheduler.onIdle stops the crawler when everything is really done.
    keepAlive: true,
    ...crawlerTimeouts,
    failedRequestHandler: async ({ request }: { request: { url: string; errorMessages: string[]; userData: Record<string, any> } }) => {
      stats.pagesFailed++;
      log.error({ url: request.url, errors: request.errorMessages.slice(-1) }, 'request failed after retries');
      await scheduler.release(request.userData.host);
    },
  };

  const onAbort = () => {
    scheduler.cancelTimers();
    crawler?.stop('worker shutting down');
  };
  // Safety net for keepAlive: if Crawlee's queue is finished and no deferral is pending, nothing more can
  // arrive. Stop even if the scheduler's counts say otherwise (a missed release would otherwise hang the job).
  const watchdog = setInterval(async () => {
    if (!crawler || scheduler.deferralTimers > 0) return;
    const { status } = await requestQueue.checkReadiness().catch(() => ({ status: 'unknown' }));
    if (status !== 'finished') return;
    if (scheduler.outstanding > 0) log.error({ outstanding: scheduler.outstanding }, 'scheduler out of sync; stopping crawl');
    crawler.stop('request queue finished');
  }, 5_000);
  watchdog.unref();

  try {
    // A (re)started job always re-checks origins whose robots.txt was unavailable last time.
    for (const url of opts.urls) {
      try {
        robots.forgetUnavailable(new URL(url).origin);
      } catch {
        /* invalid URLs are dropped by inScope() */
      }
    }

    let start: string[];
    try {
      start = await allowed(opts.urls);
    } catch (err) {
      throwIfAborted(); // shutdown while fetching robots.txt / waiting for its rate-limit slot
      throw err;
    }
    if (start.length === 0) {
      throwIfAborted();
      if (stats.pagesSkippedRobotsUnavailable > 0) {
        const origins = [...new Set(opts.urls.filter(inScope).map((u) => new URL(u).origin))];
        throw new RobotsUnavailableError(origins); // retried by BullMQ
      }
      log.warn({ urls: opts.urls }, 'no crawlable start URLs (out of scope or disallowed by robots.txt)');
      return stats; // flagged by assessQuality
    }

    throwIfAborted();
    crawler =
      site.crawler.renderer === 'playwright'
        ? new PlaywrightCrawler({
            ...common,
            headless: true,
            // A custom userAgent also disables Crawlee's fingerprint injection: we want to be identifiable.
            launchContext: { userAgent: config.USER_AGENT },
            preNavigationHooks: [rateLimitHook],
            async requestHandler(ctx) {
              await onRequest(ctx.request as Req, async () => [await ctx.page.content(), ctx.response?.status(), 'text/html']);
            },
          })
        : new CheerioCrawler({
            ...common,
            additionalMimeTypes: site.crawler.additionalMimeTypes ?? [],
            preNavigationHooks: [rateLimitHook],
            async requestHandler(ctx) {
              // Context members are read lazily: on a deferred (skipNavigation) request they don't exist.
              await onRequest(ctx.request as Req, async () => [String(ctx.body), ctx.response.status, ctx.contentType.type]);
            },
          });

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort(); // aborted before the listener existed: 'abort' won't fire again
    throwIfAborted();
    await scheduler.submit(start);
    await crawler.run();
  } finally {
    clearInterval(watchdog);
    scheduler.cancelTimers();
    signal?.removeEventListener('abort', onAbort);
    await crawler?.teardown().catch(() => {});
    await requestQueue.drop().catch(() => {});
  }

  throwIfAborted();
  return stats;
}

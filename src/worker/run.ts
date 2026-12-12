import {
  CheerioCrawler,
  Configuration,
  MemoryStorageBackend,
  PlaywrightCrawler,
  RequestQueue,
  type BasicCrawler,
} from 'crawlee';
import type { Logger } from '../shared/logger.js';
import type { DomainRateLimiter, RobotsChecker } from '../shared/rate-limit.js';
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

/** Upper bound on how long requests in one job queue behind each other for the domain's rate limit. */
const IN_JOB_QUEUE_TARGET_MS = 30_000;
/** Crawlee's own default navigation budget (the HTTP request itself), on top of any rate-limit wait. */
const BASE_NAVIGATION_SECS = 30;

/**
 * Size per-job concurrency and timeouts from the slowest host's interval (configured rate or robots
 * Crawl-delay). preNavigationHooks run inside Crawlee's navigation timeout, so the rate-limit wait must
 * fit in that budget: concurrency is capped so in-job queueing stays under ~30s (1 for slow hosts), and the
 * navigation timeout is extended by the wait budget. The limiter never reserves a slot it then abandons.
 */
export function crawlTiming(intervalMs: number, maxConcurrency: number) {
  const concurrency =
    intervalMs > 0 ? Math.max(1, Math.min(maxConcurrency, Math.floor(IN_JOB_QUEUE_TARGET_MS / intervalMs))) : maxConcurrency;
  // Enough for every in-job peer to go first, with headroom for other jobs/workers hitting the same domain.
  const waitBudgetMs = Math.max(60_000, 3 * intervalMs * concurrency);
  return {
    concurrency,
    waitBudgetMs,
    navigationTimeoutSecs: BASE_NAVIGATION_SECS + Math.ceil(waitBudgetMs / 1000),
    requestHandlerTimeoutSecs: 120 + Math.ceil(waitBudgetMs / 1000),
  };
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

  const allowed = async (urls: string[]): Promise<string[]> => {
    const out: string[] = [];
    for (const url of urls) {
      if (!inScope(url)) continue;
      const verdict = await robots.check(url);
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
      const next = await allowed(site.crawler.discoverLinks(body, url));
      if (next.length) await crawler.addRequests(next);
    }
    log.debug({ url, items: valid.length }, 'page processed');
  };

  // A (re)started job always re-checks origins whose robots.txt was unavailable last time.
  for (const url of opts.urls) {
    try {
      robots.forgetUnavailable(new URL(url).origin);
    } catch {
      /* invalid URLs are dropped by inScope() */
    }
  }

  // Check start URLs first: this also loads robots.txt, so any Crawl-delay is known before sizing the crawler.
  const start = await allowed(opts.urls);
  if (start.length === 0) {
    await requestQueue.drop().catch(() => {});
    if (stats.pagesSkippedRobotsUnavailable > 0) {
      const origins = [...new Set(opts.urls.filter(inScope).map((u) => new URL(u).origin))];
      throw new RobotsUnavailableError(origins); // retried by BullMQ
    }
    log.warn({ urls: opts.urls }, 'no crawlable start URLs (out of scope or disallowed by robots.txt)');
    return stats; // flagged by assessQuality
  }

  const intervalMs = Math.max(...start.map((u) => limiter.intervalFor(new URL(u).host)));
  const timing = crawlTiming(intervalMs, config.CRAWLER_MAX_CONCURRENCY);
  log.debug({ intervalMs, ...timing }, 'crawl timing');

  const rateLimitHook = async ({ request }: { request: { url: string; headers?: Record<string, string> } }) => {
    if (signal?.aborted) throw new ShutdownError();
    // Gives up (and the request is retried by Crawlee) rather than taking a slot after the navigation budget.
    await limiter.wait(new URL(request.url).host, { budgetMs: timing.waitBudgetMs, signal });
    request.headers = { ...request.headers, 'user-agent': config.USER_AGENT };
  };

  const common = {
    requestManager: requestQueue,
    configuration,
    storageBackend,
    id: `job-${jobId.replace(/[^a-zA-Z0-9-]/g, '-')}`,
    maxRequestsPerCrawl: maxPages,
    maxConcurrency: timing.concurrency,
    maxRequestRetries: 2,
    navigationTimeoutSecs: timing.navigationTimeoutSecs,
    requestHandlerTimeoutSecs: timing.requestHandlerTimeoutSecs,
    failedRequestHandler: async ({ request }: { request: { url: string; errorMessages: string[] } }) => {
      stats.pagesFailed++;
      log.error({ url: request.url, errors: request.errorMessages.slice(-1) }, 'request failed after retries');
    },
  };

  const crawler: BasicCrawler<any> =
    site.crawler.renderer === 'playwright'
      ? new PlaywrightCrawler({
          ...common,
          headless: true,
          // A custom userAgent also disables Crawlee's fingerprint injection: we want to be identifiable.
          launchContext: { userAgent: config.USER_AGENT },
          preNavigationHooks: [rateLimitHook],
          async requestHandler({ request, page, response }) {
            await handlePage(request.loadedUrl ?? request.url, await page.content(), response?.status(), 'text/html');
          },
        })
      : new CheerioCrawler({
          ...common,
          additionalMimeTypes: site.crawler.additionalMimeTypes ?? [],
          preNavigationHooks: [rateLimitHook],
          async requestHandler({ request, body, response, contentType }) {
            await handlePage(request.loadedUrl ?? request.url, String(body), response.status, contentType.type);
          },
        });

  const onAbort = () => crawler.stop('worker shutting down');
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await crawler.run(start);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await crawler.teardown().catch(() => {});
    await requestQueue.drop().catch(() => {});
  }

  if (signal?.aborted) throw new ShutdownError();
  return stats;
}

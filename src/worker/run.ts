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
      if (await robots.isAllowed(url)) out.push(url);
      else {
        stats.pagesSkippedByRobots++;
        log.info({ url }, 'skipped: disallowed by robots.txt');
      }
    }
    return out;
  };

  const handlePage = async (url: string, body: string, httpStatus: number | undefined, contentType?: string) => {
    stats.pagesFetched++;
    if (config.STORE_RAW_HTML) {
      await persistence.saveRawPage({ jobId, site: site.name, url, httpStatus, contentType, body });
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

  const rateLimitHook = async ({ request }: { request: { url: string; headers?: Record<string, string> } }) => {
    if (signal?.aborted) throw new ShutdownError();
    await limiter.wait(new URL(request.url).host);
    request.headers = { ...request.headers, 'user-agent': config.USER_AGENT };
  };

  const common = {
    requestManager: requestQueue,
    configuration,
    storageBackend,
    id: `job-${jobId.replace(/[^a-zA-Z0-9-]/g, '-')}`,
    maxRequestsPerCrawl: maxPages,
    maxConcurrency: config.CRAWLER_MAX_CONCURRENCY,
    maxRequestRetries: 2,
    requestHandlerTimeoutSecs: 120,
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
    const start = await allowed(opts.urls);
    if (start.length === 0) {
      log.warn({ urls: opts.urls }, 'no crawlable start URLs (out of scope or disallowed by robots.txt)');
      return stats;
    }
    await crawler.run(start);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await crawler.teardown().catch(() => {});
    await requestQueue.drop().catch(() => {});
  }

  if (signal?.aborted) throw new ShutdownError();
  return stats;
}

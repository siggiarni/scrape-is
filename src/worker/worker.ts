import { UnrecoverableError, Worker, type Job } from 'bullmq';
import { closeDb, db } from '../db/client.js';
import { closeRedis, createRedis, redis } from '../queue/connection.js';
import { SCRAPE_QUEUE, ScrapeJobDataSchema, scrapeQueue, type ScrapeJobData, type ScrapeJobResult } from '../queue/queues.js';
import { config } from '../shared/config.js';
import { logger } from '../shared/logger.js';
import { withTimeout } from '../shared/timeout.js';
import { DomainRateLimiter, RobotsChecker } from '../shared/rate-limit.js';
import { getSite } from '../sites/index.js';
import { Persistence } from './persist.js';
import { runScrape } from './run.js';
import { syncSchedules } from './scheduler.js';
import { assessQuality } from './validate.js';

const log = logger.child({ role: 'worker' });
const persistence = new Persistence(db);
const limiter = new DomainRateLimiter(redis);
const robots = new RobotsChecker(limiter);
const shutdown = new AbortController();

async function processScrape(job: Job<ScrapeJobData, ScrapeJobResult>): Promise<ScrapeJobResult> {
  const data = ScrapeJobDataSchema.parse(job.data);
  const site = getSite(data.site);
  if (!site) throw new UnrecoverableError(`unknown site "${data.site}"`);

  const jobId = job.id!;
  const jobLog = log.child({ jobId, site: site.name, attempt: job.attemptsMade + 1 });
  const urls = data.urls ?? site.crawler.startUrls;

  // Scheduled jobs are created by BullMQ, not the API, so they may not have a row yet.
  await persistence.ensureJob({ id: jobId, site: site.name, trigger: data.trigger, urls });
  await persistence.markRunning(jobId, job.attemptsMade + 1);
  jobLog.info({ urls: urls.length, renderer: site.crawler.renderer }, 'scrape started');

  const stats = await runScrape({
    jobId,
    site,
    urls,
    followLinks: data.followLinks ?? !data.urls,
    limiter,
    robots,
    persistence,
    log: jobLog,
    signal: shutdown.signal,
  });

  if (stats.pagesFetched === 0 && stats.pagesFailed > 0) {
    throw new Error(`all ${stats.pagesFailed} page(s) failed to load`); // retried by BullMQ
  }

  const flagReason = assessQuality(stats, config.MALFORMED_THRESHOLD);
  if (flagReason) jobLog.warn({ stats, flagReason }, 'scrape flagged: results look broken, check the site parser');

  const result = { flagged: flagReason !== null, flagReason, stats: { ...stats } };
  await persistence.markFinished(jobId, result);
  jobLog.info({ stats }, 'scrape completed');
  return result;
}

const workerConnection = createRedis('worker');
const worker = new Worker<ScrapeJobData, ScrapeJobResult>(SCRAPE_QUEUE, processScrape, {
  connection: workerConnection,
  concurrency: config.WORKER_CONCURRENCY,
  autorun: false,
});

worker.on('failed', (job, err) => {
  if (!job?.id) return;
  const final = err instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1);
  log.error({ jobId: job.id, err, attemptsMade: job.attemptsMade, final }, 'scrape job failed');
  persistence.markFailed(job.id, err.message, final).catch((e) => log.error({ err: e }, 'could not record job failure'));
});
worker.on('error', (err) => log.error({ err }, 'worker error'));

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'shutting down: interrupting active crawls, they will be retried');

  const forceTimer = setTimeout(() => {
    log.error('graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, config.SHUTDOWN_TIMEOUT_MS + 5_000);
  forceTimer.unref();

  // Stop pulling new jobs, abort running crawls (they throw ShutdownError → job is retried), then wait.
  const closing = worker.close();
  shutdown.abort();
  const timedOut = await Promise.race([
    closing.then(() => false),
    new Promise<boolean>((r) => setTimeout(() => r(true), config.SHUTDOWN_TIMEOUT_MS).unref()),
  ]);
  if (timedOut) {
    log.warn('active jobs did not finish in time; forcing close (their locks will expire and they will be retried)');
    await worker.close(true);
  }

  await withTimeout(scrapeQueue.close(), 3_000, 'queue close').catch(() => {});
  await closeRedis(workerConnection);
  await closeRedis(redis);
  await closeDb();
  log.info('worker stopped');
  process.exit(0);
}

process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));

await syncSchedules(scrapeQueue, log);
log.info({ concurrency: config.WORKER_CONCURRENCY }, 'worker started');
void worker.run();

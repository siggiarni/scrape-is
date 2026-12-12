import { DelayedError, UnrecoverableError, Worker, type Job } from 'bullmq';
import { closeDb, db } from '../db/client.js';
import { closeRedis, createRedis, retryUntilReady } from '../queue/connection.js';
import { createScrapeQueue, SCRAPE_QUEUE, ScrapeJobDataSchema, type ScrapeJobData, type ScrapeJobResult } from '../queue/queues.js';
import { config } from '../shared/config.js';
import { logger } from '../shared/logger.js';
import { withTimeout } from '../shared/timeout.js';
import { DomainRateLimiter, RobotsChecker } from '../shared/rate-limit.js';
import { getSite } from '../sites/index.js';
import { Persistence } from './persist.js';
import { runScrape, ShutdownError } from './run.js';
import { syncSchedules } from './scheduler.js';
import { assessQuality } from './validate.js';

const log = logger.child({ role: 'worker' });
/** Non-blocking commands (rate limiter, schedulers). The BullMQ Worker gets its own blocking connection below. */
const redis = createRedis('worker-commands', 'worker');
const scrapeQueue = createScrapeQueue(redis);
const persistence = new Persistence(db);
const limiter = new DomainRateLimiter(redis);
const robots = new RobotsChecker(limiter);
const shutdown = new AbortController();

async function processScrape(job: Job<ScrapeJobData, ScrapeJobResult>, token?: string): Promise<ScrapeJobResult> {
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

  let stats;
  try {
    stats = await runScrape({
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
  } catch (err) {
    if (err instanceof ShutdownError) {
      // A deploy/restart is not the job's fault: put it back without consuming an attempt
      // (moveToDelayed skips the attempt counter), so it can't be failed permanently by routine restarts.
      await job.moveToDelayed(Date.now() + 5_000, token);
      await persistence.requeue(jobId, 'interrupted by worker shutdown; rescheduled');
      jobLog.info('crawl interrupted by shutdown; job rescheduled without using an attempt');
      throw new DelayedError();
    }
    throw err;
  }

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

const workerConnection = createRedis('worker', 'blocking');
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
// BullMQ emits this on every reconnect attempt while Redis is down; log at most every 30s.
let lastWorkerError = 0;
worker.on('error', (err) => {
  if (Date.now() - lastWorkerError < 30_000) return;
  lastWorkerError = Date.now();
  log.error({ err }, 'worker error');
});

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'shutting down: interrupting active crawls, they will be rescheduled');

  const forceTimer = setTimeout(() => {
    log.error('graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, config.SHUTDOWN_TIMEOUT_MS + 5_000);
  forceTimer.unref();

  // Stop pulling new jobs, abort running crawls (ShutdownError → job is moved back to delayed without
  // using an attempt), then wait.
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

// The worker may start before Redis (compose, platform restarts). Wait for it instead of crashing; each
// attempt is time-boxed because BullMQ can otherwise wait indefinitely for the connection to become ready.
try {
  await retryUntilReady('sync job schedulers', () => withTimeout(syncSchedules(scrapeQueue, log), 5_000, 'scheduler sync'), {
    log,
    signal: shutdown.signal,
  });
} catch (err) {
  if (!shutdown.signal.aborted) throw err;
}
if (!shutdown.signal.aborted) {
  log.info({ concurrency: config.WORKER_CONCURRENCY }, 'worker started');
  void worker.run();
}

import type { Queue } from 'bullmq';
import { config } from '../shared/config.js';
import type { Logger } from '../shared/logger.js';
import { sites } from '../sites/index.js';
import type { ScrapeJobData, ScrapeJobResult } from '../queue/queues.js';

const schedulerId = (site: string) => `site:${site}`;

/**
 * Register one repeatable job per site (idempotent: safe to run on every worker start, from many workers).
 * Removes schedulers for sites that no longer exist, or all of them when scheduling is disabled.
 */
export async function syncSchedules(queue: Queue<ScrapeJobData, ScrapeJobResult>, log: Logger): Promise<void> {
  const wanted = new Set(config.SCHEDULE_ENABLED ? Object.keys(sites).map(schedulerId) : []);

  for (const existing of await queue.getJobSchedulers()) {
    if (existing.key && !wanted.has(existing.key)) {
      await queue.removeJobScheduler(existing.key);
      log.info({ scheduler: existing.key }, 'removed stale job scheduler');
    }
  }

  for (const name of Object.keys(sites)) {
    if (!wanted.has(schedulerId(name))) continue;
    await queue.upsertJobScheduler(
      schedulerId(name),
      { pattern: config.SCRAPE_CRON, tz: 'UTC' },
      { name: 'scrape', data: { site: name, trigger: 'schedule' } },
    );
  }
  log.info({ sites: [...wanted], cron: config.SCRAPE_CRON, enabled: config.SCHEDULE_ENABLED }, 'job schedulers synced');
}

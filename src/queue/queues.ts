import { Queue } from 'bullmq';
import { z } from 'zod';
import { config } from '../shared/config.js';
import type { Redis } from 'ioredis';

export const SCRAPE_QUEUE = 'scrape';

export const ScrapeJobDataSchema = z.object({
  site: z.string(),
  /** Explicit URLs; when omitted the site's startUrls are used and pagination is followed. */
  urls: z.array(z.string().url()).optional(),
  /** Follow links returned by the site's discoverLinks(). Defaults to true for target jobs, false for url jobs. */
  followLinks: z.boolean().optional(),
  trigger: z.enum(['api', 'schedule']),
});
export type ScrapeJobData = z.infer<typeof ScrapeJobDataSchema>;

export interface ScrapeJobResult {
  flagged: boolean;
  flagReason: string | null;
  stats: Record<string, number>;
}

export type ScrapeQueue = Queue<ScrapeJobData, ScrapeJobResult>;

/** Each process creates its own queue on a connection suited to it (see connection.ts profiles). */
export function createScrapeQueue(connection: Redis): ScrapeQueue {
  return new Queue<ScrapeJobData, ScrapeJobResult>(SCRAPE_QUEUE, {
    connection,
    defaultJobOptions: {
      attempts: config.JOB_ATTEMPTS,
      backoff: { type: 'exponential', delay: 30_000 },
      removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
      removeOnFail: { age: 30 * 24 * 3600 },
    },
  });
}

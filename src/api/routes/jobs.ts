import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { jobs } from '../../db/schema.js';
import { getSite, siteForUrl, sites, type SiteModule } from '../../sites/index.js';
import { withTimeout } from '../../shared/timeout.js';
import type { ApiDeps } from '../server.js';

const CreateJobBody = z.union([
  z.object({ target: z.string().min(1) }).strict(),
  z
    .object({
      urls: z.array(z.string().url()).min(1).max(500),
      followLinks: z.boolean().optional(),
    })
    .strict(),
]);

const IdempotencyHeaders = z.object({
  'idempotency-key': z.string().min(1).max(200).optional(),
});

/**
 * Job id for a request. With an idempotency key it is derived deterministically (per site, since one request can
 * create a job per site), so a retried request maps to the same BullMQ jobId and BullMQ ignores the duplicate add.
 * Formatted as a UUID-shaped hex string: BullMQ rejects custom ids containing ':'.
 */
export function jobIdFor(siteName: string, idempotencyKey?: string): string {
  if (!idempotencyKey) return randomUUID();
  const h = createHash('sha256').update(`${idempotencyKey}\n${siteName}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const QUEUE_STATE_TO_STATUS: Record<string, 'queued' | 'running' | 'completed' | 'failed'> = {
  active: 'running',
  completed: 'completed',
  failed: 'failed',
};

const QUEUE_LOOKUP_TIMEOUT_MS = 2_000;

export const jobRoutes: FastifyPluginAsyncZod<ApiDeps> = async (app, deps) => {
  const getQueueJob = (id: string) =>
    withTimeout(deps.queue.getJob(id), QUEUE_LOOKUP_TIMEOUT_MS, 'queue lookup').catch(() => undefined);

  app.post('/jobs', { schema: { body: CreateJobBody, headers: IdempotencyHeaders } }, async (req, reply) => {
    const body = req.body;
    const idempotencyKey = req.headers['idempotency-key'];
    const groups = new Map<SiteModule, string[] | undefined>();

    if ('target' in body) {
      const site = getSite(body.target);
      if (!site) {
        return reply.status(400).send({ error: 'Bad Request', message: `unknown target "${body.target}"`, targets: Object.keys(sites) });
      }
      groups.set(site, undefined);
    } else {
      const unknown: string[] = [];
      for (const url of body.urls) {
        const site = siteForUrl(url);
        if (!site) unknown.push(url);
        else groups.set(site, [...(groups.get(site) ?? []), url]);
      }
      if (unknown.length) {
        return reply.status(400).send({ error: 'Bad Request', message: 'no site module handles these URLs', urls: unknown });
      }
    }

    // One job per site, so each job's data-quality flag is meaningful for a single parser.
    // Enqueue first, then record the row: a failed enqueue never leaves a "queued" row that nothing will run.
    // If the row insert fails (or loses a race with a fast worker), the worker's ensureJob() creates it.
    const created = [];
    const failed = [];
    for (const [site, urls] of groups) {
      const id = jobIdFor(site.name, idempotencyKey);
      try {
        await withTimeout(
          deps.queue.add(
            'scrape',
            { site: site.name, urls, trigger: 'api', followLinks: 'urls' in body ? body.followLinks : undefined },
            { jobId: id },
          ),
          deps.enqueueTimeoutMs ?? 5_000,
          'enqueue',
        );
      } catch (err) {
        // A timeout doesn't cancel queue.add: the job may have landed anyway. Check before reporting failure.
        if (!(await getQueueJob(id))) {
          req.log.error({ err, site: site.name, jobId: id }, 'enqueue failed');
          // The id is returned so a client can check GET /jobs/:id later: a slow add may still land after this.
          failed.push({ site: site.name, id, error: 'queue unavailable' });
          continue;
        }
        req.log.warn({ err, jobId: id }, 'enqueue reported an error but the job exists; treating as enqueued');
      }

      const row = { id, site: site.name, trigger: 'api' as const, urls: urls ?? site.crawler.startUrls };
      const insert = () => deps.db.insert(jobs).values(row).onConflictDoNothing();
      try {
        await insert().catch(async () => {
          await new Promise((r) => setTimeout(r, 100));
          await insert(); // one retry; GET /jobs/:id falls back to the queue if this fails too
        });
      } catch (err) {
        req.log.warn({ err, jobId: id }, 'job enqueued but row insert failed; the worker will create it');
      }
      created.push({ id, site: site.name, status: 'queued', href: `/jobs/${id}` });
    }

    if (created.length === 0) {
      return reply.status(503).send({ error: 'Service Unavailable', message: 'could not enqueue job(s)', failed });
    }
    // Partial success (multi-site request): report what was queued and what wasn't, so clients don't blindly retry all.
    return reply.status(202).send(failed.length ? { jobs: created, failed } : { jobs: created });
  });

  app.get('/jobs/:id', { schema: { params: z.object({ id: z.string().min(1).max(200) }) } }, async (req, reply) => {
    const [row] = await deps.db.select().from(jobs).where(eq(jobs.id, req.params.id)).limit(1);
    const qJob = await getQueueJob(req.params.id);
    const queue = qJob
      ? {
          state: await withTimeout(qJob.getState(), QUEUE_LOOKUP_TIMEOUT_MS, 'job state').catch(() => 'unknown'),
          attemptsMade: qJob.attemptsMade,
          failedReason: qJob.failedReason || null,
          processedOn: qJob.processedOn ? new Date(qJob.processedOn) : null,
        }
      : null; // removed from Redis after retention (or Redis unavailable); the DB row is the durable record

    if (row) return { ...row, queue };
    if (!qJob || !queue) return reply.status(404).send({ error: 'Not Found', message: 'job not found' });

    // Enqueued, but its row hasn't been written yet (insert failed; the worker's ensureJob will create it).
    const data = qJob.data;
    return {
      id: req.params.id,
      site: data.site,
      trigger: data.trigger,
      urls: data.urls ?? getSite(data.site)?.crawler.startUrls ?? [],
      status: QUEUE_STATE_TO_STATUS[queue.state] ?? 'queued',
      attempts: qJob.attemptsMade,
      flagged: false,
      flagReason: null,
      stats: null,
      error: null,
      createdAt: new Date(qJob.timestamp),
      startedAt: qJob.processedOn ? new Date(qJob.processedOn) : null,
      finishedAt: qJob.finishedOn ? new Date(qJob.finishedOn) : null,
      queue,
    };
  });
};

import { randomUUID } from 'node:crypto';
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

export const jobRoutes: FastifyPluginAsyncZod<ApiDeps> = async (app, deps) => {
  app.post('/jobs', { schema: { body: CreateJobBody } }, async (req, reply) => {
    const body = req.body;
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
      const id = randomUUID();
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
        req.log.error({ err, site: site.name }, 'enqueue failed');
        failed.push({ site: site.name, error: 'queue unavailable' });
        continue;
      }
      try {
        await deps.db
          .insert(jobs)
          .values({ id, site: site.name, trigger: 'api', urls: urls ?? site.crawler.startUrls })
          .onConflictDoNothing();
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
    if (!row) return reply.status(404).send({ error: 'Not Found', message: 'job not found' });

    const qJob = await deps.queue.getJob(row.id);
    return {
      ...row,
      queue: qJob
        ? {
            state: await qJob.getState(),
            attemptsMade: qJob.attemptsMade,
            failedReason: qJob.failedReason || null,
            processedOn: qJob.processedOn ? new Date(qJob.processedOn) : null,
          }
        : null, // removed from Redis after retention; the DB row is the durable record
    };
  });
};

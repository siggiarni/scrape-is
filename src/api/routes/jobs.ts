import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { jobs } from '../../db/schema.js';
import { getSite, siteForUrl, sites, type SiteModule } from '../../sites/index.js';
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
    const created = [];
    for (const [site, urls] of groups) {
      const id = randomUUID();
      await deps.db.insert(jobs).values({ id, site: site.name, trigger: 'api', urls: urls ?? site.crawler.startUrls });
      await deps.queue.add(
        'scrape',
        { site: site.name, urls, trigger: 'api', followLinks: 'urls' in body ? body.followLinks : undefined },
        { jobId: id },
      );
      created.push({ id, site: site.name, status: 'queued', href: `/jobs/${id}` });
    }
    return reply.status(202).send({ jobs: created });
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

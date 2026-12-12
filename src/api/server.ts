import { sql } from 'drizzle-orm';
import Fastify from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { Queue } from 'bullmq';
import type { Db } from '../db/client.js';
import type { ScrapeJobData, ScrapeJobResult } from '../queue/queues.js';
import { logger as rootLogger, type Logger } from '../shared/logger.js';
import { withTimeout } from '../shared/timeout.js';
import { sites } from '../sites/index.js';
import { feedRoutes } from './routes/feeds.js';
import { itemRoutes } from './routes/items.js';
import { jobRoutes } from './routes/jobs.js';

export interface ApiDeps {
  db: Db;
  queue: Pick<Queue<ScrapeJobData, ScrapeJobResult>, 'add' | 'getJob'>;
  pingRedis: () => Promise<unknown>;
  publicBaseUrl: string;
  /** Upper bound on queue.add; BullMQ otherwise waits indefinitely for Redis to become ready. */
  enqueueTimeoutMs?: number;
  logger?: Logger | false;
}

export async function buildServer(deps: ApiDeps) {
  const app = Fastify({
    loggerInstance: deps.logger === false ? undefined : (deps.logger ?? rootLogger.child({ role: 'api' })),
    trustProxy: true, // behind Fly/Railway proxies
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler((err, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: 'invalid request',
        issues: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
      });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) req.log.error({ err }, 'request failed');
    return reply.status(status).send({ error: status >= 500 ? 'Internal Server Error' : (err as Error).name, message: (err as Error).message });
  });

  // Index: a browser hitting the root gets a map of the API instead of a bare 404.
  app.get('/', async () => {
    const base = deps.publicBaseUrl.replace(/\/$/, '');
    return {
      service: 'scraper-service',
      endpoints: {
        health: 'GET /health',
        createJob: 'POST /jobs  {"target":"<site>"} or {"urls":[...]}  (optional Idempotency-Key header)',
        jobStatus: 'GET /jobs/:id',
        items: 'GET /items?site=&q=&minPrice=&maxPrice=&since=&updatedSince=&limit=&cursor=',
        feed: 'GET /feeds/:site.xml',
      },
      sites: Object.values(sites).map((s) => ({
        name: s.name,
        title: s.title,
        homepage: s.homepage,
        items: `${base}/items?site=${s.name}`,
        feed: `${base}/feeds/${s.name}.xml`,
      })),
    };
  });

  // Health check for Fly/Railway: verifies both backing services are reachable.
  app.get('/health', async (_req, reply) => {
    const checks = await Promise.allSettled([
      withTimeout(deps.db.execute(sql`select 1`), 2_000, 'postgres'),
      withTimeout(deps.pingRedis(), 2_000, 'redis'),
    ]);
    const [pg, redis] = checks.map((c) => (c.status === 'fulfilled' ? 'ok' : 'error'));
    const ok = pg === 'ok' && redis === 'ok';
    return reply.status(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', postgres: pg, redis });
  });

  await app.register(jobRoutes, deps);
  await app.register(itemRoutes, deps);
  await app.register(feedRoutes, deps);
  return app;
}

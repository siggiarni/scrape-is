import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import * as schema from '../src/db/schema.js';
import { parse } from '../src/sites/ruv/parser.js';
import { RuvItemSchema } from '../src/sites/ruv/schema.js';
import { Persistence } from '../src/worker/persist.js';
import { validateItems } from '../src/worker/validate.js';

const pg = new PGlite();
const db = drizzle(pg, { schema });
const enqueued: { name: string; data: unknown; opts: unknown }[] = [];
/**
 * 'ok' | 'reject' (Redis error) | 'hang' (Redis down: BullMQ waits for readiness forever)
 * | 'slow' (add lands in Redis, but only after the API's enqueue timeout).
 */
let queueMode: 'ok' | 'reject' | 'hang' | 'slow' = 'ok';
type FakeJob = { data: any; timestamp: number; attemptsMade: number; failedReason: string; processedOn?: number; finishedOn?: number; getState: () => Promise<string> };
const queueJobs = new Map<string, FakeJob>();
const fakeQueue = {
  add: async (name: string, data: unknown, opts: { jobId: string }) => {
    if (queueMode === 'reject') throw new Error('Connection is closed');
    if (queueMode === 'hang') return new Promise<never>(() => {});
    const land = () => {
      // BullMQ semantics: adding an existing jobId is a no-op.
      if (queueJobs.has(opts.jobId)) return;
      queueJobs.set(opts.jobId, { data, timestamp: Date.now(), attemptsMade: 0, failedReason: '', getState: async () => 'waiting' });
      enqueued.push({ name, data, opts });
    };
    if (queueMode === 'slow') {
      setTimeout(land, 50); // lands in Redis while the API's add() call is still waiting on the network
      return new Promise<never>(() => {});
    }
    land();
    return {} as never;
  },
  getJob: async (id: string) => queueJobs.get(id),
};
let app: Awaited<ReturnType<typeof buildServer>>;

beforeAll(async () => {
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../src/db/migrations', import.meta.url)) });
  app = await buildServer({
    db,
    queue: fakeQueue as never,
    pingRedis: async () => 'PONG',
    publicBaseUrl: 'http://test.local',
    enqueueTimeoutMs: 200,
    logger: false,
  });

  // Seed through the real persistence path using the fixture page.
  const xml = readFileSync(new URL('./fixtures/ruv/frettir.xml', import.meta.url), 'utf8');
  const { valid } = validateItems(parse(xml, 'https://www.ruv.is/rss/frettir'), RuvItemSchema);
  await db.insert(schema.jobs).values({ id: 'seed', site: 'ruv', trigger: 'api', urls: [] });
  const res = await new Persistence(db).upsertItems('ruv', valid, 'seed');
  expect(res).toEqual({ new: 40, changed: 0 });
});

afterAll(async () => {
  await app.close();
  await pg.close();
});

describe('GET /', () => {
  it('lists the endpoints and registered sites instead of a 404', async () => {
    const res = await app.inject('/');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      service: 'scraper-service',
      endpoints: { health: 'GET /health' },
      sites: [{ name: 'ruv', feed: 'http://test.local/feeds/ruv.xml', items: 'http://test.local/items?site=ruv' }],
    });
  });
});

describe('GET /health', () => {
  it('reports ok when postgres and redis respond', async () => {
    const res = await app.inject('/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', postgres: 'ok', redis: 'ok' });
  });
});

describe('POST /jobs', () => {
  it('enqueues a target job', async () => {
    const res = await app.inject({ method: 'POST', url: '/jobs', payload: { target: 'ruv' } });
    expect(res.statusCode).toBe(202);
    const { jobs } = res.json();
    expect(jobs).toHaveLength(1);
    expect(enqueued.at(-1)).toMatchObject({ name: 'scrape', data: { site: 'ruv', trigger: 'api' }, opts: { jobId: jobs[0].id } });

    const status = await app.inject(`/jobs/${jobs[0].id}`);
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ id: jobs[0].id, site: 'ruv', status: 'queued', flagged: false });
  });

  it('routes explicit urls to their site and rejects unknown hosts', async () => {
    const ok = await app.inject({ method: 'POST', url: '/jobs', payload: { urls: ['https://www.ruv.is/rss/innlent'] } });
    expect(ok.statusCode).toBe(202);
    expect(enqueued.at(-1)!.data).toMatchObject({ urls: ['https://www.ruv.is/rss/innlent'] });

    const bad = await app.inject({ method: 'POST', url: '/jobs', payload: { urls: ['https://unknown.example/x'] } });
    expect(bad.statusCode).toBe(400);
  });

  it('validates the body', async () => {
    expect((await app.inject({ method: 'POST', url: '/jobs', payload: { target: 'nope' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/jobs', payload: { urls: ['not a url'] } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/jobs', payload: {} })).statusCode).toBe(400);
  });

  it('returns 503 and leaves no orphan "queued" row when the enqueue fails or Redis hangs', async () => {
    const countJobs = async () => (await db.select().from(schema.jobs)).length;
    for (const mode of ['reject', 'hang'] as const) {
      queueMode = mode;
      const before = await countJobs();
      const t0 = Date.now();
      const res = await app.inject({ method: 'POST', url: '/jobs', payload: { target: 'ruv' } });
      queueMode = 'ok';
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ failed: [{ site: 'ruv', id: expect.any(String) }] });
      expect(Date.now() - t0).toBeLessThan(2_000); // bounded by enqueueTimeoutMs, not hanging
      expect(await countJobs()).toBe(before);
    }
  });

  it('treats an enqueue that timed out but landed anyway as success (no duplicate on retry)', async () => {
    queueMode = 'slow';
    const before = enqueued.length;
    const res = await app.inject({ method: 'POST', url: '/jobs', payload: { target: 'ruv' } });
    queueMode = 'ok';
    expect(res.statusCode).toBe(202);
    expect(enqueued.length).toBe(before + 1);
    const { id } = res.json().jobs[0];
    expect((await app.inject(`/jobs/${id}`)).json()).toMatchObject({ id, status: 'queued' });
  });

  it('deduplicates retries that carry the same Idempotency-Key', async () => {
    const before = enqueued.length;
    const send = () =>
      app.inject({ method: 'POST', url: '/jobs', headers: { 'idempotency-key': 'client-req-42' }, payload: { target: 'ruv' } });
    const a = await send();
    const b = await send();
    expect(a.statusCode).toBe(202);
    expect(b.statusCode).toBe(202);
    expect(b.json().jobs[0].id).toBe(a.json().jobs[0].id);
    expect(enqueued.length).toBe(before + 1);
    expect((await db.select().from(schema.jobs).where(eq(schema.jobs.id, a.json().jobs[0].id))).length).toBe(1);
    // A different key is a different job.
    const c = await app.inject({ method: 'POST', url: '/jobs', headers: { 'idempotency-key': 'client-req-43' }, payload: { target: 'ruv' } });
    expect(c.json().jobs[0].id).not.toBe(a.json().jobs[0].id);
  });

  it('GET falls back to the queue when the row is missing (enqueued, row insert failed)', async () => {
    const id = '0f0f0f0f-0000-4000-8000-000000000001';
    queueJobs.set(id, {
      data: { site: 'ruv', trigger: 'api' },
      timestamp: Date.now(),
      attemptsMade: 0,
      failedReason: '',
      getState: async () => 'waiting',
    });
    const res = await app.inject(`/jobs/${id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id,
      site: 'ruv',
      status: 'queued',
      urls: ['https://www.ruv.is/rss/frettir'],
      queue: { state: 'waiting' },
    });
  });

  it('404s for unknown job ids', async () => {
    expect((await app.inject('/jobs/does-not-exist')).statusCode).toBe(404);
  });
});

describe('GET /items', () => {
  it('paginates with a cursor without duplicates or gaps', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: { statusCode: number; json: () => any } = await app.inject({ url: '/items', query: { site: 'ruv', limit: '7', ...(cursor ? { cursor } : {}) } });
      expect(res.statusCode).toBe(200);
      const body: { items: { url: string }[]; nextCursor: string | null } = res.json();
      seen.push(...body.items.map((i: { url: string }) => i.url));
      cursor = body.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(40);
    expect(new Set(seen).size).toBe(40);
  });

  it('searches titles case-insensitively (Icelandic too) and returns site-specific fields', async () => {
    const q = (await app.inject({ url: '/items', query: { site: 'ruv', q: 'MÓTMÆLTU' } })).json().items;
    expect(q.map((i: { title: string }) => i.title)).toEqual(['Tugþúsundir mótmæltu stjórn AfD']);
    expect(q[0]).toMatchObject({ price: null, data: { publishedAt: '2026-12-12T22:28:07.000Z' } });
  });

  it('filters by price (generic API; news items have none, so seed a priced test site)', async () => {
    await new Persistence(db).upsertItems(
      'price-test',
      [
        { url: 'https://p.test/cheap', title: 'Cheap', price: 10, currency: 'EUR' },
        { url: 'https://p.test/dear', title: 'Dear', price: 30, currency: 'EUR' },
      ],
      'seed',
    );
    const cheap = (await app.inject({ url: '/items', query: { maxPrice: '20' } })).json().items;
    expect(cheap.map((i: { title: string }) => i.title)).toEqual(['Cheap']);
    const dear = (await app.inject({ url: '/items', query: { minPrice: '20' } })).json().items;
    expect(dear.map((i: { title: string }) => i.title)).toEqual(['Dear']);
  });

  it('lists stories first seen in the same run in source order (newest first)', async () => {
    const xml = readFileSync(new URL('./fixtures/ruv/frettir.xml', import.meta.url), 'utf8');
    const feedOrder = (parse(xml, 'https://www.ruv.is/rss/frettir') as { url: string }[]).map((i) => i.url);
    const res = await app.inject({ url: '/items', query: { site: 'ruv', limit: '100' } });
    expect(res.json().items.map((i: { url: string }) => i.url)).toEqual(feedOrder);
  });

  it('rejects bad cursors and limits', async () => {
    expect((await app.inject({ url: '/items', query: { cursor: 'garbage' } })).statusCode).toBe(400);
    expect((await app.inject({ url: '/items', query: { limit: '1000' } })).statusCode).toBe(400);
  });
});

describe('GET /feeds/:site.xml', () => {
  it('serves RSS 2.0 with url guid and firstSeenAt pubDate, and honours ETag', async () => {
    const res = await app.inject('/feeds/ruv.xml');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/rss\+xml/);
    expect(res.body).toContain('<rss version="2.0"');
    expect(res.body.match(/<item>/g)).toHaveLength(40);
    expect(res.body).toContain('<guid isPermaLink="true">https://www.ruv.is/frettir/erlent/2026-12-12-tugthusundir-motmaeltu-stjorn-afd-495832/</guid>');
    expect(res.body).toContain('Tugþúsundir mótmæltu stjórn AfD');
    // Same-run items share a pubDate (firstSeenAt), so order matters: RÚV's newest story comes first.
    expect(res.body.indexOf('<item>')).toBeLessThan(res.body.indexOf('Tugþúsundir mótmæltu stjórn AfD'));
    expect(res.body.slice(res.body.indexOf('<item>')).match(/<link>(.*?)<\/link>/)![1]).toBe(
      'https://www.ruv.is/frettir/erlent/2026-12-12-tugthusundir-motmaeltu-stjorn-afd-495832/',
    );
    expect(res.body).toMatch(/<pubDate>\w{3}, \d{2} \w{3} \d{4}/);

    const etag = res.headers.etag as string;
    expect(etag).toMatch(/^W\/"/);
    const cached = await app.inject({ url: '/feeds/ruv.xml', headers: { 'if-none-match': etag } });
    expect(cached.statusCode).toBe(304);
    expect(cached.body).toBe('');
  });

  it('404s for unknown sites and non-xml paths', async () => {
    expect((await app.inject('/feeds/nope.xml')).statusCode).toBe(404);
    expect((await app.inject('/feeds/ruv.json')).statusCode).toBe(400);
  });
});

describe('re-scrape (persistence)', () => {
  it('leaves unchanged items alone and bumps updatedAt (not firstSeenAt) when content changes', async () => {
    const p = new Persistence(db);
    const url = 'https://www.ruv.is/frettir/erlent/2026-12-12-tugthusundir-motmaeltu-stjorn-afd-495832/';
    const [before] = await db.select().from(schema.items).where(eq(schema.items.url, url));
    const etagBefore = (await app.inject('/feeds/ruv.xml')).headers.etag;
    // Exactly what the parser + schema produce for this story, so the content hash matches.
    const item = { url, title: 'Tugþúsundir mótmæltu stjórn AfD', price: null, currency: null, publishedAt: new Date('2026-12-12T22:28:07Z') };

    await new Promise((r) => setTimeout(r, 5));
    expect(await p.upsertItems('ruv', [item], 'seed')).toEqual({ new: 0, changed: 0 });
    const [same] = await db.select().from(schema.items).where(eq(schema.items.url, url));
    expect(same!.updatedAt).toEqual(before!.updatedAt);
    expect(same!.lastSeenAt.getTime()).toBeGreaterThan(before!.lastSeenAt.getTime());

    // Newsrooms edit headlines after publishing: that's a content change.
    const edited = 'Tugþúsundir mótmæltu stjórn AfD í Saxlandi-Anhalt';
    expect(await p.upsertItems('ruv', [{ ...item, title: edited }], 'seed')).toEqual({ new: 0, changed: 1 });
    const [after] = await db.select().from(schema.items).where(eq(schema.items.url, url));
    expect(after!.title).toBe(edited);
    expect(after!.firstSeenAt).toEqual(before!.firstSeenAt);
    expect(after!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());

    const etagAfter = (await app.inject('/feeds/ruv.xml')).headers.etag;
    expect(etagAfter).not.toBe(etagBefore);
  });
});

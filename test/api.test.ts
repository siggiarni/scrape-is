import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import * as schema from '../src/db/schema.js';
import { parse } from '../src/sites/example-shop/parser.js';
import { ExampleShopItemSchema } from '../src/sites/example-shop/schema.js';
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
  const html = readFileSync(new URL('./fixtures/example-shop/catalogue-page-1.html', import.meta.url), 'utf8');
  const { valid } = validateItems(parse(html, 'https://books.toscrape.com/catalogue/page-1.html'), ExampleShopItemSchema);
  await db.insert(schema.jobs).values({ id: 'seed', site: 'example-shop', trigger: 'api', urls: [] });
  const res = await new Persistence(db).upsertItems('example-shop', valid, 'seed');
  expect(res).toEqual({ new: 20, changed: 0 });
});

afterAll(async () => {
  await app.close();
  await pg.close();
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
    const res = await app.inject({ method: 'POST', url: '/jobs', payload: { target: 'example-shop' } });
    expect(res.statusCode).toBe(202);
    const { jobs } = res.json();
    expect(jobs).toHaveLength(1);
    expect(enqueued.at(-1)).toMatchObject({ name: 'scrape', data: { site: 'example-shop', trigger: 'api' }, opts: { jobId: jobs[0].id } });

    const status = await app.inject(`/jobs/${jobs[0].id}`);
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ id: jobs[0].id, site: 'example-shop', status: 'queued', flagged: false });
  });

  it('routes explicit urls to their site and rejects unknown hosts', async () => {
    const ok = await app.inject({ method: 'POST', url: '/jobs', payload: { urls: ['https://books.toscrape.com/catalogue/page-2.html'] } });
    expect(ok.statusCode).toBe(202);
    expect(enqueued.at(-1)!.data).toMatchObject({ urls: ['https://books.toscrape.com/catalogue/page-2.html'] });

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
      const res = await app.inject({ method: 'POST', url: '/jobs', payload: { target: 'example-shop' } });
      queueMode = 'ok';
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ failed: [{ site: 'example-shop', id: expect.any(String) }] });
      expect(Date.now() - t0).toBeLessThan(2_000); // bounded by enqueueTimeoutMs, not hanging
      expect(await countJobs()).toBe(before);
    }
  });

  it('treats an enqueue that timed out but landed anyway as success (no duplicate on retry)', async () => {
    queueMode = 'slow';
    const before = enqueued.length;
    const res = await app.inject({ method: 'POST', url: '/jobs', payload: { target: 'example-shop' } });
    queueMode = 'ok';
    expect(res.statusCode).toBe(202);
    expect(enqueued.length).toBe(before + 1);
    const { id } = res.json().jobs[0];
    expect((await app.inject(`/jobs/${id}`)).json()).toMatchObject({ id, status: 'queued' });
  });

  it('deduplicates retries that carry the same Idempotency-Key', async () => {
    const before = enqueued.length;
    const send = () =>
      app.inject({ method: 'POST', url: '/jobs', headers: { 'idempotency-key': 'client-req-42' }, payload: { target: 'example-shop' } });
    const a = await send();
    const b = await send();
    expect(a.statusCode).toBe(202);
    expect(b.statusCode).toBe(202);
    expect(b.json().jobs[0].id).toBe(a.json().jobs[0].id);
    expect(enqueued.length).toBe(before + 1);
    expect((await db.select().from(schema.jobs).where(eq(schema.jobs.id, a.json().jobs[0].id))).length).toBe(1);
    // A different key is a different job.
    const c = await app.inject({ method: 'POST', url: '/jobs', headers: { 'idempotency-key': 'client-req-43' }, payload: { target: 'example-shop' } });
    expect(c.json().jobs[0].id).not.toBe(a.json().jobs[0].id);
  });

  it('GET falls back to the queue when the row is missing (enqueued, row insert failed)', async () => {
    const id = '0f0f0f0f-0000-4000-8000-000000000001';
    queueJobs.set(id, {
      data: { site: 'example-shop', trigger: 'api' },
      timestamp: Date.now(),
      attemptsMade: 0,
      failedReason: '',
      getState: async () => 'waiting',
    });
    const res = await app.inject(`/jobs/${id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id,
      site: 'example-shop',
      status: 'queued',
      urls: ['https://books.toscrape.com/catalogue/page-1.html'],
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
      const res: { statusCode: number; json: () => any } = await app.inject({ url: '/items', query: { site: 'example-shop', limit: '7', ...(cursor ? { cursor } : {}) } });
      expect(res.statusCode).toBe(200);
      const body: { items: { url: string }[]; nextCursor: string | null } = res.json();
      seen.push(...body.items.map((i: { url: string }) => i.url));
      cursor = body.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(20);
    expect(new Set(seen).size).toBe(20);
  });

  it('filters by price and title', async () => {
    const cheap = (await app.inject({ url: '/items', query: { maxPrice: '20' } })).json().items;
    expect(cheap.length).toBeGreaterThan(0);
    for (const i of cheap) expect(i.price).toBeLessThanOrEqual(20);

    const q = (await app.inject({ url: '/items', query: { q: 'attic' } })).json().items;
    expect(q.map((i: { title: string }) => i.title)).toEqual(['A Light in the Attic']);
    expect(q[0].data).toMatchObject({ rating: 3, inStock: true });
  });

  it('rejects bad cursors and limits', async () => {
    expect((await app.inject({ url: '/items', query: { cursor: 'garbage' } })).statusCode).toBe(400);
    expect((await app.inject({ url: '/items', query: { limit: '1000' } })).statusCode).toBe(400);
  });
});

describe('GET /feeds/:site.xml', () => {
  it('serves RSS 2.0 with url guid and firstSeenAt pubDate, and honours ETag', async () => {
    const res = await app.inject('/feeds/example-shop.xml');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/rss\+xml/);
    expect(res.body).toContain('<rss version="2.0"');
    expect(res.body.match(/<item>/g)).toHaveLength(20);
    expect(res.body).toContain('<guid isPermaLink="true">https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html</guid>');
    expect(res.body).toMatch(/<pubDate>\w{3}, \d{2} \w{3} \d{4}/);

    const etag = res.headers.etag as string;
    expect(etag).toMatch(/^W\/"/);
    const cached = await app.inject({ url: '/feeds/example-shop.xml', headers: { 'if-none-match': etag } });
    expect(cached.statusCode).toBe(304);
    expect(cached.body).toBe('');
  });

  it('404s for unknown sites and non-xml paths', async () => {
    expect((await app.inject('/feeds/nope.xml')).statusCode).toBe(404);
    expect((await app.inject('/feeds/example-shop.json')).statusCode).toBe(400);
  });
});

describe('re-scrape (persistence)', () => {
  it('leaves unchanged items alone and bumps updatedAt (not firstSeenAt) when content changes', async () => {
    const p = new Persistence(db);
    const url = 'https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html';
    const [before] = await db.select().from(schema.items).where(eq(schema.items.url, url));
    const etagBefore = (await app.inject('/feeds/example-shop.xml')).headers.etag;
    const item = {
      url,
      title: 'A Light in the Attic',
      price: 51.77,
      currency: 'GBP' as const,
      rating: 3,
      inStock: true,
      imageUrl: 'https://books.toscrape.com/media/cache/2c/da/2cdad67c44b002e7ead0cc35693c0e8b.jpg',
    };

    await new Promise((r) => setTimeout(r, 5));
    expect(await p.upsertItems('example-shop', [item], 'seed')).toEqual({ new: 0, changed: 0 });
    const [same] = await db.select().from(schema.items).where(eq(schema.items.url, url));
    expect(same!.updatedAt).toEqual(before!.updatedAt);
    expect(same!.lastSeenAt.getTime()).toBeGreaterThan(before!.lastSeenAt.getTime());

    expect(await p.upsertItems('example-shop', [{ ...item, price: 45 }], 'seed')).toEqual({ new: 0, changed: 1 });
    const [after] = await db.select().from(schema.items).where(eq(schema.items.url, url));
    expect(after!.price).toBe(45);
    expect(after!.firstSeenAt).toEqual(before!.firstSeenAt);
    expect(after!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());

    const etagAfter = (await app.inject('/feeds/example-shop.xml')).headers.etag;
    expect(etagAfter).not.toBe(etagBefore);
  });
});

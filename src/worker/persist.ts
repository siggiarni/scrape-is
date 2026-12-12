import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { items, jobs, rawPages } from '../db/schema.js';
import type { BaseItem } from '../sites/types.js';

const BASE_KEYS = new Set(['url', 'title', 'price', 'currency', 'sourceUpdatedAt']);

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

export function toRow(site: string, item: BaseItem, jobId: string, now: Date) {
  const data = Object.fromEntries(Object.entries(item).filter(([k]) => !BASE_KEYS.has(k)));
  const { url: _url, sourceUpdatedAt: _s, ...hashed } = item;
  return {
    site,
    url: item.url,
    title: item.title,
    price: item.price,
    currency: item.currency,
    data,
    contentHash: createHash('sha256').update(stableStringify(hashed)).digest('hex').slice(0, 32),
    updatedAt: item.sourceUpdatedAt ?? now,
    lastSeenAt: now,
    lastJobId: jobId,
  };
}

export class Persistence {
  constructor(private readonly db: Db) {}

  async markRunning(jobId: string, attempt: number): Promise<void> {
    await this.db
      .update(jobs)
      .set({ status: 'running', attempts: attempt, startedAt: new Date(), error: null })
      .where(eq(jobs.id, jobId));
  }

  async markFinished(
    jobId: string,
    result: { flagged: boolean; flagReason: string | null; stats: Record<string, number> },
  ): Promise<void> {
    await this.db
      .update(jobs)
      .set({ status: 'completed', finishedAt: new Date(), ...result })
      .where(eq(jobs.id, jobId));
  }

  async markFailed(jobId: string, error: string, final: boolean): Promise<void> {
    await this.db
      .update(jobs)
      .set(final ? { status: 'failed', error, finishedAt: new Date() } : { status: 'queued', error })
      .where(eq(jobs.id, jobId));
  }

  /** Job went back to the queue without failing (e.g. interrupted by a worker shutdown). */
  async requeue(jobId: string, note: string): Promise<void> {
    await this.db.update(jobs).set({ status: 'queued', error: note }).where(eq(jobs.id, jobId));
  }

  /** Make sure scheduler-created jobs (which bypass the API) have a row. */
  async ensureJob(row: typeof jobs.$inferInsert): Promise<void> {
    await this.db.insert(jobs).values(row).onConflictDoNothing();
  }

  /**
   * Store a fetched body. If it is identical to the newest stored version for this URL, only bump
   * last_fetched_at. Otherwise insert it and prune to the newest `keep` versions.
   * Returns whether a new version was stored.
   */
  async saveRawPage(page: Omit<typeof rawPages.$inferInsert, 'bodyHash'>, keep: number): Promise<boolean> {
    const bodyHash = createHash('sha256').update(page.body).digest('hex');
    const now = new Date();
    const [latest] = await this.db
      .select({ id: rawPages.id, bodyHash: rawPages.bodyHash })
      .from(rawPages)
      .where(and(eq(rawPages.site, page.site), eq(rawPages.url, page.url)))
      .orderBy(desc(rawPages.fetchedAt), desc(rawPages.id))
      .limit(1);

    if (latest?.bodyHash === bodyHash) {
      await this.db.update(rawPages).set({ lastFetchedAt: now }).where(eq(rawPages.id, latest.id));
      return false;
    }

    await this.db.insert(rawPages).values({ ...page, bodyHash, fetchedAt: now, lastFetchedAt: now });
    await this.db.execute(sql`
      DELETE FROM ${rawPages}
      WHERE ${rawPages.site} = ${page.site} AND ${rawPages.url} = ${page.url}
        AND ${rawPages.id} NOT IN (
          SELECT ${rawPages.id} FROM ${rawPages}
          WHERE ${rawPages.site} = ${page.site} AND ${rawPages.url} = ${page.url}
          ORDER BY ${rawPages.fetchedAt} DESC, ${rawPages.id} DESC
          LIMIT ${keep}
        )`);
    return true;
  }

  /** Upsert items; returns how many were new and how many changed content. */
  async upsertItems(site: string, batch: BaseItem[], jobId: string): Promise<{ new: number; changed: number }> {
    if (batch.length === 0) return { new: 0, changed: 0 };
    const now = new Date();
    // De-duplicate within the batch (same URL listed twice on a page): last one wins.
    const rows = [...new Map(batch.map((i) => [i.url, toRow(site, i, jobId, now)])).values()];

    const existing = await this.db
      .select({ url: items.url, contentHash: items.contentHash })
      .from(items)
      .where(and(eq(items.site, site), inArray(items.url, rows.map((r) => r.url))));
    const prevHash = new Map(existing.map((e) => [e.url, e.contentHash]));

    await this.db
      .insert(items)
      // Items first seen in the same batch share firstSeenAt, and listings break that tie by id DESC.
      // Insert in reverse source order so the first item on the page (newest story, top listing) gets the
      // highest id and comes first in /items and the RSS feed. Only new rows get ids; updates keep theirs.
      .values(rows.map((r) => ({ ...r, firstSeenAt: now })).reverse())
      .onConflictDoUpdate({
        target: [items.site, items.url],
        set: {
          title: sql`excluded.title`,
          price: sql`excluded.price`,
          currency: sql`excluded.currency`,
          data: sql`excluded.data`,
          contentHash: sql`excluded.content_hash`,
          updatedAt: sql`CASE WHEN ${items.contentHash} IS DISTINCT FROM excluded.content_hash THEN excluded.updated_at ELSE ${items.updatedAt} END`,
          lastSeenAt: sql`excluded.last_seen_at`,
          lastJobId: sql`excluded.last_job_id`,
        },
      });

    let added = 0;
    let changed = 0;
    for (const r of rows) {
      const prev = prevHash.get(r.url);
      if (prev === undefined) added++;
      else if (prev !== r.contentHash) changed++;
    }
    return { new: added, changed };
  }
}

import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const jobs = pgTable(
  'jobs',
  {
    id: text('id').primaryKey(), // same id as the BullMQ job
    site: text('site').notNull(),
    trigger: text('trigger', { enum: ['api', 'schedule'] }).notNull(),
    urls: jsonb('urls').$type<string[]>().notNull(),
    status: text('status', { enum: ['queued', 'running', 'completed', 'failed'] })
      .notNull()
      .default('queued'),
    attempts: integer('attempts').notNull().default(0),
    flagged: boolean('flagged').notNull().default(false),
    flagReason: text('flag_reason'),
    stats: jsonb('stats').$type<Record<string, number>>(),
    error: text('error'),
    createdAt: tz('created_at').notNull().defaultNow(),
    startedAt: tz('started_at'),
    finishedAt: tz('finished_at'),
  },
  (t) => [index('jobs_site_created_idx').on(t.site, t.createdAt.desc()), index('jobs_flagged_idx').on(t.flagged).where(sql`${t.flagged}`)],
);

export const items = pgTable(
  'items',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    site: text('site').notNull(),
    url: text('url').notNull(),
    title: text('title').notNull(),
    price: numeric('price', { precision: 12, scale: 2, mode: 'number' }),
    currency: text('currency'),
    /** Site-specific fields beyond the common columns. */
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    contentHash: text('content_hash').notNull(),
    firstSeenAt: tz('first_seen_at').notNull().defaultNow(),
    /** Last time the content changed (or the source's own updated date, if it has one). */
    updatedAt: tz('updated_at').notNull().defaultNow(),
    lastSeenAt: tz('last_seen_at').notNull().defaultNow(),
    lastJobId: text('last_job_id'),
  },
  (t) => [
    uniqueIndex('items_site_url_uq').on(t.site, t.url),
    index('items_site_first_seen_idx').on(t.site, t.firstSeenAt.desc(), t.id.desc()),
    index('items_first_seen_idx').on(t.firstSeenAt.desc(), t.id.desc()),
  ],
);

/**
 * Raw responses, kept separately so pages can be re-parsed without refetching.
 * One row per distinct body per URL: a re-fetch with an identical body only bumps last_fetched_at, and only
 * the newest RAW_PAGES_KEEP versions per URL are retained, so the table stays bounded.
 */
export const rawPages = pgTable(
  'raw_pages',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    jobId: text('job_id').references(() => jobs.id, { onDelete: 'set null' }),
    site: text('site').notNull(),
    url: text('url').notNull(),
    httpStatus: integer('http_status'),
    contentType: text('content_type'),
    body: text('body').notNull(),
    bodyHash: text('body_hash').notNull(),
    fetchedAt: tz('fetched_at').notNull().defaultNow(),
    lastFetchedAt: tz('last_fetched_at').notNull().defaultNow(),
  },
  (t) => [index('raw_pages_site_url_fetched_idx').on(t.site, t.url, t.fetchedAt.desc()), index('raw_pages_job_idx').on(t.jobId)],
);

export type Job = typeof jobs.$inferSelect;
export type Item = typeof items.$inferSelect;

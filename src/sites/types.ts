import { z } from 'zod';

/**
 * Fields every site must produce. Site schemas extend this; anything beyond these
 * columns is stored in `items.data` (jsonb).
 */
export const BaseItemSchema = z.object({
  url: z.string().url(),
  title: z.string().trim().min(1),
  price: z.number().nonnegative().nullable(),
  currency: z.string().length(3).nullable().default(null),
  /** Set only if the source exposes its own "last updated" date; otherwise updatedAt is derived from content changes. */
  sourceUpdatedAt: z.coerce.date().optional(),
});
export type BaseItem = z.infer<typeof BaseItemSchema>;

export interface CrawlerConfig {
  /** 'cheerio' (plain HTTP + HTML/JSON parsing) unless the page needs JS rendering. */
  renderer: 'cheerio' | 'playwright';
  /** Where a scheduled / `{ target }` job starts. */
  startUrls: string[];
  /**
   * Given a fetched page, return further URLs to crawl (pagination etc).
   * Pure function of the body so it works the same for both renderers and in tests.
   */
  discoverLinks?: (body: string, url: string) => string[];
  /** Extra MIME types to accept (e.g. 'application/json' for JSON APIs). */
  additionalMimeTypes?: string[];
  /** Override MAX_PAGES_PER_JOB for this site. */
  maxPages?: number;
}

export interface SiteModule<S extends z.ZodType<BaseItem> = z.ZodType<BaseItem>> {
  name: string;
  /** Hostnames this module handles; used to route `POST /jobs { urls }`. */
  domains: string[];
  /** Human-facing info for the RSS feed. */
  title: string;
  homepage: string;
  crawler: CrawlerConfig;
  /** Pure: raw page body → candidate items (validated afterwards with `schema`). */
  parse: (body: string, url: string) => unknown[];
  schema: S;
}

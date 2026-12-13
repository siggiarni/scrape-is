import type { CrawlerConfig } from '../types.js';

/**
 * Mannlíf (mannlif.is), the "Innlent" (domestic news) section.
 *
 * Inspected before writing this module:
 * - robots.txt: `User-agent: *` / `Allow: /`, disallowing only /accounts/, /abending/ (tip-offs) and
 *   one image query pattern.
 * - The site advertises RSS (<link rel="alternate">). The main /rss/ feed mixes sections and its links are
 *   short ids without the section, but a per-section feed exists: /rss/innlent/ ("Mannlíf - Innlent",
 *   ~30 stories over several days). That one is used, so no filtering is needed. One request per run.
 * - Feed links carry tracking parameters; the parser strips them (see parser.ts).
 */
export const crawler: CrawlerConfig = {
  renderer: 'cheerio',
  startUrls: ['https://mannlif.is/rss/innlent/'],
  additionalMimeTypes: ['application/rss+xml', 'application/xml', 'text/xml'],
  maxPages: 1,
};

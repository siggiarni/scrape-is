import type { CrawlerConfig } from '../types.js';

/**
 * RÚV (Ríkisútvarpið), Iceland's public broadcaster.
 *
 * Inspected before writing this module:
 * - robots.txt allows `User-agent: *` everywhere except /api/, /leit and the TV/radio schedules.
 *   (Its AI-crawler groups name specific bots, not our product token.)
 * - The site's own JSON API lives under /api/, which robots.txt disallows, so it is not used.
 * - /rss/frettir is an allowed, structured RSS 2.0 feed (latest ~40 stories with title, link, pubDate),
 *   offered for machine consumption, so we read that instead of parsing article HTML.
 *
 * Content belongs to RÚV: only title, link and publish time from the public feed are stored.
 */
export const crawler: CrawlerConfig = {
  renderer: 'cheerio',
  startUrls: ['https://www.ruv.is/rss/frettir'],
  additionalMimeTypes: ['application/rss+xml', 'application/xml', 'text/xml'],
  maxPages: 1,
};

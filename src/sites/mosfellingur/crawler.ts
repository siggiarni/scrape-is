import type { CrawlerConfig } from '../types.js';

/**
 * Mosfellingur, the local paper for Mosfellsbær.
 *
 * Inspected before writing this module:
 * - robots.txt contains only comments (Cloudflare's content-signals preamble) with no rules and no actual
 *   content signals, so nothing is disallowed and, by its own clause (c), nothing is granted or restricted.
 * - No feed or public API: /feed and /frettir/feed 404, there is no <link rel="alternate">, /wp-json
 *   404s on both the site and the image host (myndir.mosfellingur.is; WordPress media only).
 * - /frettir is server-rendered: the 12 newest stories (all categories) are plain <article> markup,
 *   so Cheerio is enough. There is no pagination; "Eldri" links to a separate archive (/eldra-allt).
 *
 * One request per run. Only title, link and publish date are stored.
 */
export const crawler: CrawlerConfig = {
  renderer: 'cheerio',
  startUrls: ['https://mosfellingur.is/frettir'],
  maxPages: 1,
};

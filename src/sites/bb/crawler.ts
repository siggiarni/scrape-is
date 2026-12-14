import type { CrawlerConfig } from '../types.js';

/**
 * Bæjarins besta (bb.is), news from the Westfjords: the "Fréttir" category.
 *
 * Inspected before writing this module:
 * - robots.txt: `User-agent: *` / `Allow: /` with `Content-Signal: search=yes,ai-train=no,use=reference`;
 *   named groups block AI-training and other bots, not our token; /wp-admin/ is disallowed.
 * - The HTML category page (/flokkur/frettir/) answers 403 to non-browser clients (Cloudflare), but the
 *   WordPress category feed, /flokkur/frettir/feed/, is served normally. It holds the 10 latest stories
 *   (about a day and a half at the current pace), so an hourly run catches everything. One request per run.
 */
export const crawler: CrawlerConfig = {
  renderer: 'cheerio',
  startUrls: ['https://bb.is/flokkur/frettir/feed/'],
  additionalMimeTypes: ['application/rss+xml', 'application/xml', 'text/xml'],
  maxPages: 1,
};

import type { CrawlerConfig } from '../types.js';

/**
 * Viðskiptablaðið (vb.is), Icelandic business news. Only the news section (/frettir/) is kept.
 *
 * Inspected before writing this module:
 * - robots.txt: `User-agent: *` / `Allow: /`; named groups block specific AI and other bots, not our token.
 *   It also sets `Content-Signal: search=yes, ai-train=no, use=reference`: we only store title, link and
 *   publish time to link back to stories, and nothing is used for AI training.
 * - /rss/ is a structured RSS 2.0 feed of the whole site (~150 items, several days). It has no
 *   <category>, so the parser keeps items whose link is under www.vb.is/frettir/ and drops opinion
 *   (/skodun/), lifestyle (/eftir-vinnu/), people (/folk/) and Fiskifréttir (fiskifrettir.vb.is).
 *   One request per run, and far more coverage than the /frettir/ HTML page.
 */
export const crawler: CrawlerConfig = {
  renderer: 'cheerio',
  startUrls: ['https://vb.is/rss/'],
  additionalMimeTypes: ['application/rss+xml', 'application/xml', 'text/xml'],
  maxPages: 1,
};

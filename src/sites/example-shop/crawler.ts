import * as cheerio from 'cheerio';
import type { CrawlerConfig } from '../types.js';

/**
 * books.toscrape.com is a public scraping sandbox. Inspection showed it is fully server-rendered
 * (only jQuery/Bootstrap UI scripts, no XHR/JSON endpoints), so plain HTTP + Cheerio is enough.
 */
export const crawler: CrawlerConfig = {
  renderer: 'cheerio',
  startUrls: ['https://books.toscrape.com/catalogue/page-1.html'],
  maxPages: 50,
  discoverLinks(html, url) {
    const $ = cheerio.load(html);
    const next = $('li.next a').attr('href');
    return next ? [new URL(next, url).href] : [];
  },
};

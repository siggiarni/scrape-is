import * as cheerio from 'cheerio';

/**
 * Parses the server-rendered story list on https://mosfellingur.is/frettir.
 * Each story is an <article> with the title link in <h3 class="story-title"> and the date in
 * <time dateTime="YYYY-MM-DD">. Returns loosely-typed objects on purpose: validation happens against
 * MosfellingurItemSchema, so a markup change shows up as validation failures (and a flagged job).
 */
export function parse(html: string, pageUrl: string): unknown[] {
  const $ = cheerio.load(html);

  return $('article')
    .toArray()
    .map((el) => {
      const $el = $(el);
      const link = $el.find('h3 a').first();
      const href = link.attr('href');
      return {
        url: href ? new URL(href, pageUrl).href : undefined,
        title: link.text().trim() || undefined,
        // cheerio lower-cases attribute names in HTML mode: dateTime → datetime
        publishedAt: $el.find('time').first().attr('datetime'),
      };
    });
}

import * as cheerio from 'cheerio';

/**
 * Parses RÚV's RSS 2.0 news feed.
 * Returns loosely-typed objects on purpose: validation happens against RuvItemSchema, so a changed
 * feed format shows up as validation failures (and a flagged job) instead of a crash.
 */
export function parse(xml: string, _feedUrl: string): unknown[] {
  // XML mode is required: in HTML mode <link> is a void element and the URL text would be lost.
  const $ = cheerio.load(xml, { xml: true });

  return $('channel > item')
    .toArray()
    .map((el) => {
      const $el = $(el);
      const text = (sel: string) => $el.children(sel).first().text().trim() || undefined;
      const pubDate = text('pubDate');
      return {
        url: text('link') ?? text('guid'),
        title: text('title'),
        price: null,
        currency: null,
        publishedAt: pubDate,
      };
    });
}

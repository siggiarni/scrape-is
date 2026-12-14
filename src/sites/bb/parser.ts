import * as cheerio from 'cheerio';

/**
 * Parses Bæjarins besta's "Fréttir" category feed, /flokkur/frettir/feed/ (WordPress RSS 2.0).
 * Returns loosely-typed objects on purpose: validation happens against BbItemSchema, so a changed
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
      return {
        // <link> is the permalink; <guid> is a non-permalink ?p=<id> form, so it isn't a fallback.
        url: text('link'),
        // Titles sometimes contain doubled spaces; collapse them so title search behaves.
        title: text('title')?.replace(/\s+/g, ' '),
        publishedAt: text('pubDate'),
      };
    });
}

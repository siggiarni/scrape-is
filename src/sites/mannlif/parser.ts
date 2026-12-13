import * as cheerio from 'cheerio';

/**
 * Feed links carry tracking parameters (?utm_medium=rss&section=innlent). The link is the item's unique
 * key, so drop the query and fragment: stored URLs stay clean and don't duplicate if the parameters change.
 */
function canonicalUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    u.search = '';
    u.hash = '';
    return u.href;
  } catch {
    return raw; // keep, so it shows up as a validation failure
  }
}

/**
 * Parses Mannlíf's "Innlent" (domestic news) section feed, /rss/innlent/.
 * Returns loosely-typed objects on purpose: validation happens against MannlifItemSchema, so a changed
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
        url: canonicalUrl(text('link') ?? text('guid')),
        title: text('title'),
        publishedAt: text('pubDate'),
      };
    });
}

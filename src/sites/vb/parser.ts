import * as cheerio from 'cheerio';

const SOFT_HYPHEN = /­/g;

/** Only the news section: the feed also carries opinion, lifestyle, people and Fiskifréttir items. */
function isNews(url: string | undefined): boolean {
  if (!url) return true; // keep, so a missing link shows up as a validation failure
  try {
    const u = new URL(url);
    return /^(www\.)?vb\.is$/.test(u.hostname) && u.pathname.startsWith('/frettir/');
  } catch {
    return true;
  }
}

/**
 * Parses Viðskiptablaðið's site-wide RSS 2.0 feed and keeps the /frettir/ (news) items.
 * Returns loosely-typed objects on purpose: validation happens against VbItemSchema, so a changed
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
        url: text('link') ?? text('guid'),
        // Titles carry soft hyphens (U+00AD) for line breaking; they are invisible but break search.
        title: text('title')?.replace(SOFT_HYPHEN, ''),
        publishedAt: text('pubDate'),
      };
    })
    .filter((item) => isNews(item.url));
}

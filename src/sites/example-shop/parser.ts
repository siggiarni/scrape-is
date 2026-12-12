import * as cheerio from 'cheerio';

const RATINGS: Record<string, number> = { One: 1, Two: 2, Three: 3, Four: 4, Five: 5 };

/**
 * Parses a catalogue listing page of books.toscrape.com.
 * Returns loosely-typed objects on purpose: validation happens against ExampleShopItemSchema,
 * so a broken selector shows up as a validation failure instead of a crash.
 */
export function parse(html: string, pageUrl: string): unknown[] {
  const $ = cheerio.load(html);

  return $('article.product_pod')
    .toArray()
    .map((el) => {
      const $el = $(el);
      const link = $el.find('h3 a');
      const href = link.attr('href');
      const priceText = $el.find('.price_color').first().text().trim();
      const ratingClass = ($el.find('p.star-rating').attr('class') ?? '').split(/\s+/).find((c) => c in RATINGS);
      const img = $el.find('img').attr('src');

      return {
        url: href ? new URL(href, pageUrl).href : undefined,
        // the visible text is truncated ("A Light in the ..."); the title attribute has the full name
        title: link.attr('title') ?? link.text().trim(),
        price: parsePrice(priceText),
        currency: priceText.includes('£') ? 'GBP' : null,
        rating: ratingClass ? RATINGS[ratingClass] : null,
        inStock: /in stock/i.test($el.find('.availability').text()),
        imageUrl: img ? new URL(img, pageUrl).href : null,
      };
    });
}

function parsePrice(text: string): number | null {
  const m = text.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

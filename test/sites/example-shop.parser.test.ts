import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { crawler } from '../../src/sites/example-shop/crawler.js';
import { parse } from '../../src/sites/example-shop/parser.js';
import { ExampleShopItemSchema } from '../../src/sites/example-shop/schema.js';
import { assessQuality, emptyStats, validateItems } from '../../src/worker/validate.js';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/example-shop/${name}`, import.meta.url), 'utf8');
const PAGE_1 = 'https://books.toscrape.com/catalogue/page-1.html';
const PAGE_50 = 'https://books.toscrape.com/catalogue/page-50.html';

describe('example-shop parser', () => {
  it('extracts all 20 products from a listing page', () => {
    const items = parse(fixture('catalogue-page-1.html'), PAGE_1);
    expect(items).toHaveLength(20);

    const { valid, invalid } = validateItems(items, ExampleShopItemSchema);
    expect(invalid).toEqual([]);
    expect(valid[0]).toEqual({
      url: 'https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html',
      title: 'A Light in the Attic',
      price: 51.77,
      currency: 'GBP',
      rating: 3,
      inStock: true,
      imageUrl: 'https://books.toscrape.com/media/cache/2c/da/2cdad67c44b002e7ead0cc35693c0e8b.jpg',
    });
  });

  it('uses the full title attribute rather than the truncated link text', () => {
    const items = parse(fixture('catalogue-page-1.html'), PAGE_1) as { title: string }[];
    expect(items.some((i) => i.title.endsWith('...'))).toBe(false);
  });

  it('produces unique absolute URLs', () => {
    const urls = (parse(fixture('catalogue-page-1.html'), PAGE_1) as { url: string }[]).map((i) => i.url);
    expect(new Set(urls).size).toBe(urls.length);
    for (const u of urls) expect(u).toMatch(/^https:\/\/books\.toscrape\.com\/catalogue\//);
  });

  it('finds the next page link, and none on the last page', () => {
    expect(crawler.discoverLinks!(fixture('catalogue-page-1.html'), PAGE_1)).toEqual([
      'https://books.toscrape.com/catalogue/page-2.html',
    ]);
    expect(crawler.discoverLinks!(fixture('catalogue-page-50.html'), PAGE_50)).toEqual([]);
  });

  it('returns invalid items (not a crash) when the price selector breaks, and the job is flagged', () => {
    const items = parse(fixture('broken-layout.html'), PAGE_1);
    const { valid, invalid } = validateItems(items, ExampleShopItemSchema);
    expect(valid).toHaveLength(0);
    expect(invalid).toHaveLength(20);
    expect(invalid[0]!.issues.join()).toMatch(/price/);

    const stats = { ...emptyStats(), pagesFetched: 1, itemsExtracted: 20, itemsInvalid: 20 };
    expect(assessQuality(stats, 0.2)).toMatch(/failed validation/);
  });

  it('returns no items for an unrelated page, which flags the job', () => {
    expect(parse('<html><body><h1>Maintenance</h1></body></html>', PAGE_1)).toEqual([]);
    expect(assessQuality({ ...emptyStats(), pagesFetched: 3 }, 0.2)).toMatch(/no items extracted/);
  });
});

describe('assessQuality', () => {
  it('passes healthy jobs and jobs below the malformed threshold', () => {
    const base = { ...emptyStats(), pagesFetched: 1, itemsExtracted: 10 };
    expect(assessQuality({ ...base, itemsValid: 10 }, 0.2)).toBeNull();
    expect(assessQuality({ ...base, itemsValid: 8, itemsInvalid: 2 }, 0.2)).toBeNull();
    expect(assessQuality({ ...base, itemsValid: 7, itemsInvalid: 3 }, 0.2)).toMatch(/30%/);
  });
});

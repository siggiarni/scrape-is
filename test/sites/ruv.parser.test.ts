import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { crawler } from '../../src/sites/ruv/crawler.js';
import { parse } from '../../src/sites/ruv/parser.js';
import { RuvItemSchema } from '../../src/sites/ruv/schema.js';
import { assessQuality, emptyStats, validateItems } from '../../src/worker/validate.js';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/ruv/${name}`, import.meta.url), 'utf8');
const FEED = 'https://www.ruv.is/rss/frettir';

describe('ruv parser (RSS feed)', () => {
  it('extracts every story in the feed, all valid', () => {
    const items = parse(fixture('frettir.xml'), FEED);
    expect(items).toHaveLength(40);
    const { valid, invalid } = validateItems(items, RuvItemSchema);
    expect(invalid).toEqual([]);
    expect(valid[0]).toEqual({
      url: 'https://www.ruv.is/frettir/erlent/2026-12-12-tugthusundir-motmaeltu-stjorn-afd-495832/',
      title: 'Tugþúsundir mótmæltu stjórn AfD',
      price: null,
      currency: null,
      publishedAt: new Date('2026-12-12T22:28:07Z'),
    });
  });

  it('keeps Icelandic characters intact', () => {
    const titles = (parse(fixture('frettir.xml'), FEED) as { title: string }[]).map((i) => i.title).join(' ');
    expect(titles).toMatch(/[þæðöáéíóúýÞÆÐÖÁÉÍÓÚÝ]/);
    expect(titles).not.toMatch(/Ã|&#/); // no mojibake or undecoded entities
  });

  it('produces unique absolute article URLs on ruv.is', () => {
    const urls = (parse(fixture('frettir.xml'), FEED) as { url: string }[]).map((i) => i.url);
    expect(new Set(urls).size).toBe(urls.length);
    for (const u of urls) expect(u).toMatch(/^https:\/\/www\.ruv\.is\//);
  });

  it('reads a single feed page and follows no links', () => {
    expect(crawler.startUrls).toEqual([FEED]);
    expect(crawler.discoverLinks).toBeUndefined();
    expect(crawler.additionalMimeTypes).toContain('application/rss+xml');
  });

  it('returns invalid items (not a crash) when the feed format changes, and the job is flagged', () => {
    const items = parse(fixture('broken-feed.xml'), FEED); // <pubDate> renamed
    const { valid, invalid } = validateItems(items, RuvItemSchema);
    expect(valid).toHaveLength(0);
    expect(invalid).toHaveLength(40);
    expect(invalid[0]!.issues.join()).toMatch(/publishedAt/);

    const stats = { ...emptyStats(), pagesFetched: 1, itemsExtracted: 40, itemsInvalid: 40 };
    expect(assessQuality(stats, 0.2)).toMatch(/failed validation/);
  });

  it('returns no items for a non-feed page, which flags the job', () => {
    expect(parse('<html><body><h1>Villa</h1></body></html>', FEED)).toEqual([]);
    expect(assessQuality({ ...emptyStats(), pagesFetched: 1 }, 0.2)).toMatch(/no items extracted/);
  });

  it('rejects items whose link is not on ruv.is', () => {
    const r = RuvItemSchema.safeParse({ url: 'https://evil.example/x', title: 't', price: null, currency: null, publishedAt: 'Sat, 12 Dec 2026 22:28:07 +0000' });
    expect(r.success).toBe(false);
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

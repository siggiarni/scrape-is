import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getSite, siteForUrl } from '../../src/sites/index.js';
import { crawler } from '../../src/sites/mannlif/crawler.js';
import { parse } from '../../src/sites/mannlif/parser.js';
import { MannlifItemSchema } from '../../src/sites/mannlif/schema.js';
import { assessQuality, emptyStats, validateItems } from '../../src/worker/validate.js';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/mannlif/${name}`, import.meta.url), 'utf8');
const FEED = 'https://mannlif.is/rss/innlent/';

describe('mannlif parser (Innlent section feed)', () => {
  it('extracts all 30 stories, all valid, newest first', () => {
    const items = parse(fixture('innlent.xml'), FEED);
    expect(items).toHaveLength(30);
    const { valid, invalid } = validateItems(items, MannlifItemSchema);
    expect(invalid).toEqual([]);
    expect(valid[0]).toEqual({
      url: 'https://mannlif.is/b29wm/kimin-jolahladbordsfaersla-brynjars-nielssonar-vekur-hord-vidbrogd/',
      title: 'Kímin jólahlaðborðsfærsla Brynjars Níelssonar vekur hörð viðbrögð',
      publishedAt: new Date('2026-12-13T07:58:00Z'),
    });
    const dates = valid.map((v) => v.publishedAt.getTime());
    expect([...dates].sort((a, b) => b - a)).toEqual(dates);
  });

  it('strips tracking parameters so stored URLs are clean and stable', () => {
    expect(fixture('innlent.xml')).toContain('?utm_medium=rss&amp;section=innlent'); // as served
    const urls = (parse(fixture('innlent.xml'), FEED) as { url: string }[]).map((i) => i.url);
    for (const u of urls) expect(u).toMatch(/^https:\/\/mannlif\.is\/[a-z0-9]+\/[^/?#]+\/$/);
    expect(new Set(urls).size).toBe(30);
  });

  it('keeps Icelandic characters intact', () => {
    const titles = (parse(fixture('innlent.xml'), FEED) as { title: string }[]).map((i) => i.title).join(' ');
    expect(titles).toMatch(/[þæðöáéíóúý]/i);
    expect(titles).not.toMatch(/Ã|&#|&amp;/);
  });

  it('reads the single section feed and follows no links', () => {
    expect(crawler).toMatchObject({ renderer: 'cheerio', startUrls: [FEED], maxPages: 1 });
    expect(crawler.discoverLinks).toBeUndefined();
    expect(crawler.additionalMimeTypes).toContain('application/rss+xml');
  });

  it('returns invalid items (not a crash) when the feed format changes, and the job is flagged', () => {
    const items = parse(fixture('broken-feed.xml'), FEED); // <pubDate> renamed
    const { valid, invalid } = validateItems(items, MannlifItemSchema);
    expect(valid).toHaveLength(0);
    expect(invalid).toHaveLength(30);
    expect(invalid[0]!.issues.join()).toMatch(/publishedAt/);
    expect(assessQuality({ ...emptyStats(), pagesFetched: 1, itemsExtracted: 30, itemsInvalid: 30 }, 0.2)).toMatch(
      /failed validation/,
    );
  });

  it('returns no items for a non-feed page, which flags the job', () => {
    expect(parse('<html><body><h1>Síða fannst ekki</h1></body></html>', FEED)).toEqual([]);
    expect(assessQuality({ ...emptyStats(), pagesFetched: 1 }, 0.2)).toMatch(/no items extracted/);
  });

  it('rejects links off the site or still carrying a query string', () => {
    const ok = { url: 'https://mannlif.is/b29wm/x/', title: 't', publishedAt: 'Sun, 13 Dec 2026 07:58:00 +0000' };
    expect(MannlifItemSchema.safeParse(ok).success).toBe(true);
    expect(MannlifItemSchema.safeParse({ ...ok, url: 'https://evil.example/b29wm/x/' }).success).toBe(false);
    expect(MannlifItemSchema.safeParse({ ...ok, url: 'https://mannlif.is/b29wm/x/?utm_medium=rss' }).success).toBe(false);
  });
});

describe('site registry', () => {
  it('registers mannlif and routes its URLs to it', () => {
    expect(getSite('mannlif')?.title).toBe('Mannlíf innlent');
    expect(siteForUrl('https://mannlif.is/b29wm/x/')?.name).toBe('mannlif');
  });
});

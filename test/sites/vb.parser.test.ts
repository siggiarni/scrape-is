import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getSite, siteForUrl } from '../../src/sites/index.js';
import { crawler } from '../../src/sites/vb/crawler.js';
import { parse } from '../../src/sites/vb/parser.js';
import { VbItemSchema } from '../../src/sites/vb/schema.js';
import { assessQuality, emptyStats, validateItems } from '../../src/worker/validate.js';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/vb/${name}`, import.meta.url), 'utf8');
const FEED = 'https://vb.is/rss/';

describe('vb parser (site-wide RSS, news only)', () => {
  it('keeps the 89 /frettir/ items out of 150, all valid', () => {
    const items = parse(fixture('rss.xml'), FEED);
    expect(items).toHaveLength(89);
    const { valid, invalid } = validateItems(items, VbItemSchema);
    expect(invalid).toEqual([]);
    expect(valid[0]).toEqual({
      url: 'https://www.vb.is/frettir/27-milljarda-hagnadur-a-fimm-arum-/',
      title: '2,7 milljarða hagnaður á fimm árum',
      publishedAt: new Date('2026-12-13T12:10:04Z'),
    });
  });

  it('drops opinion, lifestyle, people and Fiskifréttir items', () => {
    const urls = (parse(fixture('rss.xml'), FEED) as { url: string }[]).map((i) => i.url);
    for (const u of urls) expect(u).toMatch(/^https:\/\/www\.vb\.is\/frettir\/[^/]+\/$/);
    expect(urls.some((u) => /skodun|eftir-vinnu|\/folk\/|fiskifrettir/.test(u))).toBe(false);
    expect(new Set(urls).size).toBe(urls.length);
  });

  it('strips soft hyphens from titles so search and display work', () => {
    const titles = (parse(fixture('rss.xml'), FEED) as { title: string }[]).map((i) => i.title);
    expect(titles).toContain('Verðbólga getur fært skuldabyrðina yfir á kröfuhafa');
    expect(titles.join('')).not.toContain('­');
  });

  it('reads the single feed and follows no links', () => {
    expect(crawler).toMatchObject({ renderer: 'cheerio', startUrls: [FEED], maxPages: 1 });
    expect(crawler.discoverLinks).toBeUndefined();
    expect(crawler.additionalMimeTypes).toContain('application/rss+xml');
  });

  it('returns invalid items (not a crash) when the feed format changes, and the job is flagged', () => {
    const items = parse(fixture('broken-feed.xml'), FEED); // <pubDate> renamed
    const { valid, invalid } = validateItems(items, VbItemSchema);
    expect(valid).toHaveLength(0);
    expect(invalid).toHaveLength(89);
    expect(invalid[0]!.issues.join()).toMatch(/publishedAt/);
    expect(assessQuality({ ...emptyStats(), pagesFetched: 1, itemsExtracted: 89, itemsInvalid: 89 }, 0.2)).toMatch(
      /failed validation/,
    );
  });

  it('flags the job when the feed has no news items (e.g. section renamed)', () => {
    const noNews = fixture('rss.xml').replaceAll('www.vb.is/frettir/', 'www.vb.is/news/');
    expect(parse(noNews, FEED)).toEqual([]);
    expect(assessQuality({ ...emptyStats(), pagesFetched: 1 }, 0.2)).toMatch(/no items extracted/);
  });

  it('rejects links outside /frettir/ and titles with soft hyphens', () => {
    const ok = { url: 'https://www.vb.is/frettir/x/', title: 't', publishedAt: 'Sun, 13 Dec 2026 12:10:04 +0000' };
    expect(VbItemSchema.safeParse(ok).success).toBe(true);
    expect(VbItemSchema.safeParse({ ...ok, url: 'https://www.vb.is/skodun/x/' }).success).toBe(false);
    expect(VbItemSchema.safeParse({ ...ok, title: 'kröfu­hafa' }).success).toBe(false);
  });
});

describe('site registry', () => {
  it('registers vb and routes its URLs to it', () => {
    expect(getSite('vb')?.title).toBe('Viðskiptablaðið fréttir');
    expect(siteForUrl('https://www.vb.is/frettir/x/')?.name).toBe('vb');
    expect(siteForUrl('https://vb.is/rss/')?.name).toBe('vb');
  });
});

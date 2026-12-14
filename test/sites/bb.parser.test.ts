import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getSite, siteForUrl } from '../../src/sites/index.js';
import { crawler } from '../../src/sites/bb/crawler.js';
import { parse } from '../../src/sites/bb/parser.js';
import { BbItemSchema } from '../../src/sites/bb/schema.js';
import { assessQuality, emptyStats, validateItems } from '../../src/worker/validate.js';

// Snapshot of the feed as served, minus the full-article <content:encoded> bodies (unused by the parser).
const fixture = (name: string) => readFileSync(new URL(`../fixtures/bb/${name}`, import.meta.url), 'utf8');
const FEED = 'https://bb.is/flokkur/frettir/feed/';

describe('bb parser (Fréttir category feed)', () => {
  it('extracts all 10 stories, all valid, newest first', () => {
    const items = parse(fixture('frettir.xml'), FEED);
    expect(items).toHaveLength(10);
    const { valid, invalid } = validateItems(items, BbItemSchema);
    expect(invalid).toEqual([]);
    expect(valid[0]).toEqual({
      url: 'https://bb.is/2026/12/vegleg-gjof-til-malmidngreina-menntaskolans-i-minningu-haraldar-hakonarsonar/',
      title: 'Vegleg gjöf til málmiðngreina Menntaskólans í minningu Haraldar Hákonarsonar',
      publishedAt: new Date('2026-12-14T14:03:00Z'),
    });
    const dates = valid.map((v) => v.publishedAt.getTime());
    expect([...dates].sort((a, b) => b - a)).toEqual(dates);
    expect(new Set(valid.map((v) => v.url)).size).toBe(10);
  });

  it('uses the permalink, not the ?p=<id> guid', () => {
    expect(fixture('frettir.xml')).toContain('<guid isPermaLink="false">https://bb.is/?p=179951</guid>');
    const urls = (parse(fixture('frettir.xml'), FEED) as { url: string }[]).map((i) => i.url);
    for (const u of urls) expect(u).toMatch(/^https:\/\/bb\.is\/\d{4}\/\d{2}\/[^/?#]+\/$/);
  });

  it('collapses doubled spaces in titles and keeps Icelandic characters intact', () => {
    expect(fixture('frettir.xml')).toContain('sóknaráætlana  afturkölluð'); // as served
    const titles = (parse(fixture('frettir.xml'), FEED) as { title: string }[]).map((i) => i.title);
    expect(titles).toContain('Alþingi: lækkun til sóknaráætlana afturkölluð');
    for (const t of titles) expect(t).not.toMatch(/\s{2}|Ã|&#|&amp;/);
  });

  it('reads the single category feed and follows no links', () => {
    expect(crawler).toMatchObject({ renderer: 'cheerio', startUrls: [FEED], maxPages: 1 });
    expect(crawler.discoverLinks).toBeUndefined();
    expect(crawler.additionalMimeTypes).toContain('application/rss+xml');
  });

  it('returns invalid items (not a crash) when the feed format changes, and the job is flagged', () => {
    const items = parse(fixture('broken-feed.xml'), FEED); // <pubDate> renamed
    const { valid, invalid } = validateItems(items, BbItemSchema);
    expect(valid).toHaveLength(0);
    expect(invalid).toHaveLength(10);
    expect(invalid[0]!.issues.join()).toMatch(/publishedAt/);
    expect(assessQuality({ ...emptyStats(), pagesFetched: 1, itemsExtracted: 10, itemsInvalid: 10 }, 0.2)).toMatch(
      /failed validation/,
    );
  });

  it('returns no items for a non-feed page (e.g. a Cloudflare 403 page), which flags the job', () => {
    expect(parse('<html><body><h1>Sorry, you have been blocked</h1></body></html>', FEED)).toEqual([]);
    expect(assessQuality({ ...emptyStats(), pagesFetched: 1 }, 0.2)).toMatch(/no items extracted/);
  });

  it('rejects links off the site or outside the dated permalink shape', () => {
    const ok = { url: 'https://bb.is/2026/12/x/', title: 't', publishedAt: 'Mon, 14 Dec 2026 14:03:00 +0000' };
    expect(BbItemSchema.safeParse(ok).success).toBe(true);
    expect(BbItemSchema.safeParse({ ...ok, url: 'https://evil.example/2026/12/x/' }).success).toBe(false);
    expect(BbItemSchema.safeParse({ ...ok, url: 'https://bb.is/?p=179951' }).success).toBe(false);
  });
});

describe('site registry', () => {
  it('registers bb and routes its URLs to it', () => {
    expect(getSite('bb')?.title).toBe('Bæjarins besta fréttir');
    expect(siteForUrl('https://bb.is/2026/12/x/')?.name).toBe('bb');
    expect(siteForUrl('https://notbb.is/2026/12/x/')).toBeUndefined();
  });
});

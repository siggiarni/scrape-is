import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getSite, siteForUrl } from '../../src/sites/index.js';
import { crawler } from '../../src/sites/mosfellingur/crawler.js';
import { parse } from '../../src/sites/mosfellingur/parser.js';
import { MosfellingurItemSchema } from '../../src/sites/mosfellingur/schema.js';
import { assessQuality, emptyStats, validateItems } from '../../src/worker/validate.js';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/mosfellingur/${name}`, import.meta.url), 'utf8');
const PAGE = 'https://mosfellingur.is/frettir';

describe('mosfellingur parser (/frettir HTML)', () => {
  it('extracts all 12 stories, all valid, newest first', () => {
    const items = parse(fixture('frettir.html'), PAGE);
    expect(items).toHaveLength(12);
    const { valid, invalid } = validateItems(items, MosfellingurItemSchema);
    expect(invalid).toEqual([]);
    expect(valid[0]).toEqual({
      url: 'https://mosfellingur.is/fjorir-hofundar-lesa-upp-a-gljufrasteini-i-addraganda-jolanna/',
      title: 'Fjórir höfundar lesa upp á Gljúfrasteini í aðdraganda jólanna',
      publishedAt: new Date('2026-12-09T00:00:00Z'),
    });
    const dates = valid.map((v) => v.publishedAt.getTime());
    expect([...dates].sort((a, b) => b - a)).toEqual(dates);
  });

  it('decodes titles (Icelandic letters, quotes, dashes) without entities', () => {
    const titles = (parse(fixture('frettir.html'), PAGE) as { title: string }[]).map((i) => i.title);
    expect(titles).toContain('„Eftir fimm ár verð ég kominn í UFC“');
    expect(titles).toContain('Blikastaðaland – samið um sölu fyrir 15,6 milljarða króna');
    expect(titles.join(' ')).not.toMatch(/&[a-z#0-9]+;/i);
  });

  it('produces unique absolute article URLs on mosfellingur.is', () => {
    const urls = (parse(fixture('frettir.html'), PAGE) as { url: string }[]).map((i) => i.url);
    expect(new Set(urls).size).toBe(12);
    for (const u of urls) expect(u).toMatch(/^https:\/\/mosfellingur\.is\/[^/]+\/$/);
  });

  it('reads the single /frettir page and follows no links', () => {
    expect(crawler).toMatchObject({ renderer: 'cheerio', startUrls: [PAGE], maxPages: 1 });
    expect(crawler.discoverLinks).toBeUndefined();
  });

  it('returns invalid items (not a crash) when the date markup changes, and the job is flagged', () => {
    const items = parse(fixture('broken-layout.html'), PAGE); // dateTime attribute renamed
    const { valid, invalid } = validateItems(items, MosfellingurItemSchema);
    expect(valid).toHaveLength(0);
    expect(invalid).toHaveLength(12);
    expect(invalid[0]!.issues.join()).toMatch(/publishedAt/);
    expect(assessQuality({ ...emptyStats(), pagesFetched: 1, itemsExtracted: 12, itemsInvalid: 12 }, 0.2)).toMatch(
      /failed validation/,
    );
  });

  it('returns no items for a page without stories, which flags the job', () => {
    expect(parse('<html><body><h1>Síða fannst ekki</h1></body></html>', PAGE)).toEqual([]);
    expect(assessQuality({ ...emptyStats(), pagesFetched: 1 }, 0.2)).toMatch(/no items extracted/);
  });

  it('rejects links off the site and non-ISO dates', () => {
    const ok = { url: 'https://mosfellingur.is/x/', title: 't', publishedAt: '2026-12-09' };
    expect(MosfellingurItemSchema.safeParse(ok).success).toBe(true);
    expect(MosfellingurItemSchema.safeParse({ ...ok, url: 'https://evil.example/x/' }).success).toBe(false);
    expect(MosfellingurItemSchema.safeParse({ ...ok, publishedAt: '9. des.' }).success).toBe(false);
  });
});

describe('site registry', () => {
  it('registers mosfellingur and routes its URLs to it', () => {
    expect(getSite('mosfellingur')?.title).toBe('Mosfellingur fréttir');
    expect(siteForUrl('https://mosfellingur.is/markadsstofa-moso-farin-af-stad/')?.name).toBe('mosfellingur');
    expect(siteForUrl('https://www.ruv.is/frettir')?.name).toBe('ruv');
  });
});

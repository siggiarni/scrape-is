import type { SiteModule } from './types.js';
import { crawler as ruvCrawler } from './ruv/crawler.js';
import { parse as ruvParse } from './ruv/parser.js';
import { RuvItemSchema } from './ruv/schema.js';
import { crawler as mosfellingurCrawler } from './mosfellingur/crawler.js';
import { parse as mosfellingurParse } from './mosfellingur/parser.js';
import { MosfellingurItemSchema } from './mosfellingur/schema.js';
import { crawler as vbCrawler } from './vb/crawler.js';
import { parse as vbParse } from './vb/parser.js';
import { VbItemSchema } from './vb/schema.js';
import { crawler as mannlifCrawler } from './mannlif/crawler.js';
import { parse as mannlifParse } from './mannlif/parser.js';
import { MannlifItemSchema } from './mannlif/schema.js';
import { crawler as bbCrawler } from './bb/crawler.js';
import { parse as bbParse } from './bb/parser.js';
import { BbItemSchema } from './bb/schema.js';

export type { SiteModule, CrawlerConfig, BaseItem } from './types.js';
export { BaseItemSchema } from './types.js';

const ruv: SiteModule<typeof RuvItemSchema> = {
  name: 'ruv',
  title: 'RÚV fréttir',
  homepage: 'https://www.ruv.is/frettir',
  domains: ['ruv.is'], // also matches www.ruv.is
  crawler: ruvCrawler,
  parse: ruvParse,
  schema: RuvItemSchema,
};

const mosfellingur: SiteModule<typeof MosfellingurItemSchema> = {
  name: 'mosfellingur',
  title: 'Mosfellingur fréttir',
  homepage: 'https://mosfellingur.is/frettir',
  domains: ['mosfellingur.is'],
  crawler: mosfellingurCrawler,
  parse: mosfellingurParse,
  schema: MosfellingurItemSchema,
};

const vb: SiteModule<typeof VbItemSchema> = {
  name: 'vb',
  title: 'Viðskiptablaðið fréttir',
  homepage: 'https://vb.is/frettir/',
  domains: ['vb.is'], // also matches www.vb.is
  crawler: vbCrawler,
  parse: vbParse,
  schema: VbItemSchema,
};

const mannlif: SiteModule<typeof MannlifItemSchema> = {
  name: 'mannlif',
  title: 'Mannlíf innlent',
  homepage: 'https://mannlif.is/innlent/',
  domains: ['mannlif.is'],
  crawler: mannlifCrawler,
  parse: mannlifParse,
  schema: MannlifItemSchema,
};

const bb: SiteModule<typeof BbItemSchema> = {
  name: 'bb',
  title: 'Bæjarins besta fréttir',
  homepage: 'https://bb.is/flokkur/frettir/',
  domains: ['bb.is'], // also matches www.bb.is
  crawler: bbCrawler,
  parse: bbParse,
  schema: BbItemSchema,
};

/** Registry: add new sites here. */
export const sites: Record<string, SiteModule> = {
  [ruv.name]: ruv,
  [mosfellingur.name]: mosfellingur,
  [vb.name]: vb,
  [mannlif.name]: mannlif,
  [bb.name]: bb,
};

export function getSite(name: string): SiteModule | undefined {
  return Object.hasOwn(sites, name) ? sites[name] : undefined;
}

export function siteForUrl(url: string): SiteModule | undefined {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return undefined;
  }
  return Object.values(sites).find((s) => s.domains.some((d) => host === d || host.endsWith(`.${d}`)));
}

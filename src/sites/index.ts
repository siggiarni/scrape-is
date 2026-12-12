import type { SiteModule } from './types.js';
import { crawler as ruvCrawler } from './ruv/crawler.js';
import { parse as ruvParse } from './ruv/parser.js';
import { RuvItemSchema } from './ruv/schema.js';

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

/** Registry: add new sites here. */
export const sites: Record<string, SiteModule> = {
  [ruv.name]: ruv,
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

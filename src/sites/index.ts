import type { SiteModule } from './types.js';
import { crawler as exampleShopCrawler } from './example-shop/crawler.js';
import { parse as exampleShopParse } from './example-shop/parser.js';
import { ExampleShopItemSchema } from './example-shop/schema.js';

export type { SiteModule, CrawlerConfig, BaseItem } from './types.js';
export { BaseItemSchema } from './types.js';

const exampleShop: SiteModule<typeof ExampleShopItemSchema> = {
  name: 'example-shop',
  title: 'Books to Scrape',
  homepage: 'https://books.toscrape.com/',
  domains: ['books.toscrape.com'],
  crawler: exampleShopCrawler,
  parse: exampleShopParse,
  schema: ExampleShopItemSchema,
};

/** Registry: add new sites here. */
export const sites: Record<string, SiteModule> = {
  [exampleShop.name]: exampleShop,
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

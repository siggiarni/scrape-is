import { createHash } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { Feed } from 'feed';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { items, type Item } from '../../db/schema.js';
import { getSite, type SiteModule } from '../../sites/index.js';
import type { ApiDeps } from '../server.js';

const FEED_SIZE = 50;

/** Weak ETag over exactly what the feed renders: changes when items are added or their content changes. */
export function feedEtag(rows: Pick<Item, 'id' | 'updatedAt'>[]): string {
  const h = createHash('sha1');
  for (const r of rows) h.update(`${r.id}:${r.updatedAt.getTime()};`);
  return `W/"${h.digest('base64url').slice(0, 27)}"`;
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const strip = (t: string) => t.trim().replace(/^W\//, '');
  return header.split(',').some((t) => strip(t) === strip(etag));
}

export function renderFeed(site: SiteModule, rows: Item[], selfUrl: string): string {
  const feed = new Feed({
    id: selfUrl,
    title: `${site.title}: latest items`,
    description: `The ${FEED_SIZE} most recently discovered items from ${site.homepage}`,
    link: site.homepage,
    language: 'en',
    updated: rows[0]?.firstSeenAt ?? new Date(0),
    ttl: 60,
    feedLinks: { rss: selfUrl },
    generator: 'scraper-service',
    copyright: `Content © ${new URL(site.homepage).hostname}`,
  });
  for (const r of rows) {
    const price = r.price !== null ? `${r.price.toFixed(2)}${r.currency ? ` ${r.currency}` : ''}` : null;
    feed.addItem({
      title: r.title,
      link: r.url, // no explicit guid → feed emits <guid isPermaLink="true">url</guid>
      date: r.firstSeenAt, // → <pubDate>
      description: price ? `Price: ${price}` : undefined,
    });
  }
  return feed.rss2();
}

export const feedRoutes: FastifyPluginAsyncZod<ApiDeps> = async (app, deps) => {
  app.get(
    '/feeds/:file',
    { schema: { params: z.object({ file: z.string().regex(/^[a-z0-9-]+\.xml$/i, 'expected <site>.xml') }) } },
    async (req, reply) => {
      const site = getSite(req.params.file.replace(/\.xml$/i, ''));
      if (!site) return reply.status(404).send({ error: 'Not Found', message: 'unknown site' });

      const rows = await deps.db
        .select()
        .from(items)
        .where(eq(items.site, site.name))
        .orderBy(desc(items.firstSeenAt), desc(items.id))
        .limit(FEED_SIZE);

      const etag = feedEtag(rows);
      reply.header('etag', etag).header('cache-control', 'public, max-age=300');
      if (etagMatches(req.headers['if-none-match'], etag)) return reply.status(304).send();

      const selfUrl = `${deps.publicBaseUrl.replace(/\/$/, '')}/feeds/${site.name}.xml`;
      return reply.type('application/rss+xml; charset=utf-8').send(renderFeed(site, rows, selfUrl));
    },
  );
};

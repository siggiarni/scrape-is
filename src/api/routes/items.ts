import { and, desc, eq, gte, ilike, lte, sql, type SQL } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { items } from '../../db/schema.js';
import type { ApiDeps } from '../server.js';

/** Opaque keyset cursor over (first_seen_at DESC, id DESC). */
const encodeCursor = (firstSeenAt: Date, id: number) =>
  Buffer.from(`${firstSeenAt.toISOString()}|${id}`).toString('base64url');

function decodeCursor(cursor: string): { ts: Date; id: number } | null {
  const [ts, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  const date = new Date(ts ?? '');
  const n = Number(id);
  return Number.isNaN(date.getTime()) || !Number.isSafeInteger(n) ? null : { ts: date, id: n };
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const ItemsQuery = z.object({
  site: z.string().optional(),
  q: z.string().min(1).max(200).optional().describe('case-insensitive substring match on title'),
  minPrice: z.coerce.number().nonnegative().optional(),
  maxPrice: z.coerce.number().nonnegative().optional(),
  since: z.coerce.date().optional().describe('firstSeenAt >= since'),
  updatedSince: z.coerce.date().optional().describe('updatedAt >= updatedSince'),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
});

export const itemRoutes: FastifyPluginAsyncZod<ApiDeps> = async (app, deps) => {
  app.get('/items', { schema: { querystring: ItemsQuery } }, async (req, reply) => {
    const q = req.query;
    const where: (SQL | undefined)[] = [
      q.site ? eq(items.site, q.site) : undefined,
      q.q ? ilike(items.title, `%${escapeLike(q.q)}%`) : undefined,
      q.minPrice !== undefined ? gte(items.price, q.minPrice) : undefined,
      q.maxPrice !== undefined ? lte(items.price, q.maxPrice) : undefined,
      q.since ? gte(items.firstSeenAt, q.since) : undefined,
      q.updatedSince ? gte(items.updatedAt, q.updatedSince) : undefined,
    ];
    if (q.cursor) {
      const c = decodeCursor(q.cursor);
      if (!c) return reply.status(400).send({ error: 'Bad Request', message: 'invalid cursor' });
      where.push(sql`(${items.firstSeenAt}, ${items.id}) < (${c.ts.toISOString()}::timestamptz, ${c.id})`);
    }

    const rows = await deps.db
      .select()
      .from(items)
      .where(and(...where))
      .orderBy(desc(items.firstSeenAt), desc(items.id))
      .limit(q.limit + 1);

    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map(({ contentHash: _h, lastJobId: _j, ...rest }) => rest),
      nextCursor: rows.length > q.limit && last ? encodeCursor(last.firstSeenAt, last.id) : null,
    };
  });
};

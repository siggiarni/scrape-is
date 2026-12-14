import { z } from 'zod';
import { BaseItemSchema } from '../types.js';

export const BbItemSchema = BaseItemSchema.extend({
  // WordPress permalink: https://bb.is/<yyyy>/<mm>/<slug>/
  url: z
    .string()
    .url()
    .refine((u) => /^https:\/\/(www\.)?bb\.is\/\d{4}\/\d{2}\/[^/?#]+\/$/.test(u), 'expected a bb.is article URL'),
  /** Publish time from the feed's <pubDate>. Stored in items.data. */
  publishedAt: z.coerce.date().refine((d) => !Number.isNaN(d.getTime()), 'invalid pubDate'),
});

export type BbItem = z.infer<typeof BbItemSchema>;

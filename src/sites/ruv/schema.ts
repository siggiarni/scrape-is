import { z } from 'zod';
import { BaseItemSchema } from '../types.js';

export const RuvItemSchema = BaseItemSchema.extend({
  url: z
    .string()
    .url()
    .refine((u) => /^https:\/\/(www\.)?ruv\.is\//.test(u), 'expected an https://www.ruv.is/ article URL'),
  // News items have no price; the shared columns stay null.
  price: z.null(),
  currency: z.null(),
  /** Publish time from the feed's <pubDate>. Stored in items.data (not an "updated" time). */
  publishedAt: z.coerce.date().refine((d) => !Number.isNaN(d.getTime()), 'invalid pubDate'),
});

export type RuvItem = z.infer<typeof RuvItemSchema>;

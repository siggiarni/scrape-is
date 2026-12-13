import { z } from 'zod';
import { BaseItemSchema } from '../types.js';

export const VbItemSchema = BaseItemSchema.extend({
  url: z
    .string()
    .url()
    .refine((u) => /^https:\/\/(www\.)?vb\.is\/frettir\/[^/?#]+\/$/.test(u), 'expected a vb.is/frettir/ article URL'),
  title: z
    .string()
    .trim()
    .min(1)
    .refine((t) => !t.includes('­'), 'title contains soft hyphens'),
  /** Publish time from the feed's <pubDate>. Stored in items.data. */
  publishedAt: z.coerce.date().refine((d) => !Number.isNaN(d.getTime()), 'invalid pubDate'),
});

export type VbItem = z.infer<typeof VbItemSchema>;

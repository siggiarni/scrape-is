import { z } from 'zod';
import { BaseItemSchema } from '../types.js';

export const MannlifItemSchema = BaseItemSchema.extend({
  // Canonical article URL: https://mannlif.is/<id>/<slug>/ with tracking parameters removed.
  url: z
    .string()
    .url()
    .refine((u) => /^https:\/\/(www\.)?mannlif\.is\/[a-z0-9]+\/[^/?#]+\/$/.test(u), 'expected a clean mannlif.is article URL'),
  /** Publish time from the feed's <pubDate>. Stored in items.data. */
  publishedAt: z.coerce.date().refine((d) => !Number.isNaN(d.getTime()), 'invalid pubDate'),
});

export type MannlifItem = z.infer<typeof MannlifItemSchema>;

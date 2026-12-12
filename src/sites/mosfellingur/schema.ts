import { z } from 'zod';
import { BaseItemSchema } from '../types.js';

export const MosfellingurItemSchema = BaseItemSchema.extend({
  url: z
    .string()
    .url()
    .refine((u) => /^https:\/\/(www\.)?mosfellingur\.is\/[^/?#]+\/?$/.test(u), 'expected a mosfellingur.is article URL'),
  /** Publish date from <time dateTime="YYYY-MM-DD"> (date only; Iceland is UTC). Stored in items.data. */
  publishedAt: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
    .pipe(z.coerce.date()),
});

export type MosfellingurItem = z.infer<typeof MosfellingurItemSchema>;

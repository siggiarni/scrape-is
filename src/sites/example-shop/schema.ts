import { z } from 'zod';
import { BaseItemSchema } from '../types.js';

export const ExampleShopItemSchema = BaseItemSchema.extend({
  price: z.number().positive(), // every product on this site has a price; null means the selector broke
  currency: z.literal('GBP'),
  rating: z.number().int().min(1).max(5).nullable(),
  inStock: z.boolean(),
  imageUrl: z.string().url().nullable(),
});

export type ExampleShopItem = z.infer<typeof ExampleShopItemSchema>;

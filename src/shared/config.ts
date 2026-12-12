import { z } from 'zod';

const jsonRecord = z
  .string()
  .default('{}')
  .transform((s, ctx) => {
    try {
      return z.record(z.string(), z.coerce.number().int().nonnegative()).parse(JSON.parse(s));
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be a JSON object of { "domain": milliseconds }' });
      return z.NEVER;
    }
  });

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  // API
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().default(3000),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),

  // Infra
  DATABASE_URL: z.string().default('postgres://scraper:scraper@localhost:5432/scraper'),
  REDIS_URL: z.string().default('redis://localhost:6379'),

  // Crawling etiquette
  USER_AGENT: z.string().min(1).default('scraper-service/0.1 (+https://example.com/bot; bot@example.com)'),
  RATE_LIMIT_MS: z.coerce.number().int().nonnegative().default(2000),
  RATE_LIMITS: jsonRecord, // per-domain overrides, e.g. {"books.toscrape.com":5000}
  ROBOTS_CACHE_TTL_MS: z.coerce.number().int().default(60 * 60 * 1000),
  MAX_PAGES_PER_JOB: z.coerce.number().int().positive().default(100),

  // Worker
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  CRAWLER_MAX_CONCURRENCY: z.coerce.number().int().positive().default(4),
  JOB_ATTEMPTS: z.coerce.number().int().positive().default(3),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(25_000),
  SCRAPE_CRON: z.string().default('0 * * * *'),
  SCHEDULE_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /** Distinct body versions kept per URL in raw_pages (identical re-fetches don't add rows). */
  RAW_PAGES_KEEP: z.coerce.number().int().positive().default(3),
  STORE_RAW_HTML: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  // Data quality: flag a job when more than this fraction of extracted items fail validation
  MALFORMED_THRESHOLD: z.coerce.number().min(0).max(1).default(0.2),
});

export type Config = z.infer<typeof EnvSchema>;

function load(): Config {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error('Invalid environment configuration:\n' + z.prettifyError(parsed.error));
    process.exit(1);
  }
  return parsed.data;
}

export const config = load();

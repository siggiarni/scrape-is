/**
 * Re-run a site's parser over stored raw pages (latest copy of each URL) without refetching.
 * Usage: npm run reparse -- <site> [--dry-run]
 */
import { and, desc, eq } from 'drizzle-orm';
import { closeDb, db } from '../db/client.js';
import { rawPages } from '../db/schema.js';
import { logger } from '../shared/logger.js';
import { getSite } from '../sites/index.js';
import { Persistence } from './persist.js';
import { validateItems } from './validate.js';

const [siteName, ...flags] = process.argv.slice(2);
const dryRun = flags.includes('--dry-run');
const site = siteName ? getSite(siteName) : undefined;
if (!site) {
  console.error('usage: npm run reparse -- <site> [--dry-run]');
  process.exit(1);
}

const persistence = new Persistence(db);
const pages = await db
  .selectDistinctOn([rawPages.url], { url: rawPages.url, body: rawPages.body, jobId: rawPages.jobId })
  .from(rawPages)
  .where(and(eq(rawPages.site, site.name)))
  .orderBy(rawPages.url, desc(rawPages.fetchedAt));

let valid = 0;
let invalid = 0;
for (const page of pages) {
  const result = validateItems(site.parse(page.body, page.url), site.schema);
  valid += result.valid.length;
  invalid += result.invalid.length;
  if (!dryRun) await persistence.upsertItems(site.name, result.valid, page.jobId ?? 'reparse');
}
logger.info({ site: site.name, pages: pages.length, valid, invalid, dryRun }, 'reparse finished');
await closeDb();

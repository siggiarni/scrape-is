import type { z } from 'zod';
import type { BaseItem } from '../sites/types.js';

export interface ValidationResult<T> {
  valid: T[];
  invalid: { index: number; issues: string[] }[];
}

export function validateItems<T extends BaseItem>(raw: unknown[], schema: z.ZodType<T>): ValidationResult<T> {
  const result: ValidationResult<T> = { valid: [], invalid: [] };
  raw.forEach((candidate, index) => {
    const parsed = schema.safeParse(candidate);
    if (parsed.success) result.valid.push(parsed.data);
    else
      result.invalid.push({
        index,
        issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
      });
  });
  return result;
}

export interface JobStats {
  pagesFetched: number;
  pagesFailed: number;
  pagesSkippedByRobots: number;
  /** Skipped because robots.txt couldn't be fetched (5xx/network error): temporary, unlike a disallow. */
  pagesSkippedRobotsUnavailable: number;
  itemsExtracted: number;
  itemsValid: number;
  itemsInvalid: number;
  itemsNew: number;
  itemsChanged: number;
}

export const emptyStats = (): JobStats => ({
  pagesFetched: 0,
  pagesFailed: 0,
  pagesSkippedByRobots: 0,
  pagesSkippedRobotsUnavailable: 0,
  itemsExtracted: 0,
  itemsValid: 0,
  itemsInvalid: 0,
  itemsNew: 0,
  itemsChanged: 0,
});

/**
 * Decide whether a finished job looks wrong. Returns a reason to flag it, or null if it looks healthy.
 * Empty or mostly-malformed results from pages that loaded fine almost always mean a selector broke.
 * A run that fetched nothing at all is also flagged: it must never look like a successful scrape.
 */
export function assessQuality(stats: JobStats, malformedThreshold: number): string | null {
  if (stats.pagesFetched === 0) {
    if (stats.pagesSkippedByRobots > 0) return 'nothing fetched: all start URLs are disallowed by robots.txt';
    if (stats.pagesSkippedRobotsUnavailable > 0) return 'nothing fetched: robots.txt was unavailable';
    return 'nothing fetched: no crawlable start URLs';
  }
  if (stats.itemsExtracted === 0) return `no items extracted from ${stats.pagesFetched} page(s); selectors may be broken`;
  if (stats.itemsValid === 0) return `all ${stats.itemsExtracted} extracted items failed validation`;
  const ratio = stats.itemsInvalid / stats.itemsExtracted;
  if (ratio > malformedThreshold)
    return `${(ratio * 100).toFixed(0)}% of items failed validation (threshold ${(malformedThreshold * 100).toFixed(0)}%)`;
  if (stats.pagesSkippedRobotsUnavailable > 0)
    return `incomplete: ${stats.pagesSkippedRobotsUnavailable} page(s) skipped because robots.txt was temporarily unavailable`;
  return null;
}

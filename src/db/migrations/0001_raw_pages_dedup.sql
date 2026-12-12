-- Hand-edited: backfill body_hash for existing rows before making it NOT NULL.
ALTER TABLE "raw_pages" ADD COLUMN "body_hash" text;--> statement-breakpoint
UPDATE "raw_pages" SET "body_hash" = encode(sha256(convert_to("body", 'UTF8')), 'hex');--> statement-breakpoint
ALTER TABLE "raw_pages" ALTER COLUMN "body_hash" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "raw_pages" ADD COLUMN "last_fetched_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "raw_pages" SET "last_fetched_at" = "fetched_at";--> statement-breakpoint
-- Collapse identical re-fetches (keep the newest copy of each distinct body per URL)...
DELETE FROM "raw_pages" r
USING (
  SELECT "id", row_number() OVER (PARTITION BY "site", "url", "body_hash" ORDER BY "fetched_at" DESC, "id" DESC) AS rn
  FROM "raw_pages"
) d
WHERE r."id" = d."id" AND d.rn > 1;--> statement-breakpoint
-- ...then keep only the newest 3 versions per URL (RAW_PAGES_KEEP default).
DELETE FROM "raw_pages" r
USING (
  SELECT "id", row_number() OVER (PARTITION BY "site", "url" ORDER BY "fetched_at" DESC, "id" DESC) AS rn
  FROM "raw_pages"
) d
WHERE r."id" = d."id" AND d.rn > 3;

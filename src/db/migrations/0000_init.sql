CREATE TABLE "items" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"site" text NOT NULL,
	"url" text NOT NULL,
	"title" text NOT NULL,
	"price" numeric(12, 2),
	"currency" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_job_id" text
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"site" text NOT NULL,
	"trigger" text NOT NULL,
	"urls" jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"flagged" boolean DEFAULT false NOT NULL,
	"flag_reason" text,
	"stats" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "raw_pages" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"job_id" text,
	"site" text NOT NULL,
	"url" text NOT NULL,
	"http_status" integer,
	"content_type" text,
	"body" text NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "raw_pages" ADD CONSTRAINT "raw_pages_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "items_site_url_uq" ON "items" USING btree ("site","url");--> statement-breakpoint
CREATE INDEX "items_site_first_seen_idx" ON "items" USING btree ("site","first_seen_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "items_first_seen_idx" ON "items" USING btree ("first_seen_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "jobs_site_created_idx" ON "jobs" USING btree ("site","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "jobs_flagged_idx" ON "jobs" USING btree ("flagged") WHERE "jobs"."flagged";--> statement-breakpoint
CREATE INDEX "raw_pages_site_url_fetched_idx" ON "raw_pages" USING btree ("site","url","fetched_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "raw_pages_job_idx" ON "raw_pages" USING btree ("job_id");
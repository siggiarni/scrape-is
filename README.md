# scraper-service

A polite, production-shaped web scraping service in TypeScript (Node 22+).

- **Crawlee** for crawling: `CheerioCrawler` by default, `PlaywrightCrawler` only for sites that need JS rendering
- **BullMQ + Redis** for the job queue: retries with backoff, concurrency limits, cron schedules
- **Postgres + Drizzle** for storage, with raw responses kept in their own table so pages can be re-parsed without refetching
- **Fastify** API: on-demand jobs, job status, item queries, and an RSS feed per site
- **Separate processes** for the API and the worker, built from one Docker image based on the official Playwright image

The bundled example site module, `ruv`, collects the latest news from [RÚV](https://www.ruv.is/frettir), Iceland's public broadcaster: title, link and publish time for each story. The site was inspected before the module was written:

- **robots.txt** allows generic crawlers everywhere except `/api/`, `/leit` (search) and the TV/radio schedules.
- **No JSON API is used**: the front page is a Next.js app whose JSON API lives under `/api/`, which robots.txt disallows.
- **The RSS feed is used instead**: [`/rss/frettir`](https://www.ruv.is/rss/frettir) is an allowed, structured feed of the ~40 latest stories, offered for machine consumption. So the module reads that (Cheerio in XML mode) rather than parsing article HTML. One request per run.

A second module, `mosfellingur`, follows the local paper [Mosfellingur](https://mosfellingur.is/frettir) and is an example of HTML scraping when no feed or API exists:

- **robots.txt** is comments only (a content-signals preamble with no rules or signals), so nothing is disallowed.
- **There's no RSS feed and no public API.** `/feed` and `/wp-json` 404 on the site and on its image host.
- **The page is server-rendered.** `/frettir` contains the 12 newest stories as plain `<article>` markup. The publish date comes from `<time dateTime="YYYY-MM-DD">`. There's no pagination. One request per run.

A third module, `vb`, follows the news section of [Viðskiptablaðið](https://vb.is/frettir/) and is an example of filtering a site-wide feed:

- **robots.txt** allows generic crawlers (`User-agent: *` / `Allow: /`) and sets `Content-Signal: search=yes, ai-train=no, use=reference`. Storing title, link and date to link back to stories is reference use. Nothing is used for AI training.
- **The site-wide RSS feed is used**: [`/rss/`](https://vb.is/rss/) holds ~150 items covering several days, with no categories. The parser keeps items linking under `www.vb.is/frettir/` (about 90) and drops opinion (`/skodun/`), lifestyle (`/eftir-vinnu/`), people (`/folk/`) and Fiskifréttir (`fiskifrettir.vb.is`).
- **Soft hyphens are stripped**: titles contain invisible U+00AD hyphenation hints, which would break title search. One request per run.

A fourth module, `mannlif`, follows the domestic news ("Innlent") of [Mannlíf](https://mannlif.is/innlent/) and is an example of a per-section feed:

- **robots.txt** allows generic crawlers, disallowing only `/accounts/`, `/abending/` (tip-offs) and one image query pattern.
- **The section feed is used**: the site's main `/rss/` mixes sections, and its short-id links don't show the section. [`/rss/innlent/`](https://mannlif.is/rss/innlent/) carries only Innlent (~30 stories over several days), so no filtering is needed. One request per run.
- **Tracking parameters are stripped**: feed links end in `?utm_medium=rss&section=innlent`. The link is each story's unique key, so the parser stores the clean URL (`https://mannlif.is/<id>/<slug>/`).

A fifth module, `bb`, follows the news category ("Fréttir") of [Bæjarins besta](https://bb.is/flokkur/frettir/), the Westfjords paper, and is an example of a WordPress category feed:

- **robots.txt** allows generic crawlers (`User-agent: *` / `Allow: /`, only `/wp-admin/` disallowed) and sets `Content-Signal: search=yes, ai-train=no, use=reference`, as vb does. Only title, link and date are stored, to link back to stories.
- **The category feed is used**: the HTML category page answers 403 to non-browser clients (Cloudflare), but the WordPress feed [`/flokkur/frettir/feed/`](https://bb.is/flokkur/frettir/feed/) is served normally. It holds the 10 latest stories (about a day and a half), which an hourly run keeps up with. One request per run.
- **Whitespace in titles is collapsed**: some titles contain doubled spaces.

RÚV's content belongs to RÚV. The module stores only what the public feed exposes (title, link, publish time), and is meant for personal use; check RÚV's terms before republishing anything.

## Architecture

```
            POST /jobs                       ┌──────────────┐
 client ──► GET /jobs/:id ──►  API  ──add──► │ Redis/BullMQ │ ◄── job schedulers (hourly cron per site)
            GET /items          │            └──────┬───────┘
            GET /feeds/x.xml    │                   │ jobs
                                ▼                   ▼
                           ┌─────────┐       ┌────────────┐   robots.txt + per-domain rate limit
                           │Postgres │ ◄──── │   worker   │ ─────────────────────────────────► sites
                           └─────────┘       └────────────┘
                     jobs · items · raw_pages
```

```
src/
├── api/           server.ts (Fastify, /health), index.ts (entry), routes/{jobs,items,feeds}.ts
├── worker/        worker.ts (BullMQ entry, shutdown), scheduler.ts (cron), run.ts (crawl runner),
│                  persist.ts (DB writes), validate.ts (Zod validation + quality flagging), reparse.ts
├── sites/         index.ts (registry), types.ts (SiteModule contract), ruv/, mosfellingur/, vb/, mannlif/ and bb/{crawler,parser,schema}.ts
├── db/            client.ts, schema.ts, migrate.ts, migrations/
├── queue/         connection.ts (Redis), queues.ts (queue name + job payload types)
└── shared/        config.ts (Zod env), logger.ts (pino), rate-limit.ts (per-domain limiter + robots.txt), timeout.ts
test/              parser tests on saved HTML fixtures; API + persistence tests on in-process Postgres (PGlite)
```

### Data model

| table       | purpose |
|-------------|---------|
| `jobs`      | One row per scrape: `status`, `trigger` (api/schedule), `stats`, `flagged` + `flag_reason`, `error`. The id matches the BullMQ job id. |
| `items`     | One row per `(site, url)`: `title`, plus site-specific fields in `data` (jsonb). Timestamps: `first_seen_at`, `updated_at` (last time the content hash changed), `last_seen_at`. |
| `raw_pages` | Raw bodies for re-parsing (`STORE_RAW_HTML=true`). Stores one row per *distinct* body per URL: an identical re-fetch only bumps `last_fetched_at`. Only the newest `RAW_PAGES_KEEP` (default 3) versions per URL are kept, so the table's size is bounded by the number of URLs, not by the number of runs. |

`updatedAt` is the time the scraped content last changed (e.g. a newsroom edits a headline). A site module whose source exposes a real modification date can return `sourceUpdatedAt`. A *publish* time is not that: the RÚV module keeps it as `publishedAt` in `data`.

Switching from the earlier `example-shop` (books.toscrape.com) module? Its scheduler is removed automatically on the next worker start. Its old rows stay until you delete them: `DELETE FROM items WHERE site = 'example-shop'; DELETE FROM raw_pages WHERE site = 'example-shop';`

## Crawling etiquette

- **robots.txt** is checked for every URL before it is enqueued, including start URLs and discovered links. Following RFC 9309, a 4xx robots.txt allows everything, and a 5xx or network error means nothing may be fetched. That second case is treated as *temporary*: if it blocks every start URL, the job fails with a retryable error (BullMQ retries it with backoff, re-fetching robots.txt), and if it blocks only some discovered pages, the job is flagged as incomplete. A `Crawl-delay` larger than the configured rate is honoured.
- **Rate limit per domain**, default 1 request per 2 s (`RATE_LIMIT_MS`), with per-domain overrides via `RATE_LIMITS='{"host":ms}'`. Waiters for a host queue in FIFO order in Redis (a ticket per request, timed by Redis server time), so the limit holds across any number of worker processes and jobs and no request starves. A waiter that gives up or is aborted removes its ticket, so it never burns a slot or delays those behind it. Concurrency is capped **per host**, from that host's own interval (computed once its robots.txt is known, including hosts discovered mid-crawl), so slow hosts (e.g. `Crawl-delay: 30`) are crawled one request at a time. A request that still can't get a slot within its budget is deferred and retried later, not failed.
- **Honest User-Agent** via `USER_AGENT`. Set it to something that identifies you and includes a contact URL or email. In Playwright mode, the custom UA also turns off Crawlee's browser fingerprinting.

## Data quality: catching broken selectors

Parsers return loosely typed objects, and each site's Zod schema validates them. A broken selector therefore shows up as validation failures instead of a crash or silently bad data. When a job finishes, it is **flagged** (`jobs.flagged = true`, `flag_reason` set, and a pino `warn` logged) if either:

- pages loaded fine but no items were extracted, or
- more than `MALFORMED_THRESHOLD` (default 20%) of extracted items failed validation.

A run that fetched nothing at all (every start URL out of scope or disallowed by robots.txt) is also flagged, so it never looks like a successful scrape. Valid items are still saved. To find broken scrapers: `SELECT * FROM jobs WHERE flagged ORDER BY created_at DESC;`

## API

| method & path | description |
|---|---|
| `GET /health` | 200 when Postgres and Redis respond, otherwise 503 (each check times out after 2 s) |
| `POST /jobs` | `{"target":"ruv"}` crawls the site's start URLs (and follows links if the site defines `discoverLinks`). `{"urls":[...], "followLinks"?: false}` scrapes specific URLs, routed to site modules by hostname (one job per site). Returns `202 {"jobs":[{id, site, status, href}]}`. The job is enqueued *before* its row is written, so a failed enqueue never leaves a phantom `queued` job. If Redis is unavailable the request fails fast with `503` (bounded at about 7 s: the enqueue timeout plus a check that the job did not land anyway). If only some sites could be enqueued, the response includes `failed: [...]` (with each job id, since a slow enqueue can still land). Send an `Idempotency-Key` header to make retries safe: the same key maps to the same job, so a retried request never creates a duplicate |
| `GET /jobs/:id` | DB record (status, stats, flagged, error) plus live BullMQ state. If the record hasn't been written yet, the status is built from the queue |
| `GET /items` | Filters: `site`, `q` (title contains), `since` (firstSeenAt ≥), `updatedSince`, `limit` (1–100, default 20). Paginate with `cursor` and the returned `nextCursor` (keyset pagination, stable under inserts) |
| `GET /feeds/:site.xml` | RSS 2.0 feed of the 50 newest items: `guid` = item URL, `pubDate` = firstSeenAt. Sends a weak `ETag` and answers `If-None-Match` with `304`; `Cache-Control: max-age=300` |

```bash
curl -X POST localhost:3000/jobs -H 'content-type: application/json' -d '{"target":"ruv"}'
curl localhost:3000/jobs/<id>
curl 'localhost:3000/items?site=ruv&q=reykjav&limit=10'
curl -i localhost:3000/feeds/ruv.xml
```

## Local development

```bash
cp .env.example .env        # then set USER_AGENT to something that identifies you
docker compose up --build   # postgres, redis, migrations, api (:3000), worker
```

Or run the app on your host against the compose databases:

```bash
docker compose up -d postgres redis
npm install
npm run migrate
npm run dev:api      # terminal 1
npm run dev:worker   # terminal 2
```

| script | |
|---|---|
| `npm test` | vitest: parser tests on fixtures, plus API/persistence tests on PGlite (no Docker needed) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run db:generate` | generate a migration after editing `src/db/schema.ts` |
| `npm run migrate` | apply migrations |
| `npm run reparse -- ruv [--dry-run]` | re-run the current parser over the latest stored raw page for each URL |

The scheduled scrape runs hourly by default (`SCRAPE_CRON`, UTC). Schedulers are upserted idempotently every time a worker starts, and schedulers for removed sites are deleted. Set `SCHEDULE_ENABLED=false` to turn all scheduling off.

## Adding a site

1. **Inspect it first.** Open DevTools → Network → Fetch/XHR and reload. If the data comes from a JSON API, scrape that instead of the HTML: point `startUrls` at the API, set `additionalMimeTypes: ['application/json']`, and have `parse` do `JSON.parse(body)`. Only use `renderer: 'playwright'` if the content exists only after JS runs and there's no API.
2. Create `src/sites/<name>/`:
   - `schema.ts`: extend `BaseItemSchema` (`url`, `title`, optional `sourceUpdatedAt`) with site-specific fields (e.g. `publishedAt`, or `price` for a shop), which are stored in `items.data`.
   - `parser.ts`: `parse(body, url): unknown[]`, a pure function with no I/O.
   - `crawler.ts`: `{ renderer, startUrls, discoverLinks?(body, url), maxPages?, additionalMimeTypes? }`.
3. Register it in `src/sites/index.ts` (`name`, `title`, `homepage`, `domains`).
4. Save a few real pages to `test/fixtures/<name>/` and write `test/sites/<name>.parser.test.ts`. Include a "layout changed" fixture so you know validation catches breakage.

## Deployment

Both platforms run **two services from the same image**:

| service | command | notes |
|---|---|---|
| api | `node dist/api/index.js` | public, health check on `/health`, `PORT` from the platform |
| worker | `node dist/worker/worker.js` | no public port; needs a stop timeout longer than `SHUTDOWN_TIMEOUT_MS` (25 s) |
| migrations | `node dist/db/migrate.js` | runs as the release / pre-deploy command |

Both services need `DATABASE_URL`, `REDIS_URL`, `USER_AGENT`, and `PUBLIC_BASE_URL` (the API's public URL, used for feed links). Every other variable has a default; see `.env.example`.

**Graceful shutdown:**
- **Worker.** On SIGTERM or SIGINT, the worker stops taking new jobs and interrupts running crawls (in-flight requests finish). Interrupted jobs are moved back to the queue (delayed 5 s) **without consuming a retry attempt**, so routine deploys can never fail a job permanently. The process then closes Redis and Postgres and exits. If that takes longer than `SHUTDOWN_TIMEOUT_MS`, the worker force-closes; the job's lock then expires and BullMQ's stalled-job check puts it back in the queue (note that BullMQ fails a job after it stalls more than once, so keep the platform's kill timeout above `SHUTDOWN_TIMEOUT_MS`).
- **API.** The API stops accepting connections and drains in-flight requests before exiting.

**Redis.** BullMQ needs `maxmemory-policy noeviction`. Eviction silently drops jobs.

### Railway

1. Create a project, then **+ New → Database → PostgreSQL** and **+ New → Database → Redis**.
2. **+ New → GitHub repo** (this repo) for the API service. Under *Settings → Config-as-code*, set the path to `railway.api.json`. It builds the Dockerfile, runs migrations as the pre-deploy command, sets the start command, and adds the `/health` health check. Under *Networking*, generate a domain.
3. Add the same repo again as a second service, named **worker**, with config path `railway.worker.json`. Don't give it a domain or health check.
4. Set the variables on **both** services, using reference variables:
   ```
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   REDIS_URL=${{Redis.REDIS_URL}}
   USER_AGENT=my-scraper/1.0 (+https://mysite.example/bot)
   PUBLIC_BASE_URL=https://${{api.RAILWAY_PUBLIC_DOMAIN}}
   ```
   On the worker, set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=30` (if `drainingSeconds` in the config file isn't picked up) so Railway waits for the graceful shutdown before killing it.
5. Scale workers horizontally with *Replicas*. The rate limit and the schedulers are shared through Redis, so more replicas never means more requests per domain than configured.

### Fly.io

`fly.toml` defines **one app with two process groups** (`api`, `worker`), a `release_command` for migrations, an HTTP check on `/health` for the API only, `kill_signal = "SIGTERM"`, `kill_timeout = 30`, and a larger VM for the worker (for Chromium).

```bash
fly launch --no-deploy --copy-config          # set the app name/region in fly.toml
fly postgres create   # or: fly mpg create (Managed Postgres); then `fly postgres attach` sets DATABASE_URL
fly redis create      # Upstash Redis; disable eviction, then:
fly secrets set REDIS_URL='redis://default:...@fly-xxx.upstash.io:6379' \
                USER_AGENT='my-scraper/1.0 (+https://mysite.example/bot)' \
                PUBLIC_BASE_URL='https://<app>.fly.dev'
fly deploy
fly scale count api=1 worker=2
fly logs
```

Fly's private network is IPv6. The Redis client connects dual-stack (`family: 0`), so `*.internal` and Upstash hostnames work.

## Testing & verification

```bash
npm run typecheck && npm test
docker compose up --build
curl localhost:3000/health
curl -X POST localhost:3000/jobs -H 'content-type: application/json' -d '{"target":"ruv"}'
docker compose logs -f worker      # robots.txt, then the feed: 1 request per run
curl 'localhost:3000/items?site=ruv&limit=5'
ETAG=$(curl -sI localhost:3000/feeds/ruv.xml | grep -i etag | cut -d' ' -f2 | tr -d '\r')
curl -si -H "If-None-Match: $ETAG" localhost:3000/feeds/ruv.xml | head -1   # 304
```

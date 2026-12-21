# Creator Email Finder

Creator Email Finder is a Wayo Ads workspace for discovering YouTube creators, storing channel metadata from the official YouTube Data API, and collecting professional email addresses that are already published on permitted public pages. It does not guess emails, invent creator records, or mark an address verified unless a configured provider says so.

## What it does

- Search YouTube by keyword, niche, country, subscriber range, language, and recent activity.
- Store channel IDs, titles, descriptions, thumbnails, public statistics, and the country only when YouTube provides it.
- Find an official website from links the creator published. Social profiles and link hubs are not treated as that website.
- Read `robots.txt`, then fetch a limited number of public contact pages.
- Extract published addresses and mailto links, drop placeholders, and keep the source URL.
- Import and export CSV, with formula-injection protection on export.
- Run discovery, import, email finding, verification, and export as BullMQ jobs.
- Show dashboard numbers from PostgreSQL. An empty database shows zeros.

The YouTube Data API does not expose the business email behind YouTube's contact button. An address found in the public channel description is labeled as description text, not as a YouTube contact-email result.

## Requirements

- Node.js 22 or newer
- PostgreSQL 16+ and Redis 7+, or Docker Compose. BullMQ rejects Redis 3.x, including the old Windows port that listens on 6379.
- A YouTube Data API v3 key for discovery
- Optional ZeroBounce, NeverBounce, or Hunter keys

On a machine without Docker, this repository can start a local PostgreSQL with `npm run db:start`. Redis must already be running.

## Setup

```bash
cp .env.example .env
```

Fill in `AUTH_SECRET`, `DATABASE_URL`, `REDIS_URL`, and `SEED_ADMIN_PASSWORD`. Generate a secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Start PostgreSQL and Redis, then change `DATABASE_URL` to port `5433` when you use `npm run db:start` instead of Docker:

```bash
npm install
npx prisma migrate dev
npm run db:seed
npm run dev
npm run worker
```

Open `http://localhost:3000` and sign in with `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD`.

Docker Compose starts Postgres, Redis, the web process, and the worker:

```bash
docker compose up --build
```

Apply migrations inside the web container before the first sign-in:

```bash
docker compose exec web npx prisma migrate deploy
docker compose exec web npm run db:seed
```

## Environment

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | PostgreSQL connection |
| `AUTH_SECRET` | Yes | Auth.js session signing, at least 16 characters |
| `APP_BASE_URL` | Yes | Public URL, also used in the crawler user agent |
| `REDIS_URL` | For jobs | BullMQ queue. Without it, job routes return a configuration error |
| `YOUTUBE_API_KEY` | For discovery | Official YouTube Data API v3 key |
| `EMAIL_VERIFICATION_PROVIDER` | No | `none`, `instantly`, `zerobounce`, or `neverbounce` |
| `EMAIL_VERIFICATION_API_KEY` | With a provider | Provider credential (Instantly API key with `email_verifications:all`). The app never sends a test email |
| `CONTACT_PROVIDER` | No | `none` or `hunter` |
| `CONTACT_SEARCH_API_KEY` | With Hunter | Hunter domain-search key. Name-based guessing is not used |
| `MAX_PAGES_PER_DOMAIN` | No | Default 10 |
| `REQUEST_TIMEOUT_MS` | No | Default 10000 |
| `MAX_CONCURRENT_JOBS` | No | Worker concurrency, default 5 |
| `YOUTUBE_DAILY_QUOTA` | No | Local budget check, default 10000 units |
| `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` | For seed | Initial administrator |

Settings shows whether each integration is configured. It never displays secret values.

## Processes

- `npm run dev` — Next.js app
- `npm run worker` — BullMQ worker. Keep this running or jobs stay queued
- `npm run db:start` — user-space PostgreSQL on `LOCAL_POSTGRES_PORT` (default 5433) when Docker is not available. The cluster is created with UTF-8 so channel titles and descriptions can be stored. Point `DATABASE_URL` at that same port. If the port is already taken, pick another one in both places.
- `npm run test` — unit tests with mocked external services
- `npm run lint` — ESLint
- `npm run build` — production build

Health check: `GET /api/health`. Database failure returns 503. Redis failure returns 200 with `"status": "degraded"` so the site can still explain that jobs are unavailable.

## YouTube quota

`search.list` costs 100 units. `channels.list` and `videos.list` cost 1 unit per request. The discover form estimates the cost and refuses a search that would pass `YOUTUBE_DAILY_QUOTA` based on usage this app has recorded. Quota exhaustion stops the job and leaves a partial result instead of retrying immediately. A default Google project quota is 10,000 units per day.

Search `regionCode` only biases results. A channel's country stays empty when YouTube does not send `snippet.country`. Hidden subscriber counts stay null.

## Email discovery limits

Outbound fetches allow public HTTP and HTTPS on ports 80 and 443. Localhost, private networks, link-local addresses, and cloud metadata addresses are refused, including after redirects. Responses over 1 MB and unsupported content types are dropped. Each domain is requested one at a time, with a gap of `DOMAIN_REQUEST_INTERVAL_MS`. `robots.txt` disallow rules are followed. If `robots.txt` cannot be read, that site is skipped. The crawler does not log in, solve CAPTCHAs, or bypass paywalls.

Syntax validation only checks the shape of an address. Verification status changes only through the allowed status transitions and a configured provider response.

## CSV

Imports accept `channel_id`, `channel_name`, `channel_url`, `video_url`, `country`, `subscriber_count`, `website_url`, and `email`. Headers can be mapped before the job starts. Duplicate channels can be skipped, updated, or merged. A downloadable error report is saved for failed rows.

Exports use the columns `channel_name`, `channel_id`, `channel_url`, `country`, `niche`, `subscriber_count`, `official_website`, `business_email`, `email_status`, `email_source_url`, and `email_discovered_at`. Values that start with `=`, `+`, `-`, `@`, or a tab are prefixed so spreadsheet apps do not treat them as formulas.

### Continuous ICP harvest (worker, no CSV)

The worker never stops filling the ICP catalog. Every **30 minutes** it queues one `HARVEST_ICP_CHANNELS` job (a run can last up to 45 minutes, and a tick that finds one still running skips), which:

1. takes the **taxonomy slice that waited longest** (one domain × one country out of ~100 domains and 14 markets, so every pair is visited before any is repeated),
2. searches that slice **by video** through **Invidious** — the YouTube Data API quota is never spent — with the market's own wording first (`lib/youtube/market-aliases.ts`: `mode` in DE, `moda` in IT, `finanças pessoais` in PT…), and keeps the **authoring channels** of the hits, so the candidates are creators who publish about the topic rather than shops named "… Streetwear",
3. keeps PUBLIC 5k–1M channels **placed in that market** — the About country first, then the places the channel names in its description and upload titles (`resolveHarvestCountry`, the same two evidences `matchesSearchCountry` uses),
4. crawls each one for a **public contact** (email or social profile),
5. writes it **straight to PostgreSQL** — channel, ICP, domain, contact, embedding, language/view criteria.

There is no CSV and no second import job. The channel is written only once its contact is known, so nothing is created and then deleted for having no address. A slice never stored twice: the catalog is checked before the crawl.

Bounds, so the instance is never hammered:

- **1000 channels per run** (a ceiling, not a target), **60 search calls per run** (hard ceiling 200), **45-minute run cap**, tick every **30 minutes** — the next tick takes another slice. Calls go **depth first**: two consecutive pages of one query before changing query, because page 1 of six queries repeats the same top channels. A page that comes back with fewer than 5 rows widens that term to a worldwide search (a small market starves a niche query when it is pinned to its region) and the country filter still decides.
- **One call starts every 250 ms, shared by every worker** (`HARVEST_CALL_GAP_MS`, override with the same env var). This is the dial that decides how many channels a run can walk, and it is a *rate*, not a pause per candidate: with 8 workers (`HARVEST_CONCURRENCY`), a per-worker 600 ms pause would be a call every 75 ms. Three calls per candidate — one channel browse, then up to two reads of the public About tab for the declared country — so **1000 candidates is 3000 calls ≈ 12.5 min** at 250 ms (`harvestFloorSeconds` in `lib/jobs/harvest-pace.ts`). Raise the gap if the log shows 429 / 503 and runs keep cooling down; at 600 ms the same slice takes 30 min and no longer fits the cap.
- **8 candidates crawled at once.** The browse and the About read are paced globally above; the contact crawl of the creators' own sites is limited per host on its own (`DOMAIN_REQUEST_INTERVAL_MS`), so concurrency adds no load to a single site.
- **Three consecutive calls that add no new channel end the search.** That is what makes a large page budget safe: a slice that has exhausted its market leaves after a few calls instead of reading the rest of the budget. Most slices never approach 1000 — a broad niche in the US can, "modest fashion in BE" cannot. The log prints `calls` (spent), `plannedCalls` and `dryStop`.
- **How many candidates a slice yields** is decided by the search, not by the 1000-channel ceiling: one Invidious page is 20 *videos* but only a handful of distinct creators (SE: 13 rows for 3 calls, 6 channels; PT: 12 channels). Sixty calls is what makes a large ceiling reachable for a rich market.
- Every drop is logged with its reason (`subscriber-band`, `declared-country`, `no-contact`, `auto-topic`) and the run records the funnel: `2 kept · 24 browsed · 9 outside 5k–1M · 3 wrong country · 8 no contact · 2 already in the catalog`.
- On **429 / 503** the run stops, records a **20-minute cooldown**, and the next runs stay queued-free until it passes.
- The harvest **yields** while a Discover search or an ICP match is running: a person's job goes first.
- The run is cancelable from **Processing jobs**; the slice is retried next cycle because a cancelled run does not count as read.
- **Market wording** comes from `lib/youtube/market-aliases.ts`: each listed market carries the local translation of a taxonomy query, plus the queries whose English word *is* the local word (`shared`), plus the language for the Data API. Discover, the harvest and the ICP match (`lib/icp/search-plan.ts`) use the same tables, so the three paths search the same way. A test fails if a domain query is neither localized nor declared shared for a market that does not publish in English; adding a market is a data edit.
- **The ICP match searches one market at a time, never one phrase list in many languages.** `icpSearchPasses` gives each requested market its own wording (local alias first, then the canonical English concept) and the `relevanceLanguage` that wording is written in. A phrase list spread over the brief's languages used to pair a Spanish phrase with `relevanceLanguage: fr`, so the channels that came back spoke neither. With no location on the brief there is no market to read a language from: one worldwide pass runs in the brief's own language. The concepts stay canonical English (the domain taxonomy query first, then DeepSeek's subdomains), so `searchQueries` means the same thing for every brief.
- **The harvest searches videos only** (`harvestSearchPasses`). `audienceSearchPasses` gives a wide band a `type: "channel"` first pass, and a channel search matches the words in a channel's *name* — it returns shops and labels called "… Streetwear" with a few hundred subscribers, which the country filter then rejects. A video search matches what a channel publishes.
- **`relevanceLanguage` is only read by the YouTube Data API.** The Invidious client sends `region` and `sort_by`; its API has no relevance-language parameter, so on the Invidious path locality comes from the query wording alone.
- **Comments are read through Invidious too.** `listCommentTexts` calls `/api/v1/comments/<videoId>` and keeps only what the **creator** wrote (matched on `authorId`, never the audience's), the same signal the Data API path uses. It costs one request per video, so the harvest caps it at **4 videos per channel** while a single import can afford the full 30. An instance with comments disabled answers 404/500 and the read simply falls back to titles and descriptions; a 429/503 still stops the slice.
- **Country is still read from declarations, descriptions and titles**, never comments: a creator's own replies rarely name their country, so they buy nothing there and would contradict the "4 requests" budget.

Progress shows in **Processing jobs**, on the **Dashboard** card, and under **Import CSV → On the server**.

### Nightly creator pool (worker)

Between **01:00 and 05:59** the worker queues one `DISCOVER_CREATORS` job every 30 minutes to thicken the thinnest part of the catalogue. It reads the **same slices as the harvest** — one domain × one market out of `SLICE_COUNTRIES` — and picks the one with the least usable stock, then the one filled longest ago. A run spends at most **8 `search.list` calls** (`FILL_RUN_UNITS` ÷ 100), reads **2 pages per wording** with the market's wording first and the English concept after it, and searches **videos only** (`harvestSearchPasses`), like the harvest.

Three things used to make these runs bring nothing, and each is fixed:

- **One market for every run.** The pool searched `US` only, with the taxonomy's single English query, so every night answered with the same result set. The slice is now a domain *in a market*: the stock is counted per market and the thinnest one is read, which is also the market nobody has searched for that domain.
- **Stopping on page 1.** Topicality was measured on the channels the run *kept*, so a page of channels already in the catalogue counted as an empty page, and two of those ended the search before page 2 — the only page a nightly repeat ever reached. It is now measured on the page's own hits (title and description arrive with the search, no extra call), so a page of known channels continues, and the scan reaches the deeper pages where new creators live.
- **Borrowing from stock.** A fill reused up to half its lot from creators already stored, picked by `relevanceScore`. Those are already counted in the slice's `usable` figure, so the job reported successes while the stock it was meant to raise stayed flat, and the same five creators came back every night. A fill now only ever adds channels that were not stored yet.

A slice that yields nothing honest leaves the pool empty-handed, and the `usable` count of the next thinnest slice sends the next tick elsewhere.

An administrator can **pause, resume, or start a run now** from the **Dashboard → ICP harvest** card. Pause is a row in `AppSetting` (`harvestIcp.paused`), so it survives a worker restart; a run in flight is cancelled within seconds instead of finishing its slice. Resuming queues a slice immediately rather than waiting for the next tick.

A start that queues nothing now says why, beside the button — the previous version returned `200` with no run and left the card unchanged. A **rate-limit hold** (`harvestIcp.cooldownUntil`) can be lifted from the same card ("Clear the hold" → confirm), which clears the row and takes a slice at once; the clear is audited (`harvest.clear-cooldown`). A run the worker abandoned — the row stays `RUNNING` after a rebuild and BullMQ never retries it (`attempts: 1`) — is recovered instead of blocking the sweep forever: `RUNNING` past the run cap + 5 min, or `QUEUED` past 15 min, is closed as `CANCELLED` with "Recovered: the worker stopped before this run finished."

Start a run immediately after a deploy with:

```bash
docker compose exec -T web npm run harvest:icp
```

On Docker Compose the **worker** container must share the Invidious Docker network (`invidious_default`) so lookups reach `http://invidious:3000`. A public instance may ask for a longer pause: raise the gap in `lib/jobs/harvest-icp.ts` or point `INVIDIOUS_INSTANCE` at your own.

If nothing starts: check the worker (`docker compose logs worker`), Redis, and that `INVIDIOUS_INSTANCE` is set. Apply the Prisma migration that adds `HARVEST_ICP_CHANNELS` before the first run (`npx prisma migrate deploy`).

`ICP_REQUIRE_CONTACT` is gone: a channel without a contact is never stored, in any mode.

### Hugging Face ingest (scheduled job)

`import:hf-ingest` fills the catalog from the public **ScrapeExchange/youtube-channel-40m-plus** dataset: rows are read at random offsets over HTTP (the 43.9 GB Parquet file is never downloaded), filtered on the dataset's own subscriber band and markets, then each channel is browsed and kept only when it passes the same bar as the harvest. It writes through `storeHarvestedChannel`, so a channel arrives with its **ICP profile, domain, match criteria and embedding** — there is no second import.

The dataset name is upstream (`lib/hf/sample.ts`) and scrape.exchange renames it on republish: when `https://datasets-server.huggingface.co/is-valid?dataset=<name>` says `"The dataset has been renamed"`, every page answers the same way, so the run fails with that message instead of sampling nothing for hours. Bump `HF_DATASET` and `TOTAL_ROWS` together.

The same pipeline also runs as a tracked job, so it appears on the dashboard and in Processing jobs, with a progress bar, a cancel button and stale-run recovery:

```bash
# the run the worker repeats
docker compose exec -T web npm run ingest:hf
docker compose exec -T web npm run ingest:hf -- --target=500 --countries=FR,BE
```

The worker **repeats it every hour** (`HF_INGEST_CRON`, default `0 * * * *`; set it to `off` to keep the run manual; **changing it needs a worker restart**, the scheduler is registered at boot). Hourly is deliberate: each tick continues where the previous run's budget stopped, and the channels already stored are skipped for free, so small frequent slices move the catalog better than four large ones. A tick that lands during a run is skipped rather than queued, and is skipped with the reason when: no catalog source is configured, the ingest is already queued or running, or the previous run started less than `HF_INGEST_MIN_GAP_MS` (30 minutes) ago. The harvest is not a reason: the ingest slows down while it reads the same instance instead of standing aside.

**How many channels a run asks for is set on the card** ("Channels per run", up to 50,000). The value is saved in `AppSetting` (`hfIngest.target`), so the scheduler, the card's button and `npm run ingest:hf` all read the same number and it survives a restart. `HF_INGEST_TARGET` is only the default used until someone saves a value. A run stops early when it has browsed them all, so a small number is a short top-up.

There is no small ceiling: the size of a run is a **budget**, not a constant. A run gets `10 min + sampling pages × 800 ms + 3 s × channels` (`HF_INGEST_MS_PER_CHANNEL`), capped at 12 hours, and samples `50 rows per requested channel` from the dataset (about one row in 37 survives, so a 5,000-channel target needs ~1,850 pages; the old 20-row assumption capped it near 2,700). Past that budget it stops as `PARTIALLY_COMPLETED` and the next tick continues — the channels already stored are skipped for free, so a 20,000-channel pull is simply spread over several runs. The same budget decides when a run is old enough to be recovered as dead, so a large run is not called stale at the moment a small one would be.

**An early stop keeps its sample.** Budget, rate limit, dead source: the remaining channels stay in `JobCandidate` and the next tick re-queues that same row, so it resumes at the first channel it had not browsed instead of drawing a new sample and paying for the sampling phase again. The requested size decides: the same target continues the stopped run, a different one starts a new run, because a changed number means the operator changed their mind. `COMPLETED`, `CANCELLED` and `FAILED` rows drop their sample — there is nothing left in them to browse.

A long run does **not** stop for another job. While the *harvest* reads the same instance it drops to one request per `HF_INGEST_SLOW_GAP_MS` instead of ending, then takes its normal pace back; a Discover search or an ICP match never slows it at all. `HF_INGEST_YIELD_STOP=1` brings the old hard stop back — the run ends as soon as the harvest starts, as `PARTIALLY_COMPLETED`, keeping what it stored.

Budget the cadence against the source, not the clock. With **Invidious** there is no quota: the only limit is the request gap (`HF_INGEST_CALL_GAP_MS`), so 1,000 channels cost about 12 minutes of paced calls and 10,000 about 2 hours (the card shows this estimate while you type the target). On the **YouTube Data API** each channel costs about three units (one browse, one uploads page, one videos page) and a default day is 10,000 units, so 1,000-channel runs fit about three times a day; past that the run stops as `PARTIALLY_COMPLETED` with the reason and the next day resumes.

The card is **Dashboard → Hugging Face ingest** (admin-only). It shows whether the schedule is on, why the next tick would pass, and the last run; the button starts a run on demand and Cancel stops it between candidates, keeping what was already stored. Its rows are a background type (`BACKGROUND_JOB_TYPES`), so they stay out of the operator list — `?type=INGEST_HF_CHANNELS` still lists them.

Two properties make it cheap next to the harvest: the dataset carries the channel's country, so the About read is skipped (`--verify-country` puts it back on the script), and the links the creator declared are handed to the contact crawl as the candidate website. It still reads through the **catalog source Settings chose** — Invidious, or the YouTube Data API at 1 unit per browse. On the Data API, 1000 channels is well inside a default day; set `YOUTUBE_DAILY_QUOTA` if it is lower, or point `INVIDIOUS_INSTANCE` at your own.

The dataset-server rate-limits anonymous IPs hard (a few hundred pages exhaust the bucket for hours): set `HF_TOKEN` (a free read token) before a large run. Pacing for the job is separate from the harvest — `HF_INGEST_CALL_GAP_MS` (250), `HF_INGEST_CONCURRENCY` (8), `HF_INGEST_COMMENT_VIDEOS` (0) — so one run can be gentler than the sweep. The gap is a rate on the instance whatever the concurrency: raising `HF_INGEST_CONCURRENCY` does not send more requests per second. The foreground script keeps `HARVEST_CALL_GAP_MS` / `HARVEST_CONCURRENCY`.

A browse that answers 429 / 503 / a timeout is **retried**, not fatal: the batch shares one 60 s cooldown (`HF_RETRYABLE_ATTEMPTS`, `HF_RETRY_COOLDOWN_MS` in `lib/hf/enrich.ts`), each candidate gets two more attempts, and only a wall that survives them ends the run. The summary then says which wall it was — `rate-limiting` for 429/503, `timeouts` for a source that stopped answering — and the channel stays pending for the next run. A cooldown that would outlive what is left of the run stops it instead of sleeping through the budget.

If nothing starts: check the worker (`docker compose logs worker`), Redis, and a catalog source (`INVIDIOUS_INSTANCE` or `YOUTUBE_API_KEY`). Apply the Prisma migration that adds `INGEST_HF_CHANNELS` before the first run (`npx prisma migrate deploy`).

## Data retention and backups

Administrators set export and creator retention under Settings. Creator retention of 0 keeps records until a person deletes them. The worker removes expired export files.

Back up PostgreSQL with `pg_dump` on a schedule and keep the dump off the app server. Redis only holds the job queue and can be recreated; the durable job state is in PostgreSQL. The `data/exports` and `data/uploads` directories contain files and should be included in the server backup if those files must be retained.

```bash
pg_dump "$DATABASE_URL" --format=custom --file=findmail.dump
```

Deleting a creator removes the stored channel and its email rows. Audit events record sign-in, discovery, import, export, deletion, and settings changes without copying message contents.

## Tests

Automated tests mock YouTube, verification providers, and page fetches. Production clients live in `lib/youtube/client.ts` and `lib/email/providers.ts` and are not replaced by those mocks at runtime.

```bash
npm test
```

## Troubleshooting

- **Jobs stay queued.** Redis is running, but `npm run worker` is not. The job page says so.
- **Discovery says the YouTube key is missing.** Set `YOUTUBE_API_KEY` and restart both the web app and the worker.
- **Verification returns 503.** Choose `zerobounce` or `neverbounce` and set the API key. Addresses are left unchanged.
- **A website was skipped.** The host blocked the request, `robots.txt` disallows the path, or the URL is not public HTTP(S).
- **Sign-in fails after seed.** Confirm `DATABASE_URL` points at the database you migrated, then run `npm run db:seed` again.
- **Prisma client errors after a schema change.** Run `npx prisma generate` and restart the worker.

## Project layout

- `app/` — App Router pages and route handlers
- `components/` — dashboard shell and table
- `lib/` — YouTube, email discovery, CSV, jobs, and auth
- `worker/` — separate BullMQ process
- `prisma/` — schema, migrations, and seed
- `tests/` — unit tests

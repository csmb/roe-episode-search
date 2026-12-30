# AGENTS.md

Searchable archive of the Roll Over Easy podcast. Live at rollovereasy.org.

## Directory Map

```
roe-episode-search/
├── roe-search/                # Cloudflare Worker — search frontend + API
│   ├── src/
│   │   ├── index.js           # All routes (search, audio proxy, admin, the photo and vendor files)
│   │   ├── frontend.html      # Homepage (On This Day, shared-clip card, audio player)
│   │   ├── episodes.html      # Browse all episodes
│   │   ├── guests.html        # Guest directory (not linked from the menu)
│   │   ├── admin.html         # Admin panel (password-protected: guest mgmt, search)
│   │   ├── map.html           # Places map: every place a pin on the Tiny SF globe (in a frame), search, place cards
│   │   ├── mini-globe.js      # The episode cards' mini-maps: globe pictures from one hidden globe; flat map fallback; the list of every place
│   │   ├── chapters.js        # The episode cards' "Chapters" list: opens a card's toggle, fetches and lists; a tap plays
│   │   ├── chapter-list.js    # The API's chapters: the stored JSON as a list, and a count that never fails a query
│   │   ├── http.js            # Request helpers: rate-limit keys (IPv6 by /64), path IDs, byte ranges, If-Range
│   │   └── vendor/            # Leaflet 1.9.4 and Fuse 7.0.0, served by the Worker (versioned names, cached for good)
│   └── public/                # Static files, answered without running the Worker (Workers static assets)
│       ├── _headers           # Their headers: the globe's files kept for good, framed by this site only
│       ├── favicon.ico, icon-192.png, apple-touch-icon.png  # The site's icon (Noto Emoji's ☕, Apache 2.0); real files so Google shows it
│       └── globe/             # Tiny SF's globe page + three.js, copied in by scripts/sync-globe.sh (versioned names)
├── roe-pipeline/              # Cloudflare Worker — serverless episode processing
│   └── src/
│       ├── index.js           # Queue consumer (+ its dead-letter queue) + /process and /status (bearer token)
│       ├── ingest-log.js      # D1 ingest_log: what became of each upload and run (the admin page's Uploads tab)
│       ├── notify.js          # The owner's notice when a run ends (NOTIFY_URL: an ntfy topic or a Slack webhook)
│       ├── pipeline.js        # EpisodePipeline DO, one per show date: one step (or chunk) per alarm, retries, resume
│       ├── parts.js           # Which files make the show: parts, copies, what to wait for
│       ├── mp3-join.js        # Join a split show's parts into one MP3 in R2, with a new Xing header
│       ├── transcribe.js      # Workers AI Whisper (large-v3-turbo), six minutes of audio at a time; long lines split at word times
│       ├── whisper-prompt.js  # Spelling hints sent to Whisper with every request
│       ├── mp3-frames.js      # MPEG frame parsing: cut and join MP3s on frame boundaries
│       ├── gap-retry.js       # Re-send 5+ minute holes as 3-minute clips
│       ├── coverage.js        # Does a transcript cover its recording (checked before it's accepted or seeded)
│       ├── split-lines.js     # Lines over 10 s cut at their word times (Workers AI's run-on lines)
│       ├── clean-segments.js  # Loop/hallucination/wrong-language/invented-address/subtitle-credit cleaning; word corrections
│       ├── summary.js         # GPT-4o-mini title/summary/guests (writes nothing)
│       ├── seed-db.js         # One D1 batch: episode row + segments (+FTS) + guests
│       ├── embeddings.js      # Workers AI embeddings (45s window, 35s step)
│       ├── guest-start.js     # "Skip to interview" time
│       ├── chapters.js        # GPT-4o-mini chapters: 10–20 times and titles from the transcript (writes nothing)
│       ├── places.js          # GPT-4o-mini places + Nominatim geocoding
│       ├── place-mentions.js  # Where a transcript names a place; each place's quote for the map
│       ├── hosts.js           # The hosts' names (never guests); the site imports it too
│       ├── limits.js          # Time limits for outside calls; which failures are worth retrying
│       ├── stored-lists.js    # Long lists in Durable Object storage, paged under the 128 KiB cap
│       └── parse-episode-id.js # Filename → episode ID
├── scripts/                   # Local tools (Node.js 24.2+)
│   ├── process-episode.js     # Local pipeline: transcribe (whisper.cpp or --engine workers-ai) → seed → embed → summary → chapters → upload
│   ├── transcribe.js          # Workers AI Whisper (REST) with roe-pipeline's code, resumable chunk by chunk
│   ├── transcript-file.js     # Writes transcripts/<id>.json the same way for both engines (meta, loops, re-transcribe list)
│   ├── remote-cloudflare.js   # Workers AI + Vectorize stand-ins over the REST API (paced), for roe-pipeline's embeddings code
│   ├── vector-ids.js          # The search index's IDs by episode: one listing per run, waiting for Vectorize's queue
│   ├── generate-embeddings.js # Make the search index match D1's lines: dry run, --yes, --orphans, --resume (the rebuild)
│   ├── process-all.js         # Batch runner with checkpoint/resume; falls back to a date's next recording
│   ├── discover-episodes.js   # Scan directory, parse filenames, a date's file and its alternates
│   ├── generate-summaries.js  # Regenerate AI summaries
│   ├── rewrite-summaries.js   # Rewrite only the summary text (repaired episodes): dry run, review file, --apply --yes
│   ├── generate-chapters.js   # Chapters for the episodes without them, or a redo: plan, dry run to a file, --apply --yes
│   ├── summary-engines.js     # Its summary-only prompt; GPT-4o-mini or a local model through Ollama
│   ├── cleanup-places.js      # Remove false positive places from D1
│   ├── prune-place-links.js   # Remove map links whose show never names the place (plan, then --apply --yes)
│   ├── redo-places.js         # Redo one episode's places with roe-pipeline's code
│   ├── sync-globe.sh          # Copy Tiny SF's globe (~/code/tiny-sf) into roe-search/public/globe/ for the map page
│   ├── delete-episode.js      # Back up, then remove an episode from D1 and Vectorize (--yes)
│   ├── episode-backup.js      # Back up an episode (with restore SQL) before a delete or merge
│   ├── repair-archive.js      # Redo damaged transcripts from a worklist: stage, check, then publish one at a time
│   ├── scan-transcripts.js    # Read-only scan of D1's transcripts (loops, holes, early stops, junk, durations)
│   ├── clean-junk-lines.js    # Delete junk lines in D1 by rule (echo, loops, urls), then redo the embeddings (dry run unless --yes)
│   ├── repair-missing-m4a.js  # Make the .m4a of shows that have only their MP3 (after each Thursday; dry run unless --yes)
│   ├── transcript-checks.js   # The checks those three share (and the old prompt's terms)
│   ├── fill-interview-times.js  # After a repair: empty, 60:00 or sign-off interview times from the detector (dry run unless --yes)
│   ├── reanchor-place-quotes.js # After a repair: place-quote times moved to where the quotes are now (dry run unless --yes)
│   ├── fix-spellings.js       # The word corrections applied to D1's existing lines (dry run unless --yes); --spared puts the real word back
│   ├── repaired-episodes.js   # What those two share: --only / --from-repair / --all, D1 lines a page at a time
│   ├── test/                  # node:test files for the scripts' own logic
│   ├── archive/               # Retired one-off scripts, reference only (see its README)
│   └── ...                    # ~15 more utility scripts
├── schema.sql                 # D1 schema (episodes, segments, FTS5, guests, places, ingest log)
├── transcripts/               # Generated JSON transcripts (local only)
└── docs/superpowers/          # Design specs and plans (local only: git ignores this folder)
```

The MP3 archive (661 files) is outside the repo, in iCloud Drive at
`~/Library/Mobile Documents/com~apple~CloudDocs/BFF.fm/Roll Over Easy/All episodes/`.

## Component Quick Reference

| Component | Entry Point | Purpose | Infra |
|-----------|-------------|---------|-------|
| **roe-search** | `roe-search/src/index.js` | Search frontend + API. Serves HTML pages, FTS5/semantic search, audio streaming, admin endpoints | D1, R2, Vectorize, Workers AI |
| **roe-pipeline** | `roe-pipeline/src/index.js` | How new episodes arrive. R2 upload → queue → one Durable Object per show date, which waits 10 minutes for more parts, joins a show that came in parts, then runs transcribe → summary → seed → embed → guest-start → chapters → places → place quotes, with retries and resume | D1, R2, Vectorize, Workers AI, OpenAI |
| **scripts** | `scripts/process-episode.js` | Local processing (whisper.cpp or Workers AI + ffmpeg). It imports roe-pipeline's code for transcription (Workers AI), cleaning and loops, file names, summaries, embeddings, interview times and chapters, so both pipelines give the same results; no places or place quotes (redo-places.js does those) | D1, R2, Vectorize, OpenAI |
| **D1 database** | `schema.sql` | SQLite: episodes, transcript_segments, transcript_fts (FTS5), episode_guests, places, place_mentions, place_narratives, ingest_log | |
| **R2 bucket** | `roe-audio` | Audio file storage. Public URL: `pub-e95bd2be3f9d4147b2955503d75e50c1.r2.dev` | |
| **Vectorize** | `roe-transcripts` | 768-dim embeddings (cosine). Model: `@cf/baai/bge-base-en-v1.5` | |

## Rules

- Every write to production is gated by the owner: rehearse with `--local` on a scratch D1 first.
- An episode whose guests were reviewed (`guests_reviewed = 1`) keeps its title, summary, guests and interview time,
  even with `--force`, unless `--include-reviewed` is given (new AI guests then go back to the admin page's review
  queue); the same goes for `generate-summaries.js`, `backfill-guest-start.js` and `process-all.js`.
- `scripts/archive/` holds retired scripts that must not be re-run as they are: the old map build (external business
  lists matched against transcripts), which adds fake pins and common-word places, and `backfill-guests.js`, which
  overwrites reviewed guests. Guest lists are edited in the admin page.

## How To

### Run roe-search locally
```
cd roe-search && npm run dev    # http://roe.localhost:8791 (the port is pinned in package.json)
```

### Deploy roe-search
```
cd roe-search && npx wrangler deploy
npm run smoke    # checks every route the pages use on rollovereasy.org; run after each deploy
```

### Run the site's tests
```
cd roe-search && npm test    # src/http.js (rate-limit keys, path IDs, byte ranges, If-Range); mini-globe.js's helpers; the cards' chapters (chapters.js, chapter-list.js); the globe copy still has what the mini-maps borrow
```

### Run roe-pipeline locally
```
cd roe-pipeline && npm run dev    # http://127.0.0.1:8793
```

### Deploy roe-pipeline
```
cd roe-pipeline && npm run deploy
```

### Run roe-pipeline tests
```
cd roe-pipeline && npm test
```

### Run the scripts' tests
```
node --test scripts/test/*.test.js    # discover-episodes, process-all, the seed SQL, the repair tools' checks and plans, the summary rewrite
```

### Process a single episode (local pipeline)
```
node scripts/process-episode.js "/path/to/Roll Over Easy 2026-03-27.mp3"
# Options: --episode-id ID, --force summary,guest-start,chapters (steps to redo), --skip transcribe,seed-db,
#          --include-reviewed, --local (the local D1 copy), --engine whisper.cpp|workers-ai,
#          --no-gpu (whisper.cpp on the CPU), --accept-short (seed a transcript that stops early)
```

### Apply schema to D1
```
cd roe-search && npx wrangler d1 execute roe-episodes --remote --file=../schema.sql
```

## Where the detail lives

- `docs/processing.md`: after Thursday's show (the new show's .m4a), and before running the local pipeline on one episode or a batch.
- `docs/scratch-d1.md`: before testing a script on a scratch D1 (`ROE_PERSIST_TO`), so the test can't touch production.
- `docs/repairing-transcripts.md`: before repairing damaged transcripts, and after one, for interview times and place quotes.
- `docs/summaries.md`: before regenerating summaries or rewriting a repaired episode's summary text.
- `docs/chapters.md`: before making or redoing episode chapters (after a repair too), or changing how the cards show them.
- `docs/search-index.md`: before rebuilding or checking the search index (Vectorize), or changing how vectors are written.
- `docs/map.md`: before updating the map's globe from Tiny SF, or adding, pruning or cleaning up places on the map.

## Key Files

| File | What's In It |
|------|-------------|
| `schema.sql` | D1 schema — episodes, transcript_segments, transcript_fts (FTS5), episode_guests, places, place_mentions, place_narratives, ingest_log |
| `roe-search/wrangler.jsonc` | Worker config — D1, R2, Vectorize, AI bindings, the per-IP rate limits (`ratelimits`), and the static files (`assets`: `public/`, the map's globe) |
| `roe-pipeline/wrangler.jsonc` | Worker config — D1, R2, Vectorize, Durable Object, queue bindings |
| `.env` | Secrets: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, OPENAI_API_KEY, PIPELINE_TOKEN (for roe-pipeline's /process and /status). roe-pipeline's optional NOTIFY_URL is a Worker secret only |
| `r2-cors.json` | R2 CORS rules (GET/HEAD from all origins) |
| `scripts/batch-progress.json` | Checkpoint/resume state for process-all.js |
| `scripts/archive/README.md` | What the retired scripts were, and which must not be re-run |
| `docs/superpowers/specs/` | Design specs for major features (local only) |
| `docs/superpowers/plans/` | Implementation plans (local only) |

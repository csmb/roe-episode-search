# Chapters
Every episode card has a "Chapters" list: about 10–20 times and titles (at least 9), and a tap plays the show from there. They're in
`episodes.chapters` (JSON `[{"start_ms": 0, "title": "…"}, …]`, NULL = none yet), made by GPT-4o-mini from the
transcript in ~30-second blocks (`roe-pipeline/src/chapters.js`: snapped to a block start, the first at 0:00, 2+
minutes apart, the interview chapter on `guest_start_ms`; a thin transcript gets none). New shows get them from the
pipeline's `chapters` step (a soft step: a failure is a warning in the notice); `process-episode.js` makes them when
there are none (`--force chapters` to redo). For the rest:
```
node scripts/generate-chapters.js --all --plan                    # the episodes without them, size and cost; nothing asked
node scripts/generate-chapters.js --only <date|id>,… --max-cost 1  # made again; saved to transcripts/.chapters/, nothing written
node scripts/generate-chapters.js --all --max-cost 4               # every episode without chapters (about $3 for the archive)
node scripts/generate-chapters.js --apply transcripts/.chapters/<file>.json --yes
```
A run writes nothing: read the `.md` beside the `.json` (titles naming a host, or a word the transcript never says,
are listed), edit the `.json` if you like, then `--apply … --yes`: a backup in `transcripts/.backups/<date>-chapters/`
(`restore.sql`), one import that sets `chapters` only where it and the transcript are still the ones read, then a
read-back. A replaced transcript clears its chapters (`seedSQL`, the Worker's seed, `merge-episode.js`); the repair
leaves them empty, so run `--all` after a repair, once `fill-interview-times.js` has set the interview times (the
interview chapter lands on `guest_start_ms`). The cards send only `chapter_count` with the lists; a card's
chapters come from `/api/episode/:id` when its toggle first opens (`roe-search/src/chapters.js`, served at
`/chapters.js`). The column has to be on production D1 before any of this, the scripts included
(`scripts/archive/migrations/2026-10-18-episode-chapters.sql`): `seedSQL`, `merge-episode.js` and the Workers all write it.

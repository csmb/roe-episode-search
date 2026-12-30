# Repair damaged transcripts
```
node scripts/repair-archive.js --worklist repair-worklist.csv --dry-run      # plan, audio, GPU time, cost
node scripts/repair-archive.js --worklist repair-worklist.csv --acts T        # a stage (or --only <dates>)
node scripts/scan-transcripts.js --only <dates> --m4a --json after.json      # read-only, before and after
```
The worklist's `act` column: W/O redo whole, J join a split show then redo, T install
`transcripts/.trial-2026-09-27/<id>.json`, L junk lines only (`clean-junk-lines.js`), M fix
`duration_ms`, X leave alone. Transcripts are made in `transcripts/.repair/staging/` (whisper.cpp
`large-v3-turbo` on the GPU by default; `--engine workers-ai` is paid and capped by `--max-cost`, default
$0), checked (the site's audio length first, then coverage, no loops, 80% of the old words, 70% of its
distinctive words; holes are only listed), then published one at a time: backup, install,
`process-episode.js --force seed-db` (joins: seed and upload, times moved, then embeddings), and
checks on D1 (lines, keyword search, length, reviewed fields unchanged). `--local` needs
`ROE_PERSIST_TO`; one run at a time (a lock file). A
show that fails twice is set aside and the run goes on; a publishing failure stops it. It resumes
from `transcripts/.repair/progress.json`. Joined shows' interview and quote times move by the parts
added before the site's part. Each episode's backup (`transcripts/.backups/<date>-<id>/`) undoes it:
`restore.sql`, then `generate-embeddings.js --only <id> --yes`, the old transcript and, for joins, the
old .m4a (its README.txt has the commands). Details: README,
"Repairing damaged transcripts".

After a repair (both read D1's lines as they are now; a dry run lists everything unless `--yes`):
```
node scripts/fill-interview-times.js --from-repair          # or --only <dates>, or --all; --except <dates>
node scripts/reanchor-place-quotes.js --from-repair
node scripts/fill-interview-times.js --apply transcripts/.backups/<date>-interview-times-plan/proposals.json --yes   # write what you read
```
`fill-interview-times.js` proposes the detector's time only where `guest_start_ms` is empty or
exactly 3,600,000 (60:00, the old detector's "found nothing"), that 60:00 moved by a join, or in
the last 10 minutes of a show 100+ minutes long (the old detector's sign-off pick; 60:00 when the
detector finds nothing there), reviewed episodes included; any other time stays.
`reanchor-place-quotes.js` finds each place
quote in the new lines (word for word, or 75% of its words in order; near a line naming the place
or its old time; in more than one place and none near the old time: kept) and moves only
`snippet_start_ms`, only where the old time no longer leads into the quote; it never adds or
deletes a row. `--from-repair` is every episode `transcripts/.repair/progress.json` (or
`--progress <file>`) has published or done, `--all` every episode in D1; an episode the repair is
working on is left out even with `--only`. A dry run saves its list in
`transcripts/.backups/<date>-interview-times-plan/` or `<date>-place-quotes-plan/` (there, moves.txt
is only the quotes that move), and `--apply <that list> --yes` writes it as it is (edit it first to
leave some out). Writing backs up first (`<date>-interview-times/` or `<date>-place-quotes/`:
before.json, applied.sql, restore.sql, README.txt), writes in one D1 import where the value (and
for a quote, its text) is still the one read, then reads it back. Details: README, "After a
repair: interview times and place quotes".

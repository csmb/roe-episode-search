# Test the scripts on a scratch D1
Scripts with `--local` use the local D1 copy (and local R2). With `ROE_PERSIST_TO=<dir>` that copy,
the transcripts, the backups and the warnings log all live in `<dir>` (transcripts in
`<dir>/transcripts`), and `lib.js` refuses any `--remote` wrangler call or Vectorize write, so a test
can't touch production or your own local state:
```
export ROE_PERSIST_TO=/tmp/roe-test
(cd roe-search && npx wrangler d1 execute roe-episodes --local --persist-to $ROE_PERSIST_TO --file=../schema.sql)
# …copy rows in (production SELECTs are fine), then e.g.:
node scripts/delete-episode.js <id> --local --yes
```
`process-all.js` has no `--local`: in a test run it asks the scratch D1 which episodes are done, runs
phase 2 with `--local`, and keeps its `batch-progress.json` in `<dir>`. With `--local`,
`episode-backup.js`, `delete-episode.js` and `merge-episode.js` neither read nor change Vectorize.
`generate-embeddings.js` only works on production, so it doesn't run in a test run at all.

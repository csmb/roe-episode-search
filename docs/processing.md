# Processing episodes

## After Thursday's show
roe-pipeline can't convert audio, so a new show plays from its raw MP3 (bigger, never cached, a
slower lookup) until its .m4a exists:
```
node scripts/repair-missing-m4a.js          # lists the shows without one
node scripts/repair-missing-m4a.js --yes    # converts, uploads, points audio_file at it (backup first)
```

## Process a single episode (local pipeline)
whisper.cpp can hang for good while it starts the GPU (Metal) on this Mac, with no message. So
before any work it gets a one-second test run (60 s limit), and the real run is stopped at 4x the
recording's length (8x with `--no-gpu`) plus 5 minutes. `--no-gpu` passes `-ng` and sets
`GGML_METAL_DEVICES=0`, since even `whisper-cli -ng` starts the Metal device otherwise. On the CPU it
takes about 2.5x the recording's length; on the GPU about a quarter. `process-all.js` and
`ingest-server.js` take `--no-gpu` too.

The transcript file is written by `transcript-file.js` for both engines: spelling fixes and
`findLoops` before saving, and a `meta` block (engine, settings, the recording's real length, loops,
holes, coverage). The seed step refuses a transcript that ends past its recording or stops before
90% of it unless `--accept-short`, re-seeds when D1 holds a different transcript (lines off by 20%+
or the end by 60 s+, and only from a complete file), sets `duration_ms` to the recording's real
length, and cleans an old file without `meta` the new way first (the original goes to
`transcripts/.backups/`). It replaces the lines in one D1 import (`seedSQL`, run with
`wrangler d1 execute --file`): a crash leaves the old transcript or the new one, never part of one,
and production D1 answers no other queries for the few seconds the import takes. (Staging the new
lines under a temporary episode ID would need a temporary `episodes` row for the foreign key, which
the site would list.) The embeddings step deletes the vectors a replaced transcript had and the
new one doesn't. Episodes needing another pass are listed in `transcripts/.retranscribe/episodes.json`.
With `--episode-id` and transcribe, seed-db and upload-audio skipped, no audio file is needed.

The interview time is only filled in when empty unless its step is forced. Forcing `transcribe` also
forces `seed-db`, so D1 gets the new transcript. A mistyped option or step name stops the script.

## Batch process episodes (local pipeline)
```
node scripts/process-all.js "/path/to/All episodes/" --cooldown 120 --dry-run
```
Dates recorded as several different files are skipped and listed as `MULTI-PART`: join the parts
into one file first. Episodes already complete on the site are left alone. When the quality gate
rejects a transcript, the date's next recording (discover-episodes' `alternates`: other files of
that date, not copies of the same size) is tried in the same run, under the date's episode ID. Every
rejected file is recorded (name and size) in `batch-progress.json`, and its transcript goes to
`transcripts/.rejected/`; a later run skips the date until a file it hasn't rejected appears.

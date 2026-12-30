# Summaries

## Regenerate summaries
```
node scripts/generate-summaries.js --dry-run    # lists the episodes it would do (no OpenAI calls)
node scripts/generate-summaries.js
```

## Rewrite summary text only (repaired episodes)
```
node scripts/rewrite-summaries.js --from-repair --engine ollama --plan               # episodes, size, cost; nothing asked
node scripts/rewrite-summaries.js --only <date|id>,… --engine ollama                # dry run: old and new side by side
node scripts/rewrite-summaries.js --from-repair --engine openai --max-cost 1          # GPT-4o-mini (paid), capped
node scripts/rewrite-summaries.js --apply transcripts/.summaries/<file>.json --yes     # write what you read
```
Sets `episodes.summary` and nothing else: title, guests, `guests_reviewed` and `guest_start_ms`
stay, reviewed episodes included (unlike `generate-summaries.js`). `--from-repair` takes the
episodes `transcripts/.repair/progress.json` shows as published or done; an episode the repair is
still working on is always left out. The prompt (`summary-engines.js`) is the Worker's summary
instructions asking for the summary only, with the hosts named as never guests and a reviewed
episode's guests given for their spelling; both engines get the same one. `--engine openai` runs
only within `--max-cost` (default $0: it stops after the plan); a dry run spends it too.
`--engine ollama` (default model `qwen3:30b`, free) needs the Ollama app or `ollama serve`; its
context is 32,768 tokens (`--num-ctx`), and a transcript too long for it leaves out its shortest
lines; thinking is off unless `--think`; it won't start while a whisper-cli without `-ng` is running
(the repair's, on the GPU). Ollama is called over `node:http`: `fetch` gives up after
300 s without response headers, and Ollama sends none until its whole answer is ready. The dry run
saves `transcripts/.summaries/<time>-<engine>-<model>.json` and `.md` with notes on what to check
(weather, temperatures or names the transcript lacks, a host called a guest). Writing backs up to
`transcripts/.backups/<date>-summaries/` (`restore.sql`), then one import that changes a summary
only where it is still the one the new one was made against and the transcript (its lines,
characters and end) the one it was made from, then checks. Details: README, "New summaries for
repaired episodes".

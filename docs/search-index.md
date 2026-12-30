# Rebuild or check the search index (Vectorize)
```
node scripts/generate-embeddings.js --all                        # dry run: what differs from D1 (read-only)
node scripts/generate-embeddings.js --only <id>,<id> --yes       # re-embed some episodes
node scripts/generate-embeddings.js --all --orphans --yes        # the whole index (~$1.20 of Workers AI)
```
Each episode's vectors should be exactly the windows of its lines in D1. process-episode's
embeddings step does that for one episode: it embeds the lines and length D1 has (what the site
shows, not the local file), then deletes the episode's other vectors, including any a replaced
transcript left in `transcripts/.stale-vectors/`. A vector's ID is `<episode-id>:<window start ms>`,
and the only way to find an episode's vectors is to list the whole index (about 100 requests; the
Worker's binding can't list), so each script run lists it once and keeps that snapshot up to date
as it writes (`scripts/vector-ids.js`; a merge's process-episode run lists again, and
generate-embeddings again for its closing check), and matches IDs with `isEpisodeVectorId` (exactly
`<id>:<digits>`, never a same-date neighbour). A listing that comes back short of the count the
index gave stops the script. `replaceEmbeddings` (roe-pipeline/src/embeddings.js) upserts every
window before it deletes anything, and deletes 100 IDs a call. Vectorize applies writes from a queue
(under 30 s as a rule), so a listing right after a write may not show it; generate-embeddings waits
for the queue before its closing check. Cloudflare allows 1,200 API requests per 5 minutes per user
(going over blocks every call, wrangler's too, for 5 minutes): `remote-cloudflare.js` sends at most
about 3 a second. The rebuild's backups, plan and progress go to
`transcripts/.backups/<date>-embeddings/`. See README.md, "Rebuilding the search index". Tests:
`node --test scripts/test/*.test.js` runs these tools against a stand-in for the REST API (no
network), and roe-pipeline's vitest covers `replaceEmbeddings`.

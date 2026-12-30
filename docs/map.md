# The map

## Update the map's globe
The map page shows Tiny SF's globe (`~/code/tiny-sf`, its own repo; it is also the iOS app's map) in a same-origin
frame, driven through `tinySF.*` the way the app drives it (Tiny SF's CLAUDE.md, "Framed by a web page"). After a
change there is committed:
```
scripts/sync-globe.sh    # page → roe-search/public/globe/tiny-sf-<commit>.html, three.js beside it; points map.html and mini-globe.js at it
```
It refuses uncommitted Tiny SF changes and any copy still loading from a CDN or Google Fonts, and removes the older
copy. Then `npm test` in `roe-search` (`test/globe-copy.test.js` fails if the new copy changed what the mini-maps copy or
borrow; fix `mini-globe.js`, never the copy), check `/map`, `/` and `/episodes` locally (`npm run dev`, at 390 px and
desktop), commit both, deploy, `npm run smoke`.

## Places on the map

New episodes get their places from roe-pipeline's `extract-places` step, which only keeps
names the transcript mentions (`mentionsPlace` in place-mentions.js, which the quote picker uses too:
whole words and no accents; "Dolores" counts for Dolores Park and "the Mission" for the Mission
District, but not "Golden Gate Bridge" for Golden Gate Park, "Mission Street" for the Mission
District or "Supermarket" for Market Street; a one-word short name that is an everyday word,
like "market" or "king", needs its "Street" after it). `scripts/redo-places.js <episode-id>`
runs the same code for an existing episode. `scripts/prune-place-links.js` applies the same
check to every existing link: its plan (read-only) lists the links whose show never names the
place in `transcripts/.backups/<date>-place-links-plan/` (plan.json, review.md), keeping any whose
stored quote names it; `--apply <plan.json> --yes` removes what the list still holds, then places
left with no link and their narratives, after a backup with `undo.sql`. `scripts/cleanup-places.js` removes false positives from D1: its dry run
(GPT-4o-mini) writes `scripts/cleanup_report.json`, and `--apply` deletes exactly the places
listed there (edit it first to keep any), refusing if one was renamed or removed since, after a
backup with `undo.sql` in `transcripts/.backups/<date>-cleanup-places/`.

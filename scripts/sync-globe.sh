#!/bin/sh
# Copy Tiny SF's globe (~/code/tiny-sf, its own repo) into the site for the map page: its index.html becomes
# roe-search/public/globe/tiny-sf-<commit>.html, and three.js (the version its importmap names, vendored in Tiny SF)
# goes to roe-search/public/globe/three-<version>/. Both names carry their version, so the site serves them cached for
# good (roe-search/public/_headers). map.html's frame and mini-globe.js (the episode cards' mini-maps) are pointed at
# the new copy and older copies are removed.
#
# The copy differs from index.html in two ways, as Tiny SF's own tools/sync-to-app.sh does for the iOS app:
# - three.js comes from /globe/three-<version>/ instead of jsdelivr (the site serves its libraries itself);
# - the Google Fonts links are dropped (framed with ?embed, the loader's lettering is inlined and the page's own text
#   is hidden; the map page covers the loader anyway).
# Refused: an index.html with uncommitted changes (the site would serve code no commit holds), a page that imports a
# three.js module this script doesn't copy, or a copy that still loads anything from a CDN or Google Fonts.
#
#   scripts/sync-globe.sh               # then npm test in roe-search, check /map, / and /episodes (npm run dev), commit, deploy
#   TINYSF=/path/to/tiny-sf scripts/sync-globe.sh
set -e
cd "$(dirname "$0")/.."
TINYSF="${TINYSF:-$HOME/code/tiny-sf}"
OUT=roe-search/public/globe
MAP=roe-search/src/map.html
MINI=roe-search/src/mini-globe.js
[ -f "$TINYSF/index.html" ] || { echo "no Tiny SF at $TINYSF (set TINYSF=…)" >&2; exit 1; }

ver=$(sed -n -E 's|.*"three": "https://cdn\.jsdelivr\.net/npm/three@([0-9.]+)/build/three\.module\.js".*|\1|p' "$TINYSF/index.html")
[ -n "$ver" ] || { echo "Tiny SF's index.html has no jsdelivr importmap entry for three" >&2; exit 1; }
VENDOR="$TINYSF/vendor/three@$ver"
[ -d "$VENDOR" ] || { echo "Tiny SF imports three@$ver but $VENDOR is missing" >&2; exit 1; }
if [ -n "$(git -C "$TINYSF" status --porcelain -- index.html "vendor/three@$ver")" ]; then
  echo "Tiny SF's index.html or vendor/three@$ver has uncommitted changes: commit them there first" >&2; exit 1
fi
rev=$(git -C "$TINYSF" rev-parse --short=7 HEAD)
page="tiny-sf-$rev.html"
[ "$(grep -c -E '/globe/tiny-sf-[0-9a-f]+\.html\?embed' "$MAP")" = 1 ] || { echo "$MAP has no single /globe/tiny-sf-….html?embed to point at the copy" >&2; exit 1; }
[ "$(grep -c -E '/globe/tiny-sf-[0-9a-f]+\.html\?embed' "$MINI")" = 1 ] || { echo "$MINI has no single /globe/tiny-sf-….html?embed to point at the copy" >&2; exit 1; }

T="$OUT/three-$ver"
mkdir -p "$T/addons/controls" "$T/addons/effects" "$T/addons/utils"
cp "$VENDOR/build/three.module.js" "$VENDOR/build/three.core.js" "$T/"
cp "$VENDOR/examples/jsm/controls/OrbitControls.js" "$T/addons/controls/"
cp "$VENDOR/examples/jsm/effects/OutlineEffect.js" "$T/addons/effects/"
cp "$VENDOR/examples/jsm/utils/BufferGeometryUtils.js" "$T/addons/utils/"
cp "$VENDOR/LICENSE" "$T/LICENSE.txt"

# Built outside public/, so an interrupted run can't leave a half-written page there to be published.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
sed -E \
  -e "s|https://cdn\.jsdelivr\.net/npm/three@$ver/build/three\.module\.js|/globe/three-$ver/three.module.js|" \
  -e "s|https://cdn\.jsdelivr\.net/npm/three@$ver/examples/jsm/|/globe/three-$ver/addons/|" \
  -e '/fonts\.googleapis\.com|fonts\.gstatic\.com/d' \
  "$TINYSF/index.html" > "$tmp/$page"
for m in $(grep -o -E "['\"]three/addons/[^'\"]+['\"]" "$tmp/$page" | tr -d "'\"" | sed 's|^three/addons/||' | sort -u); do
  [ -f "$T/addons/$m" ] || { echo "the page imports three/addons/$m, which this script doesn't copy" >&2; exit 1; }
done
left=$(grep -n -E 'cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com' "$tmp/$page" | cut -c1-200 || true)
if [ -n "$left" ]; then
  printf '%s\n' "$left" >&2
  echo "the copy would still load the lines above from the network; not copied" >&2
  exit 1
fi
mv "$tmp/$page" "$OUT/$page"

# map.html and mini-globe.js are pointed at the new copy before the old one goes, so neither loads a missing file.
for f in "$MAP" "$MINI"; do
  sed -E "s|/globe/tiny-sf-[0-9a-f]+\.html\?embed|/globe/$page?embed|" "$f" > "$tmp/$(basename "$f")"
  grep -q "/globe/$page?embed" "$tmp/$(basename "$f")" || { echo "couldn't point $f at /globe/$page" >&2; exit 1; }
  cat "$tmp/$(basename "$f")" > "$f"
done
for f in "$OUT"/tiny-sf-*.html; do [ "$f" = "$OUT/$page" ] || rm -f "$f"; done
for d in "$OUT"/three-*; do [ "$d" = "$T" ] || rm -rf "$d"; done
echo "copied Tiny SF $rev ($(wc -c < "$OUT/$page" | tr -d ' ') bytes) and three@$ver to $OUT; $MAP and $MINI now load /globe/$page (run npm test in roe-search: test/globe-copy.test.js checks what the mini-maps borrow)"

// The episode cards' mini-maps: a picture of the Tiny SF globe (the copy /map frames) with the episode's places as
// pins. One hidden globe takes every card's picture in turn; today's flat Leaflet map is the fallback. Pages load it
// as a module and call window.MiniGlobe.show(container, places). The globe copy is never edited: everything here goes
// through what it exposes on window.tinySF, and test/globe-copy.test.js fails if a re-sync changes any of it.
// Spec: docs/superpowers/specs/2026-10-11-globe-mini-maps-design.md. The pure helpers are exported for npm test.

// The globe's planet, copied from its page: a radius of 10, and 14.5° of arc per km from Twin Peaks, which sits on
// the +Y pole with north toward -Z.
export const R = 10;
export const K = 14.5 * Math.PI / 180;
// The closest a card's camera goes (its distance from the planet's centre). From 24 out the globe draws the planet
// untilted (its planetTilt), so the planet's curve stays in the picture; /map's whole-city view is about 34.
export const MIN_DIST = 24;

// The closest a card's camera goes and still shows a planet: its edge (about 11 from the centre, with the hills,
// buildings and clouds) crosses the card 85% of the way from the middle to a corner, so every corner shows sky. A wide
// phone card shows sky at its sides from MIN_DIST on; a square one has to stand farther out (measured 2026-10-11:
// at 24 a 200 px square is all ground). vfovDeg is the globe camera's vertical field of view; w and h the card's px.
export function planetMinDist(vfovDeg, w, h, { radius = 11, fill = 0.85 } = {}) {
	const f = (h / 2) / Math.tan(vfovDeg * Math.PI / 360), halfDiag = Math.hypot(w, h) / 2;
	return Math.max(MIN_DIST, Math.hypot(radius, f * radius / (fill * halfDiag)));
}

// The globe's kmToDir: a globe km point as a unit vector from the planet's centre.
export function kmToDir(x, y) {
	const d = Math.hypot(x, y);
	if (d < 1e-9) return [0, 1, 0];
	const th = Math.min(d * K, Math.PI - 1e-4), s = Math.sin(th) / d;
	return [s * x, Math.cos(th), -s * y];
}

// The globe's northUpView(x, y, southKm, dist): the camera a little south of the point, north up the screen.
export function northUpPose(x, y, dist, southKm = 0.35) {
	const at = kmToDir(x, y), cam = kmToDir(x, y - southKm), n = kmToDir(x, y + 0.01);
	const north = [n[0] - at[0], n[1] - at[1], n[2] - at[2]];
	const k = north[0] * cam[0] + north[1] * cam[1] + north[2] * cam[2];
	const up = [north[0] - k * cam[0], north[1] - k * cam[1], north[2] - k * cam[2]];
	const len = Math.hypot(...up);
	return { cam: cam.map(v => v * dist), up: up.map(v => v / len) };
}

// The middle of the places' box, in globe km.
export function centreKm(points) {
	const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
	return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
}

// The closest distance, from minDist out in steps, at which fits(distance) holds; maxDist when none does.
export function chooseDist(fits, minDist, maxDist, step = 0.5) {
	for (let d = minDist; d < maxDist; d += step) if (fits(d)) return d;
	return maxDist;
}

// The places the globe can show: pinKm gives [x, y] in globe km, or null off the globe (outside San Francisco).
export function onGlobe(places, pinKm) {
	return places.map(p => ({ ...p, km: pinKm(p.lat, p.lng) })).filter(p => p.km);
}

// A picture with nothing drawn on it: every sampled pixel transparent (RGBA bytes, as getImageData gives them).
export function isBlank(rgba, step = 16) {
	for (let i = 3; i < rgba.length; i += 4 * step) if (rgba[i] > 0) return false;
	return true;
}

// A pin's name goes under it when there's no room above (the card cuts off whatever sticks out).
export function tipBelow(spotTopPx, tipHeightPx) {
	return spotTopPx < tipHeightPx + 4;
}

// "A", "A and B", "A, B and C", "A, B and 2 more".
export function listNames(names, max = 10) {
	const shown = names.slice(0, max), more = names.length - shown.length;
	if (more > 0) return shown.join(', ') + ' and ' + more + ' more';
	if (shown.length < 2) return shown.join('');
	return shown.slice(0, -1).join(', ') + ' and ' + shown[shown.length - 1];
}

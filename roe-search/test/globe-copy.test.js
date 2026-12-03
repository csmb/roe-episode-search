// node --test roe-search/test/
// The re-sync guard. mini-globe.js copies two small formulas from the globe page (scripts/sync-globe.sh copies it
// in from Tiny SF) and borrows a few of the calls it exposes. A re-sync that changes any of them fails here, before
// a deploy, instead of every card quietly falling back to the flat map.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const map = read('../src/map.html');
const mini = read('../src/mini-globe.js');
const page = map.match(/\/globe\/(tiny-sf-[0-9a-f]+\.html)\?embed/)?.[1];
const globe = page ? read(`../public/globe/${page}`) : '';

test('the map page frames a globe copy that exists, and the mini-maps use the same one', () => {
	assert.ok(page, 'map.html frames no /globe/tiny-sf-<commit>.html');
	assert.ok(globe.length > 1e6, `${page} is missing or short`);
	const miniPage = mini.match(/\/globe\/(tiny-sf-[0-9a-f]+\.html)\?embed/)?.[1];
	if (miniPage) assert.equal(miniPage, page);
});

test("the planet's size and the place-to-planet formula are the ones mini-globe.js copies", () => {
	assert.match(globe, /^const R = 10;$/m);
	assert.match(globe, /^const K = 14\.5 \* DEG;/m);
	assert.ok(globe.includes([
		'function kmToDir(x, y, out = new V3()) {',
		'  const d = Math.hypot(x, y);',
		'  if (d < 1e-9) return out.set(0, 1, 0);',
		'  const th = Math.min(d * K, PI - 1e-4), s = Math.sin(th) / d;',
		'  return out.set(s * x, Math.cos(th), -s * y);',
		'}',
	].join('\n')), 'kmToDir changed');
	assert.ok(globe.includes([
		'function northUpView(x, y, southKm = 0.35, dist = HOME_DIST) {',
		'  const at = kmToDir(x, y, new V3()), cam = kmToDir(x, y - southKm, new V3());',
		'  const north = kmToDir(x, y + 0.01, new V3()).sub(at);',
		'  return { cam: cam.clone().multiplyScalar(dist), up: north.addScaledVector(cam, -north.dot(cam)).normalize() };',
		'}',
	].join('\n')), 'northUpView changed');
});

test('the planet is untilted from 24 out, and pins stand where mini-globe.js puts their tap spots', () => {
	assert.ok(globe.includes('const planetTilt = d => lerp(0, 24 * DEG, smooth(24, 13.5, d));'), 'planetTilt changed');
	assert.ok(globe.includes('pos: up.clone().multiplyScalar(R + groundH(x, y) + 0.004)'), "the pins' anchor changed");
});

test('the globe still exposes everything mini-globe.js borrows, and says when it is ready', () => {
	const start = globe.indexOf('window.tinySF = {'), end = globe.indexOf('window.tinySF.edits', start);
	assert.ok(start > 0 && end > start, 'no window.tinySF = { … } block');
	const exported = globe.slice(start, end);
	for (const name of ['renderer', 'camera', 'setPins', 'pinPx', 'pinKm', 'setView', 'setActive', 'drawn', 'groundH', 'dirToKm', 'whenBuilt']) {
		assert.match(exported, new RegExp(`[{,\\s]${name}[,:\\s]`), `tinySF.${name} is gone`);
	}
	assert.ok(globe.includes("post({ type: 'ready' });"), "the globe no longer posts 'ready'");
});

test("a frame still ends with the overlay pass, drawn to the screen, which is when mini-globe.js copies it", () => {
	assert.match(globe, /^const OVERLAY = 1;$/m);
	// The code, not its comment: the comment changed when the globe lost its ink (Tiny SF 8f82118) and the pass didn't.
	assert.match(globe, new RegExp([
		'^  camera\\.layers\\.set\\(OVERLAY\\); renderer\\.autoClear = false;.*',
		'  renderer\\.render\\(scene, camera\\);',
		'  renderer\\.autoClear = true; camera\\.layers\\.set\\(0\\);',
		'\\}',
	].join('\\n'), 'm'), "frame()'s last pass changed");
});

test("the mini-maps' sky is the globe's day sky (mini-globe.js copies it behind each picture)", () => {
	const vars = Object.fromEntries([...globe.matchAll(/^\s*(--sky-(?:hi|lo)): (#[0-9a-f]{6});/gm)].map(m => [m[1], m[2]]));
	const sky = globe.match(/^#sky \{[^}]*background: (radial-gradient\([^;]*\));/m)?.[1]
		?.replace(/var\((--sky-(?:hi|lo))\)/g, (_, v) => vars[v]);
	assert.ok(sky && !sky.includes('var('), "the globe's #sky gradient or its --sky-hi / --sky-lo is gone");
	assert.equal(mini.match(/^\.mg \{[^}]*background: (radial-gradient\([^;]*\));/m)?.[1], sky, "the mini-maps' .mg sky differs from the globe's #sky");
	const dots = /^#sky::after \{[^}]*background-image: none;/m.test(globe);
	assert.equal(/^\.mg::before \{/m.test(mini), !dots, dots ? 'the globe dropped its day-sky dots; the mini-maps still draw them' : 'the globe has day-sky dots; the mini-maps lost theirs');
});

test("the map credits what the globe is drawn from (its own credit line hides when framed)", () => {
	const credits = map.match(/<div class="globe-credits">([\s\S]*?)<\/div>/)?.[1] ?? '';
	for (const who of ['OpenStreetMap', 'Elevation: USGS / Mapzen', 'Roofs: USDA NAIP']) assert.ok(credits.includes(who), `the map's credit line is missing ${who}`);
});

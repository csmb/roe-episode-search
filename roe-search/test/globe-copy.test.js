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
	assert.ok(globe.includes([
		'  camera.layers.set(OVERLAY); renderer.autoClear = false;   // then the fog and the overlays, over the ink (see OVERLAY)',
		'  renderer.render(scene, camera);',
		'  renderer.autoClear = true; camera.layers.set(0);',
		'}',
	].join('\n')), "frame()'s last pass changed");
});

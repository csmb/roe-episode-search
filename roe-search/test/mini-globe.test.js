// node --test roe-search/test/
// mini-globe.js's pure helpers: where a place sits on the globe, the camera's pose and distance, what's left out.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { R, K, MIN_DIST, kmToDir, northUpPose, centreKm, chooseDist, onGlobe, isBlank, tipBelow, listNames, planetMinDist, alphaShare, tipShift, drawOrder, placeLink, altText, placeListHtml } from '../src/mini-globe.js';

const close = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

test('Twin Peaks is the top of the planet, and a km point lies 14.5° of arc away per km, north toward -Z', () => {
	assert.deepEqual(kmToDir(0, 0), [0, 1, 0]);
	for (const [x, y] of [[1, 0], [0, 2], [-3, 1.5], [6, -4]]) {
		const v = kmToDir(x, y);
		assert.ok(close(Math.hypot(...v), 1), 'a unit vector');
		assert.ok(close(Math.acos(v[1]), Math.hypot(x, y) * K), 'its arc from the top');
	}
	assert.ok(kmToDir(2, 0)[0] > 0, 'east is +X');
	assert.ok(kmToDir(0, 2)[2] < 0, 'north is -Z');
});

test('the camera sits dist from the centre, 0.35 km south of the place, with north up the screen', () => {
	const { cam, up } = northUpPose(1.5, 2, 30);
	assert.ok(close(Math.hypot(...cam), 30));
	assert.ok(close(Math.hypot(...up), 1));
	assert.ok(close(dot(up, cam), 0, 1e-9), 'up is square to the view');
	const at = kmToDir(1.5, 2), north = kmToDir(1.5, 2.5).map((v, i) => v - at[i]);
	assert.ok(dot(up, north) > 0, 'up points north');
	assert.ok(close(dot(cam.map(v => v / 30), kmToDir(1.5, 2 - 0.35)), 1), 'over the point 0.35 km south');
});

test('the middle of the places is the middle of their box', () => {
	assert.deepEqual(centreKm([[0, 0], [4, 2], [1, -6]]), [2, -2]);
	assert.deepEqual(centreKm([[3, 3]]), [3, 3]);
});

test('the distance is the closest that fits, never under the minimum, and the farthest when nothing fits', () => {
	const tried = [];
	assert.equal(chooseDist(d => (tried.push(d), d >= 26), 24, 34), 26);
	assert.equal(tried[0], 24, 'starts at the minimum');
	assert.equal(chooseDist(() => true, 24, 34), 24);
	assert.equal(chooseDist(() => false, 24, 34), 34);
	assert.equal(chooseDist(() => true, 24, 20), 20, 'a whole-planet view closer than the minimum is used as it is');
});

test("places off the globe are left out, and each kept place carries its km point", () => {
	const pinKm = (lat, lng) => (lng > -122.3 ? null : [lng, lat]);
	const kept = onGlobe([
		{ name: 'Ferry Building', lat: 37.79, lng: -122.39 },
		{ name: 'Lake Merritt', lat: 37.8, lng: -122.25 },
	], pinKm);
	assert.deepEqual(kept, [{ name: 'Ferry Building', lat: 37.79, lng: -122.39, km: [-122.39, 37.79] }]);
});

test('a picture is blank only when no sampled pixel has any alpha', () => {
	const rgba = new Uint8ClampedArray(4 * 64);
	assert.equal(isBlank(rgba), true);
	rgba[3 + 4 * 16] = 1;
	assert.equal(isBlank(rgba), false);
});

test("a pin's name goes below it when there's no room above", () => {
	assert.equal(tipBelow(10, 22), true);
	assert.equal(tipBelow(80, 22), false);
});

test('the alt text names up to ten places, then says how many more', () => {
	assert.equal(listNames(['Dolores Park']), 'Dolores Park');
	assert.equal(listNames(['A', 'B']), 'A and B');
	assert.equal(listNames(['A', 'B', 'C']), 'A, B and C');
	assert.equal(listNames(['A', 'B', 'C', 'D'], 2), 'A, B and 2 more');
});

test('the closest view keeps the planet untilted (the globe tilts it closer than 24)', () => {
	assert.ok(MIN_DIST >= 24);
	assert.equal(R, 10);
});

test("the closest view keeps the planet's edge in the card's corners: farther out for a square card than a wide one", () => {
	const square = planetMinDist(40, 200, 200), wide = planetMinDist(40, 358, 200), tall = planetMinDist(40, 200, 260);
	assert.ok(square > 27 && square < 28, `square card: ${square}`);
	assert.equal(wide, MIN_DIST, 'a wide card shows sky at its sides from the minimum on');
	assert.ok(tall > square, 'a narrower card needs to be farther out');
	assert.ok(planetMinDist(40, 2000, 200) >= MIN_DIST, 'never under the minimum');
});

test('the share of a picture drawn on: all of it for ground filling the card, none for empty sky', () => {
	const rgba = new Uint8ClampedArray(4 * 64);
	assert.equal(alphaShare(rgba, 1), 0);
	for (let i = 3; i < rgba.length / 2; i += 4) rgba[i] = 200;
	assert.equal(alphaShare(rgba, 1), 0.5);
});

test("a name tip slides sideways to stay inside its card, and stays put when it fits", () => {
	assert.equal(tipShift(0, 200, -30, 60), 34, 'off the left edge');
	assert.equal(tipShift(0, 200, 150, 230), -34, 'off the right edge');
	assert.equal(tipShift(0, 200, 40, 120), 0);
});

test('spots go in the order the globe draws their pins: north first, so a southern pin and its spot are on top', () => {
	const order = drawOrder([{ name: 'Mission', km: [1, -2] }, { name: 'Marina', km: [0, 4] }, { name: 'Castro', km: [-1, 0] }]);
	assert.deepEqual(order.map(s => s.name), ['Marina', 'Castro', 'Mission']);
});

test("a pin's name links to the place on the map", () => {
	assert.equal(placeLink('Dolores Park'), '/map?place=Dolores%20Park');
	assert.equal(placeLink("Fisherman's Wharf & Pier 39"), "/map?place=Fisherman's%20Wharf%20%26%20Pier%2039");
});

test("the picture's description counts the pins it shows, then names them, as the caption does", () => {
	assert.equal(altText(['Dolores Park']), 'Globe of San Francisco with a pin for Dolores Park');
	assert.equal(altText(['A', 'B', 'C']), 'Globe of San Francisco with 3 pins: A, B and C');
	const twelve = Array.from({ length: 12 }, (_, i) => `P${i + 1}`);
	assert.equal(altText(twelve), 'Globe of San Francisco with 12 pins: P1, P2, P3, P4, P5, P6, P7, P8, P9, P10 and 2 more');
	assert.equal(altText([]), 'Globe of San Francisco');
});

test('the full list under a map: every place A to Z, each a link to it on the map', () => {
	const html = placeListHtml([{ name: 'Ocean Beach' }, { name: "Fisherman's Wharf & Pier 39" }, { name: 'dolores park' }, { name: 'Alamo Square' }]);
	assert.deepEqual([...html.matchAll(/data-place="([^"]*)"/g)].map(m => m[1]), ['Alamo Square', 'dolores park', "Fisherman&#x27;s Wharf &amp; Pier 39", 'Ocean Beach']);
	assert.ok(html.includes('<li><a class="mg-place" href="/map?place=Ocean%20Beach" data-place="Ocean Beach">Ocean Beach</a></li>'));
	assert.ok(html.includes('>Fisherman&#x27;s Wharf &amp; Pier 39</a>'), 'names are escaped');
	assert.ok(!placeListHtml([{ name: '<b>x</b>' }]).includes('<b>'), 'no markup from a name');
	assert.equal(placeListHtml([]), '');
});

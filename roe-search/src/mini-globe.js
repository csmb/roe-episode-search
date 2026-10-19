// The episode cards' mini-maps: a picture of the Tiny SF globe (the copy /map frames) with the episode's places as
// pins. One hidden globe takes every card's picture in turn; today's flat Leaflet map is the fallback. Pages load it
// as a module and call window.MiniGlobe.show(container, places) (and placeListHtml(places) for the list of every place
// under it). The globe copy is never edited: everything here goes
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

// The share of a picture drawn on (any alpha), sampled: near 1 for ground filling the card, less with sky around the
// planet, 0 for nothing drawn.
export function alphaShare(rgba, step = 16) {
	let n = 0, on = 0;
	for (let i = 3; i < rgba.length; i += 4 * step) { n++; if (rgba[i] > 0) on++; }
	return n ? on / n : 0;
}

// How far (px) to slide a name tip sideways so it stays inside its card; 0 when it fits.
export function tipShift(cardLeft, cardRight, tipLeft, tipRight, margin = 4) {
	if (tipLeft < cardLeft + margin) return cardLeft + margin - tipLeft;
	if (tipRight > cardRight - margin) return cardRight - margin - tipRight;
	return 0;
}

// Spots in the order the globe draws their pins (setPins: north first), so in a cluster the pin on top has its
// spot on top.
export function drawOrder(spots) {
	return spots.slice().sort((a, b) => b.km[1] - a.km[1]);
}

// The picture's description: the pins it shows, counted first, as the caption under it does.
export function altText(names) {
	if (!names.length) return 'Globe of San Francisco';
	if (names.length === 1) return `Globe of San Francisco with a pin for ${names[0]}`;
	return `Globe of San Francisco with ${names.length} pins: ${listNames(names)}`;
}

// Where a pin's name leads: the place on /map, with its card of every episode that mentions it.
export function placeLink(name) {
	return '/map?place=' + encodeURIComponent(name);
}

// The "All 27 places" list under a card's map (the caption names only three): every place A to Z, each a link to it
// on /map, as the caption's names are.
export function placeListHtml(places) {
	return places.map(p => p.name).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
		.map(name => `<li><a class="mg-place" href="${escapeHtml(placeLink(name))}" data-place="${escapeHtml(name)}">${escapeHtml(name)}</a></li>`).join('');
}

// ---------- In the browser ----------

const GLOBE_SRC = '/globe/tiny-sf-caecccf.html?embed';   // scripts/sync-globe.sh points this at the newest copy
// The flat-map fallback's library, loaded only when a card needs it (smoke-test.mjs checks these hashes).
const LEAFLET_FILES = [
	['/vendor/leaflet-1.9.4.css', 'sha384-sHL9NAb7lN7rfvG5lfHpm643Xkcjzp4jFvuavGOndn6pjVqS6ny56CAt3nsEVT4H'],
	['/vendor/leaflet-1.9.4.js', 'sha384-cxOPjt7s7Iz04uaHJceBmS+qpjv2JkIHNVcuOrM+YHwZOmJGBXI00mdUXEq65HTH'],
];
const READY_WAIT = 20000;      // ms (the page in view) for the globe to say 'ready' and finish building
const FRAME_WAIT = 3000;       // ms (the page in view) for the globe to draw a frame
const RELEASE_AFTER = 30000;   // ms with no picture waiting before the globe goes (it holds ~450 MB)
const PIN_COLOR = '#e85d04';
const PIN_SIZE = 0.4;          // of /map's pin: 0.5 piles up downtown on busy shows (the probe, plan Task 2)
const PIN_GROW = 1.5;          // as /map sends it
const SETTLE_FRAMES = 1;       // frames drawn before the one copied (20 look the same: the probe)
const MAX_SCALE = 1.2;          // how far past the whole-planet view a busy show may stand so its pins fit
const OVERLAY_MASK = 1 << 1;   // the globe's OVERLAY layer, drawn last in a frame (test/globe-copy.test.js)
const FIT_MARGIN = 4;          // px kept clear around the pins
const TIP_H = 24;              // px, one name's height in the list with a mouse (touching rows need 24: WCAG 2.5.8) …
const TIP_H_TOUCH = 32;        // … and on a touch screen, where it's tapped
const TOUCH_REACH = 16;        // px around a tap in which a pin counts as tapped (a finger is wider than its point)
const NEAR_DIST = 14;          // the load check's close view (ground fills the card) …
const LIVE_GAP = 0.15;         // … and how much more of it must be drawn on than of the far view

const CSS = `
.mg { position: relative; overflow: hidden; container-type: size;
	background: radial-gradient(130% 95% at 50% 108%, #ffe6ad 0%, #ffd3de 20%, #a6e0ff 50%, #4fb4f2 100%); }
.mg::before { content: ''; position: absolute; inset: 0;
	background-image: radial-gradient(rgba(255,255,255,.3) 1.3px, transparent 1.9px); background-size: 11px 11px; }
/* The picture with its spots and tip, as one box of the picture's shape covering the card: a card that has changed
   shape since crops the picture, and the spots move with it. */
.mg-stage { position: absolute; left: 50%; top: 50%; translate: -50% -50%; aspect-ratio: var(--ar);
	width: 100%; width: max(100cqw, 100cqh * var(--ar)); }
.mg-pic { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
.mg-in { animation: mg-in .3s ease-out; }
@keyframes mg-in { from { opacity: 0; } }
.mg-spot { position: absolute; transform: translate(-50%, -100%); cursor: pointer; -webkit-tap-highlight-color: transparent; }
/* The names of the pins under a tap or the pointer, each a link to the place on the map; a long list scrolls. */
.mg-tip { position: absolute; transform: translateX(-50%); display: flex; flex-direction: column; max-height: 150px;
	overflow-y: auto; overscroll-behavior: contain; border-radius: 4px; background: #fff;
	box-shadow: 0 1px 4px rgba(0,0,0,.25); z-index: 1; }
.mg-tip[hidden] { display: none; }
.mg-tip a { flex: none; height: ${TIP_H}px; line-height: ${TIP_H}px; padding: 0 6px; color: #2563eb; font-size: 13px;
	white-space: nowrap; text-decoration: none; max-width: 180px; overflow: hidden; text-overflow: ellipsis;
	-webkit-tap-highlight-color: transparent; }
.mg-tip a + a { border-top: 1px solid #eef0f1; }
.mg-tip a::after { content: ' →'; content: ' →' / ''; }
.mg-tip a:is(:hover, :focus-visible) { text-decoration: underline; }
.map-places-label a.mg-place { color: inherit; text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 2px; }
.map-places-label a.mg-place:is(:hover, :focus-visible) { color: #2563eb; }
/* /episodes cuts its caption at three lines; a link with keyboard focus opens it up, so neither the link nor its
   focus ring is cut off. */
.map-places-label:has(a.mg-place:focus-visible) { height: auto; min-height: 4.5em; overflow: visible; -webkit-line-clamp: unset; line-clamp: none; }
@media (pointer: coarse) { .map-places-label a.mg-place { padding-block: 3px; } }
@media (pointer: coarse) {
	.mg-tip a { height: ${TIP_H_TOUCH}px; line-height: ${TIP_H_TOUCH}px; padding: 0 10px; font-size: 14px; max-width: 220px; }
}
/* The pages' "All 27 places" (a <details> under the caption, so it opens without a script), styled like the cards'
   Chapters toggle; two columns once the map is the card's width. */
.all-places { margin-top: 2px; font-size: 0.8rem; }
.all-places > summary { display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 24px;
	list-style: none; cursor: pointer; font-weight: 600; color: #505050; }
.all-places > summary::-webkit-details-marker { display: none; }
.all-places > summary::before { content: ''; border-left: 5px solid currentColor; border-block: 4px solid transparent;
	transition: transform 0.15s ease; }
.all-places[open] > summary::before { transform: rotate(90deg); }
.all-places > summary:hover { color: #303030; }
.place-list { list-style: none; margin: 2px 0 0; padding: 0; }
.place-list li { break-inside: avoid; }
.place-list a { display: block; min-height: 24px; padding: 3px 4px; line-height: 1.4; color: #303030; text-decoration: none;
	overflow-wrap: anywhere; }
.place-list a:is(:hover, :focus-visible) { color: #2563eb; text-decoration: underline; }
.place-note { padding: 3px 4px; color: #6b6b6b; }
@media (max-width: 768px) { .place-list { columns: 2; column-gap: 16px; } }
@media (max-width: 768px), (pointer: coarse) { .all-places > summary { min-height: 44px; } }
@media (pointer: coarse) { .place-list a { padding-block: 8px; } }
/* The maps stay light when the pages go dark (their scrollbars too: the pages ask for "light dark"). */
.mg, .leaflet-container { color-scheme: light; }
/* The system's dark setting: the names under the map follow the dark cards (the picture and its tip stay as they are). */
@media (prefers-color-scheme: dark) {
	.map-places-label a.mg-place:is(:hover, :focus-visible), .place-list a:is(:hover, :focus-visible) { color: #8ab4f8; }
	.all-places > summary { color: #c8c8c8; }
	.all-places > summary:hover { color: #fff; }
	.place-list a { color: #c8c8c8; }
	.place-note { color: #a3a3a3; }
	.mg-tip a:focus-visible { outline-color: #505050; }   /* the pages' dark ring is light grey, lost on the white tip */
}
`;

let frame = null;        // the hidden <iframe>
let globe = null;        // its tinySF, once built and checked
let loading = null;      // the promise of it
let homeDist = 0;        // the globe's whole-planet distance (its 'city' view) for this frame's size
let size = null;         // [w, h], CSS px of the frame: the card it last drew
let pending = null;      // { take, fail }: the copy waiting for the next complete frame
let failed = false;      // the globe can't run here: flat maps for the rest of this page view
let losses = 0;          // 3D canvases lost (a phone backgrounding the tab)
let busy = false, releaseTimer = null, leaflet = null;
const queue = [];

// The pages' one call: the card's picture, or its flat map.
function show(container, places) {
	if (!places?.length) return;
	if (failed) { flatMap(container, places); return; }
	queue.push({ container, places });
	pump();
}

// One picture at a time; a card far off screen when its turn comes waits until it's near again.
async function pump() {
	if (busy) return;
	busy = true;
	clearTimeout(releaseTimer);
	while (queue.length) {
		const job = queue.shift();
		if (farAway(job.container)) { waitUntilNear(job); continue; }
		let g;
		try { g = await ensureGlobe(job.container); }
		catch (err) { giveUp(err, job); continue; }
		try {
			if (!(await drawPicture(g, job))) flatMap(job.container, job.places);
		} catch (err) {
			// its globe's canvas was lost mid-picture (the tab went to the background): the next globe draws it
			if (!globe && losses === 1) { queue.unshift(job); continue; }
			console.warn('mini-globe:', err.message);
			flatMap(job.container, job.places);
		}
	}
	busy = false;
	if (globe) {
		globe.setActive(false);
		releaseTimer = setTimeout(release, RELEASE_AFTER);
	}
}

function farAway(el) {
	const r = el.getBoundingClientRect();
	return r.bottom < -innerHeight || r.top > 2 * innerHeight;
}
function waitUntilNear({ container, places }) {
	const io = new IntersectionObserver(entries => {
		if (!entries.some(e => e.isIntersecting)) return;
		io.disconnect();
		show(container, places);
	}, { rootMargin: '100% 0px' });
	io.observe(container);
}

// A time limit that only runs while the page is in view: a background tab draws no frames, and its globe mustn't
// count that against itself (it would give up on a page opened in the background).
function visibleTimer(ms, fn) {
	let t = null;
	const arm = () => { clearTimeout(t); t = document.hidden ? null : setTimeout(() => { stop(); fn(); }, ms); };
	const stop = () => { clearTimeout(t); document.removeEventListener('visibilitychange', arm); };
	document.addEventListener('visibilitychange', arm);
	arm();
	return stop;
}

const cardSize = el => [Math.round(el.clientWidth) || 200, Math.round(el.clientHeight) || 200];

function giveUp(err, job) {
	failed = true;
	console.warn('mini-globe: flat maps from here on:', err.message);
	for (const j of [job, ...queue.splice(0)]) flatMap(j.container, j.places);
}

// The hidden globe: the copy /map frames, sized like the card that first asked, out of reach of the mouse, keyboard
// and screen readers. Not opacity 0, visibility hidden or off screen: Chrome then runs its frames but never updates
// the canvas (the probe, plan Task 2). One pixel of it shows, at 1%, behind the page.
function ensureGlobe(container) {
	if (globe) return Promise.resolve(globe);
	if (losses >= 2) return Promise.reject(new Error('the 3D canvas was lost twice'));
	if (loading) return loading;
	size = cardSize(container);
	loading = new Promise((resolve, reject) => {
		let settled = false;
		const stopTimer = visibleTimer(READY_WAIT, () => done(new Error(`the globe wasn't ready in ${READY_WAIT / 1000} s`)));
		const onMessage = e => {
			if (!frame || e.source !== frame.contentWindow || e.origin !== location.origin) return;
			const m = e.data?.tinySF;
			if (m?.type === 'ready') ready();
			else if (m?.type === 'error') done(new Error(m.message || "the globe couldn't load"));
		};
		async function ready() {
			try {
				const g = frame.contentWindow.tinySF;
				await g.whenBuilt;
				const problem = selfCheck(g);
				if (problem) throw new Error(problem);
				hookCapture(g);
				g.setView('city', false);
				homeDist = g.camera.position.length();
				await drawsLive(g);
				g.renderer.domElement.addEventListener('webglcontextlost', () => { losses++; release(); }, { once: true });
				done(null, g);
			} catch (err) {
				done(err);
			}
		}
		function done(err, g) {
			if (settled) return;
			settled = true;
			stopTimer();
			removeEventListener('message', onMessage);
			loading = null;
			if (err) { release(); reject(err); }
			else { globe = g; resolve(g); }
		}
		addEventListener('message', onMessage);
		frame = document.createElement('iframe');
		frame.src = GLOBE_SRC;
		frame.title = 'Globe that draws the episode maps';
		frame.tabIndex = -1;
		frame.inert = true;
		frame.setAttribute('aria-hidden', 'true');
		frame.style.cssText = `position:fixed;left:0;top:0;width:${size[0]}px;height:${size[1]}px;border:0;pointer-events:none;`
			+ 'opacity:0.01;z-index:-1;clip-path:inset(0 calc(100% - 1px) calc(100% - 1px) 0)';
		document.body.append(frame);
	});
	return loading;
}

function release() {
	clearTimeout(releaseTimer);
	pending?.fail(new Error('the globe was released'));
	pending = null;
	size = null;
	frame?.remove();
	frame = null;
	globe = null;
}

// What this file copies and borrows, checked against the globe that loaded (a re-sync npm test didn't catch).
function selfCheck(g) {
	for (const name of ['setPins', 'setActive', 'setView', 'pinKm', 'pinPx', 'groundH', 'dirToKm']) {
		if (typeof g[name] !== 'function') return `the globe has no ${name}()`;
	}
	if (!g.camera?.position || typeof g.renderer?.render !== 'function') return 'the globe has no camera or renderer';
	for (const [x, y] of [[0, 0], [3, 2], [-5, 1], [2, -4]]) {
		const [vx, vy, vz] = kmToDir(x, y), [bx, by] = g.dirToKm({ x: vx, y: vy, z: vz });
		if (Math.hypot(bx - x, by - y) > 1e-6) return `kmToDir no longer matches the globe's dirToKm at (${x}, ${y})`;
	}
	return null;
}

// The frame has to really draw: a browser can keep running a hidden page's frames without updating its picture
// (Chrome does at opacity 0), and every card would then get the same stale one. So two views at load: close in,
// ground fills the card; far out, sky surrounds the planet.
async function drawsLive(g) {
	const share = async d => {
		g.camera.position.setLength(d);
		g.camera.lookAt(0, 0, 0);
		g.camera.updateMatrixWorld();
		const c = await nextFrame();
		return alphaShare(c.getContext('2d').getImageData(0, 0, c.width, c.height).data);
	};
	g.setActive(true);
	const near = await share(NEAR_DIST), far = await share(homeDist * MAX_SCALE);
	g.setActive(false);
	if (near - far < LIVE_GAP) throw new Error(`the hidden globe doesn't draw here (${near.toFixed(2)} drawn close in, ${far.toFixed(2)} far out)`);
}

// A WebGL canvas keeps a frame only until it's shown, so the copy is taken inside the frame: right after the
// globe's last pass, which draws its overlay layer straight to the screen.
function hookCapture(g) {
	const r = g.renderer, render = r.render;
	r.render = function (scene, camera) {
		render.call(this, scene, camera);
		if (pending && camera.layers.mask === OVERLAY_MASK && this.getRenderTarget() === null) {
			const { take } = pending;
			pending = null;
			take(this.domElement);
		}
	};
}
function nextFrame() {
	return new Promise((resolve, reject) => {
		const stop = visibleTimer(FRAME_WAIT, () => { pending = null; reject(new Error('the globe drew no frame')); });
		const fail = err => { stop(); reject(err); };
		pending = { fail, take: gl => {
			stop();
			const c = document.createElement('canvas');
			c.width = gl.width;
			c.height = gl.height;
			c.getContext('2d').drawImage(gl, 0, 0);
			resolve(c);
		} };
	});
}

// One card's picture. False when none of its places is on the globe (the caller draws the flat map).
async function drawPicture(g, { container, places }) {
	const pts = onGlobe(places, (lat, lng) => g.pinKm(lat, lng));
	if (!pts.length) return false;
	g.setActive(true);
	const want = cardSize(container);
	if (want[0] !== size[0] || want[1] !== size[1]) {
		// a card of another shape (the window crossed 768 px): the frame takes its size, and the globe refits its
		// camera and canvas on its window's resize, before its next frame
		size = want;
		frame.style.width = `${want[0]}px`;
		frame.style.height = `${want[1]}px`;
		await nextFrame();
		await nextFrame();
		g.setView('city', false);
		homeDist = g.camera.position.length();
	}
	const [w, h] = size;
	g.setPins(pts.map(p => ({ id: p.name, lat: p.lat, lng: p.lng, color: PIN_COLOR, size: PIN_SIZE })), { grow: PIN_GROW });
	const cam = g.camera, V = cam.position.constructor;
	const anchors = pts.map(p => {
		const d = kmToDir(...p.km), r = R + g.groundH(...p.km) + 0.004;
		return new V(d[0] * r, d[1] * r, d[2] * r);
	});
	const [cx, cy] = centreKm(pts.map(p => p.km));
	const pose = d => {
		const { cam: c, up } = northUpPose(cx, cy, d);
		cam.position.set(...c);
		cam.up.set(...up);
		cam.lookAt(0, 0, 0);
		cam.updateMatrixWorld();
	};
	const facing = a => a.clone().sub(cam.position).dot(a) < 0;
	const screen = a => { const v = a.clone().project(cam); return [(v.x + 1) / 2 * w, (1 - v.y) / 2 * h]; };
	// The city wraps ~190° of the planet, so a citywide show always has places around the back: the fit counts the
	// pins facing the camera from the whole-planet view, centred on the show.
	pose(homeDist);
	const shown = anchors.filter(facing);
	const fits = d => {
		pose(d);
		const ph = g.pinPx() * PIN_SIZE, side = ph * 0.4 + FIT_MARGIN;
		return shown.every(a => {
			if (!facing(a)) return false;
			const [x, y] = screen(a);
			return x >= side && x <= w - side && y >= ph + FIT_MARGIN && y <= h - FIT_MARGIN;
		});
	};
	pose(chooseDist(fits, planetMinDist(cam.fov, w, h), homeDist * MAX_SCALE));
	const pinH = g.pinPx() * PIN_SIZE;
	// the pins the picture shows: in front of the planet and inside the frame
	const seen = pts.flatMap((p, i) => {
		if (!facing(anchors[i])) return [];
		const at = screen(anchors[i]);
		return at[0] >= 0 && at[0] <= w && at[1] >= 0 && at[1] <= h ? [{ name: p.name, km: p.km, at }] : [];
	});
	const spots = drawOrder(seen);
	let canvas = null;
	for (let tries = 0; tries < 2 && !canvas; tries++) {
		let c;
		for (let i = 0; i < SETTLE_FRAMES; i++) c = await nextFrame();
		if (!isBlank(c.getContext('2d').getImageData(0, 0, c.width, c.height).data)) canvas = c;
	}
	if (!canvas) throw new Error('the picture came out blank');
	const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
	if (!blob) throw new Error("the picture couldn't be encoded");
	showPicture(container, URL.createObjectURL(blob), spots, pinH, seen.map(p => p.name));
	return true;
}

// The picture, an invisible spot over each pin, and the name a hover (mouse) or tap shows: a link to the place on
// /map. A mouse click on a pin goes straight there.
function showPicture(container, url, spots, pinH, names) {
	const [w, h] = size;
	const img = new Image();
	img.className = 'mg-pic' + (matchMedia('(prefers-reduced-motion: reduce)').matches ? '' : ' mg-in');
	img.alt = altText(names);
	img.src = url;
	const spotW = Math.max(24, pinH * 0.75), spotH = Math.max(24, pinH);
	const els = spots.map(s => {
		const el = document.createElement('span');
		el.className = 'mg-spot';
		el.setAttribute('aria-hidden', 'true');
		el.dataset.name = s.name;
		el.dataset.top = String(s.at[1] - spotH);
		el.style.cssText = `left:${s.at[0] / w * 100}%;top:${s.at[1] / h * 100}%;width:${spotW}px;height:${spotH}px`;
		return el;
	});
	const tip = document.createElement('div');
	tip.className = 'mg-tip';
	tip.hidden = true;
	const stage = document.createElement('div');
	stage.className = 'mg-stage';
	stage.style.setProperty('--ar', String(w / h));
	stage.append(img, ...els, tip);
	container.replaceChildren(stage);
	container.classList.add('mg');
	const isSpot = t => t.classList?.contains('mg-spot');
	// Every pin under the pointer, or within a finger's reach of a tap (nearest first), the one drawn on top (last) first:
	// in a cluster they're all listed.
	const namesAt = (x, y) => [...new Set(document.elementsFromPoint(x, y).filter(e => isSpot(e) && stage.contains(e)).map(e => e.dataset.name))];
	const spotsNear = (x, y) => els.map((el, i) => {
		const r = el.getBoundingClientRect();
		return { el, i, d: Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom)) };
	}).filter(s => s.d <= TOUCH_REACH).sort((a, b) => a.d - b.d || b.i - a.i).map(s => s.el);   // under the finger first
	const showTip = (el, names) => {
		tip.replaceChildren(...names.map(name => {
			const a = document.createElement('a');
			a.href = placeLink(name);
			a.textContent = a.dataset.name = name;
			a.setAttribute('aria-label', `${name} on the map`);
			return a;
		}));
		tip.dataset.key = names.join('\n');
		tip.style.left = el.style.left;
		tip.style.translate = '';
		tip.hidden = false;
		tip.scrollTop = 0;
		const th = tip.offsetHeight;
		tip.style.top = tipBelow(Number(el.dataset.top), th)
			? `calc(${el.style.top} + 4px)`
			: `calc(${el.style.top} - ${spotH + th + 4}px)`;
		const c = container.getBoundingClientRect(), t = tip.getBoundingClientRect();
		tip.style.translate = `${tipShift(c.left, c.right, t.left, t.right)}px ${tipShift(c.top, c.bottom, t.top, t.bottom)}px`;
	};
	let pointer = 'mouse';
	container.addEventListener('pointerdown', e => { pointer = e.pointerType; });
	// With a mouse the name lingers a moment, so the pointer can cross the gap from the pin onto it.
	let hideTimer = null;
	container.addEventListener('pointerover', e => {
		if (e.pointerType !== 'mouse') return;
		if (isSpot(e.target)) {
			clearTimeout(hideTimer);
			const names = namesAt(e.clientX, e.clientY), shown = tip.hidden ? [] : tip.dataset.key.split('\n');
			// on its way to the list the pointer crosses the cluster's other pins: the list stays put
			if (names.every(n => shown.includes(n))) return;
			showTip(e.target, names);
		} else if (tip.contains(e.target)) clearTimeout(hideTimer);
	});
	container.addEventListener('pointerout', e => {
		if (e.pointerType !== 'mouse' || !(isSpot(e.target) || tip.contains(e.target))) return;
		clearTimeout(hideTimer);
		hideTimer = setTimeout(() => { tip.hidden = true; }, 200);
	});
	container.addEventListener('click', e => {
		const link = e.target.closest?.('.mg-tip a');
		if (link) {   // a name; a modified click (a new tab) is left to the browser
			if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
			e.preventDefault();
			openPlace(link.dataset.name);
			return;
		}
		if (tip.contains(e.target)) return;   // the list itself, between or beside its names
		if (pointer === 'mouse') {
			if (isSpot(e.target)) openPlace(e.target.dataset.name);
			return;
		}
		const near = spotsNear(e.clientX, e.clientY);
		if (!near.length) { tip.hidden = true; return; }
		const names = [...new Set(near.map(el => el.dataset.name))];
		if (!tip.hidden && tip.dataset.key === names.join('\n')) tip.hidden = true;   // the same tap again closes it
		else showTip(near[0], names);
	});
}

// The place on the map: in this tab, or, while a show is playing here, in one other tab kept for the map, so the show
// plays on.
function openPlace(name) {
	const url = placeLink(name);
	if ([...document.querySelectorAll('audio')].some(a => !a.paused)) window.open(url, 'roe-map');
	else location.href = url;
}

function loadLeaflet() {
	leaflet ??= Promise.all(LEAFLET_FILES.map(([path, integrity]) => new Promise((resolve, reject) => {
		const el = path.endsWith('.css')
			? Object.assign(document.createElement('link'), { rel: 'stylesheet', href: path })
			: Object.assign(document.createElement('script'), { src: path });
		el.integrity = integrity;
		el.onload = resolve;
		el.onerror = () => reject(new Error(`${path} didn't load`));
		document.head.append(el);
	}))).then(() => window.L);
	return leaflet;
}

// Today's flat map: a picture of where the show went, not a map to explore (a swipe that starts on it scrolls the
// page, and it takes no keyboard focus); its places still name themselves on a tap.
async function flatMap(container, places) {
	let L;
	try { L = await loadLeaflet(); } catch { return; }   // no map, as when Leaflet didn't load before
	const map = L.map(container, {
		dragging: false, touchZoom: false, doubleClickZoom: false, scrollWheelZoom: false, boxZoom: false, keyboard: false, zoomControl: false,
	});
	L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
		attribution: 'Tiles &copy; Esri',
		maxNativeZoom: 16,
		maxZoom: 20,
	}).addTo(map);
	const markers = places.map(p =>
		L.circleMarker([p.lat, p.lng], {
			radius: 7, fillColor: PIN_COLOR, color: PIN_COLOR,
			weight: 1, opacity: 0.8, fillOpacity: 0.7,
		}).bindTooltip(escapeHtml(p.name)).addTo(map)
	);
	if (places.length === 1) map.setView([places[0].lat, places[0].lng], 15);
	else map.fitBounds(L.featureGroup(markers).getBounds().pad(0.15));
}

function escapeHtml(str) {
	return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

if (typeof window !== 'undefined') {
	const style = document.createElement('style');
	style.textContent = CSS;
	document.head.append(style);
	window.MiniGlobe = { show, placeLink, placeListHtml };
	// The place names under the maps (the pages' captions and lists, links built with placeLink) open the map the way
	// the pins do: in the map's own tab while a show plays here.
	document.addEventListener('click', e => {
		const a = e.target.closest?.('a.mg-place');
		if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		openPlace(a.dataset.place);
	});
}

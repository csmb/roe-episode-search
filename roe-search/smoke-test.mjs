#!/usr/bin/env node
/**
 * Smoke test for the live site: requests every route the pages rely on and
 * checks the fields they read, so a deploy that silently drops a route (as
 * 34357ed did in April) fails loudly. A few checks also pin behaviour: search
 * ranking, On This Day (today's Pacific date, and the fallback), /latest
 * skipping unfinished episodes, the header photo, the site's icon files and the
 * Leaflet and Fuse files the pages use, the mini-maps' script (/mini-globe.js:
 * re-checked each visit, framing the map's globe), the map's globe and its three.js
 * modules, the .m4a audio path (the oldest show) with its validators, the map's cache
 * header, robots.txt letting Google in, and the http and www redirects with HSTS.
 * Read-only; 41 requests (38 against another address), and one more with
 * ADMIN_PASSWORD set (search ranking needs the admin password).
 *
 *   npm run smoke                 # https://rollovereasy.org
 *   node smoke-test.mjs http://roe.localhost:8791
 *   ADMIN_PASSWORD=… npm run smoke   # also checks search ranking
 */

import { createHash } from 'node:crypto';

const BASE = (process.argv[2] || 'https://rollovereasy.org').replace(/\/$/, '');
const failures = [];
const skipped = [];
let passed = 0;

async function check(name, path, test, init) {
	try {
		const res = await fetch(BASE + path, init);
		const type = res.headers.get('content-type') || '';
		const body = type.includes('json') ? await res.json()
			: type.startsWith('image/') ? await res.arrayBuffer()
			: await res.text();
		const problem = test(res, body);
		if (problem) failures.push(`${name}: ${problem}`);
		else passed++;
		return body;
	} catch (err) {
		failures.push(`${name}: ${err.message}`);
		return null;
	}
}
const status = code => res => res.status === code ? null : `status ${res.status}, expected ${code}`;

// Pages
const pages = {};
for (const [name, path] of [['homepage', '/'], ['episodes page', '/episodes'], ['map page', '/map'], ['admin page', '/admin']]) {
	pages[path] = await check(name, path, (res, body) => res.status !== 200 ? `status ${res.status}`
		: !String(body).includes('<html') ? 'not HTML'
		: String(body).includes('unpkg.com') ? 'still loads a library from unpkg' : null);
}
// The episode cards' mini-maps (src/mini-globe.js): served by the Worker, re-checked on every visit.
const miniGlobe = String(await check('mini-globe script', '/mini-globe.js', (res, body) =>
	res.status !== 200 ? `status ${res.status}`
		: !/^text\/javascript/.test(res.headers.get('content-type') || '') ? `content-type ${res.headers.get('content-type')}`
		: res.headers.get('cache-control') !== 'no-cache' ? `Cache-Control is ${JSON.stringify(res.headers.get('cache-control'))}`
		: !String(body).includes('window.MiniGlobe') ? "doesn't define window.MiniGlobe" : null) || '');
// The cards' "Chapters" list (src/chapters.js): served by the Worker, re-checked on every visit.
await check('chapters script', '/chapters.js', (res, body) =>
	res.status !== 200 ? `status ${res.status}`
		: !/^text\/javascript/.test(res.headers.get('content-type') || '') ? `content-type ${res.headers.get('content-type')}`
		: res.headers.get('cache-control') !== 'no-cache' ? `Cache-Control is ${JSON.stringify(res.headers.get('cache-control'))}`
		: !String(body).includes('chapterListHtml') ? 'not the chapters script' : null);
// The header photo the homepage points at: served by the Worker as a small WebP.
const hero = String(pages['/'] || '').match(/class="hero-image" src="([^"]+)"/)?.[1];
if (!hero?.startsWith('/')) failures.push(`header image: the homepage points at ${hero ?? 'nothing'}, not the Worker`);
else {
	await check('header image', hero, (res, body) =>
		res.status !== 200 ? `status ${res.status}`
			: res.headers.get('content-type') !== 'image/webp' ? `content-type ${res.headers.get('content-type')}`
			: !(body?.byteLength > 0 && body.byteLength < 60 * 1024) ? `${body?.byteLength} bytes, expected under 60 KB` : null);
}
// The site's icon (static files in public/): Google shows it in search results only if it can fetch
// it from a real address, so every page links the same three files and each one answers as an image.
const icons = new Set([...Object.values(pages).join('\n').matchAll(/<link rel="(?:icon|apple-touch-icon)" href="([^"]+)"/g)].map(m => m[1]));
const expectedIcons = ['/favicon.ico', '/icon-192.png', '/apple-touch-icon.png'];
if (icons.size !== 3 || !expectedIcons.every(p => icons.has(p))) failures.push(`icons: the pages link ${[...icons].join(', ') || 'none'}, expected ${expectedIcons.join(', ')}`);
for (const path of expectedIcons) {
	await check(`icon ${path}`, path, (res, body) =>
		res.status !== 200 ? `status ${res.status}`
			: !/^image\//.test(res.headers.get('content-type') || '') ? `content-type ${res.headers.get('content-type')}`
			: !(body?.byteLength > 0) ? 'empty' : null);
}
// Leaflet and Fuse, served by the Worker for the map pages (no CDN), each the bytes its page's
// integrity hash names: a file changed without a new name would be refused by browsers, and kept for a year
const vendor = new Map([
	...[...Object.values(pages).join('\n').matchAll(/(?:src|href)="(\/vendor\/[^"]+)" integrity="(sha384-[^"]+)"/g)],
	...[...miniGlobe.matchAll(/\['(\/vendor\/[^']+)', '(sha384-[^']+)'\]/g)],   // Leaflet, for the flat-map fallback
].map((m) => [m[1], m[2]]));
if (vendor.size !== 3) failures.push(`vendor files: the pages and /mini-globe.js use ${[...vendor.keys()].join(', ') || 'none'}, expected Leaflet's .js and .css and Fuse`);
for (const [path, integrity] of vendor) {
	await check(`vendor ${path}`, path, (res, body) =>
		res.status !== 200 ? `status ${res.status}`
			: !/^text\/(javascript|css)/.test(res.headers.get('content-type') || '') ? `content-type ${res.headers.get('content-type')}`
			: !/immutable/.test(res.headers.get('cache-control') || '') ? `Cache-Control is ${JSON.stringify(res.headers.get('cache-control'))}`
			: `sha384-${createHash('sha384').update(body).digest('base64')}` !== integrity ? 'not the bytes its integrity hash names' : null);
}
// The map page's globe: Tiny SF's page and the three.js modules its importmap names. Static files
// (scripts/sync-globe.sh) whose names carry their version, so kept for good, and framed by this site only.
const immutable = res => /immutable/.test(res.headers.get('cache-control') || '') ? null : `Cache-Control is ${JSON.stringify(res.headers.get('cache-control'))}`;
const globePath = String(pages['/map'] || '').match(/<iframe id="globe" src="(\/globe\/tiny-sf-[0-9a-f]+\.html)\?embed"/)?.[1];
if (!globePath) failures.push('globe: the map page frames no /globe/tiny-sf-<commit>.html');
else {
	const globe = String(await check('globe page', globePath, (res, body) =>
		res.status !== 200 ? `status ${res.status}`
			: !/^text\/html/.test(res.headers.get('content-type') || '') ? `content-type ${res.headers.get('content-type')}`
			: res.headers.get('x-frame-options') !== 'SAMEORIGIN' ? `X-Frame-Options is ${JSON.stringify(res.headers.get('x-frame-options'))}`
			: /cdn\.jsdelivr\.net|fonts\.googleapis\.com/.test(body) ? 'still loads three.js or fonts from a CDN'
			: immutable(res)) || '');
	const three = globe.match(/"three": "(\/globe\/three-[\d.]+\/)three\.module\.js"/)?.[1];
	const addons = globe.match(/"three\/addons\/": "(\/globe\/three-[\d.]+\/addons\/)"/)?.[1];
	if (!three || !addons) failures.push(`globe page: its importmap doesn't point at /globe/three-<version>/`);
	else {
		const modules = [three + 'three.module.js', three + 'three.core.js',
			...new Set([...globe.matchAll(/['"]three\/addons\/([^'"]+)['"]/g)].map(m => addons + m[1]))];
		for (const path of modules) {
			await check(`globe ${path}`, path, res =>
				res.status !== 200 ? `status ${res.status}`
					: !/^text\/javascript/.test(res.headers.get('content-type') || '') ? `content-type ${res.headers.get('content-type')}`
					: immutable(res));
		}
	}
}
// The mini-maps' hidden globe is the copy the map page frames (scripts/sync-globe.sh points both at it).
if (globePath && !miniGlobe.includes(`'${globePath}?embed'`)) failures.push(`mini-globe script: doesn't load ${globePath}, the map page's globe`);
// Search engines may crawl the site (the owner's call, Nov 2026): no group that applies to Googlebot
// (its own, or "*") disallows everything. On rollovereasy.org, Cloudflare's managed section comes
// first and blocks only the AI-training crawlers; it lives in the dashboard, not here, so the live
// file must still keep GPTBot out.
await check('robots.txt', '/robots.txt', (res, body) => {
	if (res.status !== 200) return `status ${res.status}`;
	const blocking = [], aiBlocked = [];
	let agents = [], inRules = false;
	for (const raw of String(body).split('\n')) {
		const field = raw.replace(/#.*/, '').trim().match(/^([\w-]+)\s*:\s*(.*)$/);
		if (!field) continue;
		const [key, value] = [field[1].toLowerCase(), field[2].trim()];
		if (key === 'user-agent') {
			if (inRules) [agents, inRules] = [[], false];
			agents.push(value.toLowerCase());
		} else {
			inRules = true;
			if (key === 'disallow' && value === '/' && agents.some(a => a === '*' || a === 'googlebot')) blocking.push(agents.join(', '));
			if (key === 'disallow' && value === '/' && agents.includes('gptbot')) aiBlocked.push('gptbot');
		}
	}
	return blocking.length ? `keeps Googlebot out (User-agent: ${blocking.join('; ')})`
		: BASE === 'https://rollovereasy.org' && !aiBlocked.length ? "lets GPTBot in: Cloudflare's managed robots.txt (AI crawlers) is off" : null;
});
// Only rollovereasy.org answers http and www (with a redirect to https://rollovereasy.org) and sends HSTS.
if (BASE === 'https://rollovereasy.org') {
	for (const [name, from] of [['http redirects to https', 'http://rollovereasy.org/episodes?x=1'], ['www redirects to the apex', 'https://www.rollovereasy.org/episodes?x=1']]) {
		try {
			const res = await fetch(from, { redirect: 'manual' });
			const to = res.headers.get('location');
			if (res.status === 301 && to === 'https://rollovereasy.org/episodes?x=1') passed++;
			else failures.push(`${name}: status ${res.status}, Location ${to}`);
		} catch (err) {
			failures.push(`${name}: ${err.cause?.code ?? err.message}`);
		}
	}
	await check('HSTS on pages', '/', res => {
		const age = Number(/max-age=(\d+)/.exec(res.headers.get('strict-transport-security') || '')?.[1]);
		return age >= 15552000 ? null : `Strict-Transport-Security is ${JSON.stringify(res.headers.get('strict-transport-security'))}`;
	}, { method: 'HEAD' });
} else {
	skipped.push('the http and www redirects and HSTS (rollovereasy.org only)');
}
await check('unknown API path', '/api/no-such-route', status(404));
await check('broken escape in an episode ID', '/api/episode/%C0%AF', status(404));
await check('unknown page', '/no-such-page', status(404));
await check('admin API without password', '/api/admin/unreviewed', status(401));
await check('upload log without password', '/api/admin/ingest-log', status(401));

// Episode list and one episode
const list = await check('/api/episodes', '/api/episodes', (res, body) => {
	if (res.status !== 200) return `status ${res.status}`;
	const eps = body?.episodes;
	if (!Array.isArray(eps) || eps.length < 500) return `only ${eps?.length ?? 0} episodes`;
	for (const f of ['id', 'title', 'duration_ms', 'guest_start_ms', 'guests', 'interview_guests', 'place_count', 'chapter_count']) {
		if (!(f in eps[0])) return `episodes lack "${f}"`;
	}
	return null;
});
const latest = list?.episodes?.[list.episodes.length - 1]?.id;
if (latest) {
	await check('/api/episode/{id}', `/api/episode/${latest}`, (res, body) => {
		if (res.status !== 200) return `status ${res.status}`;
		for (const f of ['title', 'audio_file', 'guests', 'guest_start_ms']) if (!(f in (body?.episode || {}))) return `episode lacks "${f}"`;
		if (!Array.isArray(body.episode.chapters)) return 'episode has no chapters array';
		return null;
	});
	await check('/api/episode/{id}/places', `/api/episode/${latest}/places`, (res, body) =>
		res.status !== 200 ? `status ${res.status}` : !Array.isArray(body?.places) ? 'no places array' : null);
	await check('audio (range request)', `/audio/${latest}.m4a`, res =>
		res.status !== 206 ? `status ${res.status}, expected 206`
			: !res.headers.get('etag') ? 'no ETag' : null, { headers: { Range: 'bytes=0-99' } });
}
// The newest show may still play from its MP3 (until repair-missing-m4a.js); the oldest is an .m4a
const oldest = list?.episodes?.[0]?.id;
if (oldest) {
	await check('audio .m4a (oldest show)', `/audio/${oldest}.m4a`, res =>
		res.status !== 206 ? `status ${res.status}, expected 206`
			: res.headers.get('content-type') !== 'audio/mp4' ? `content-type ${res.headers.get('content-type')}, expected audio/mp4`
			: !/^bytes 0-99\/\d+$/.test(res.headers.get('content-range') || '') ? `Content-Range ${res.headers.get('content-range')}`
			: !res.headers.get('etag') || !res.headers.get('last-modified') ? 'no ETag or Last-Modified' : null, { headers: { Range: 'bytes=0-99' } });
}
// Today in San Francisco, with shows (from a nearby day when none aired on this one)
const pacificToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', month: '2-digit', day: '2-digit' }).format(new Date());
await check('/api/on-this-day', '/api/on-this-day', (res, body) =>
	res.status !== 200 ? `status ${res.status}`
		: body?.date !== pacificToday ? `date ${body?.date}, expected today's Pacific date ${pacificToday}`
		: !(body.episodes?.length >= 1) ? 'no episodes'
		: !('chapter_count' in body.episodes[0]) ? 'episodes lack "chapter_count"' : null);
// No show has aired on January 2, so the section falls back to a nearby day with
// one (12-31 since the only January 1 show, 2015's all-music one, came off the site).
const NEAR_JAN_2 = ['12-29', '12-30', '12-31', '01-01', '01-03', '01-04', '01-05'];
await check('/api/on-this-day fallback', '/api/on-this-day?date=01-02', (res, body) =>
	res.status !== 200 ? `status ${res.status}`
		: !NEAR_JAN_2.includes(body?.shown_date) ? `shown_date ${body?.shown_date}, expected a day near 01-02`
		: !(body.episodes?.length >= 1) ? 'no episodes' : null);
// Transcript search needs the admin password. A request without one isn't
// counted as a wrong guess, so this never trips the guess limit.
await check('keyword search without password', '/api/search?q=stairway', status(401));
await check('semantic search without password', '/api/semantic-search?q=coffee', status(401));
// Keyword search ranks episodes by matching lines: the 2016 staircase show says "stairway" most.
// The password only goes over https, or to this machine
const PASSWORD_SAFE = BASE === 'https://rollovereasy.org' || /^http:\/\/([\w-]+\.)*localhost(:\d+)?$|^http:\/\/127\.0\.0\.1(:\d+)?$/.test(BASE);
if (process.env.ADMIN_PASSWORD && PASSWORD_SAFE) {
	await check('/api/search', '/api/search?q=stairway', (res, body) => {
		if (res.status !== 200) return `status ${res.status}`;
		const first = body?.results?.[0]?.episode_id;
		if (!first?.includes('_2016-03-03_')) return `first result is ${first}, expected the 2016-03-03 show`;
		return body.has_more === true ? null : `has_more is ${body.has_more}, expected true`;
	}, { headers: { 'X-Admin-Password': process.env.ADMIN_PASSWORD } });
} else {
	skipped.push(process.env.ADMIN_PASSWORD ? 'search ranking (the password only goes to rollovereasy.org or this machine)' : 'search ranking (set ADMIN_PASSWORD to run it)');
}
await check('/api/guests', '/api/guests', (res, body) =>
	res.status !== 200 ? `status ${res.status}` : !Array.isArray(body?.guests) || body.guests.length === 0 ? 'no guests' : null);
// Browsers should keep a copy (an hour).
const map = await check('/api/map-places', '/api/map-places', (res, body) =>
	res.status !== 200 ? `status ${res.status}`
		: !Array.isArray(body?.places) || body.places.length === 0 ? 'no places'
		: !/max-age=[1-9]/.test(res.headers.get('cache-control') || '') ? `Cache-Control is ${JSON.stringify(res.headers.get('cache-control'))}, expected a max-age` : null);
const placeName = map?.places?.[0]?.name;
if (placeName) {
	await check('/api/place-detail', `/api/place-detail?name=${encodeURIComponent(placeName)}`, status(200));
}
// An unfinished episode still has its id as its title; /latest must skip it.
await check('/api/episodes/latest', '/api/episodes/latest', (res, body) =>
	res.status !== 200 ? `status ${res.status}`
		: !body?.episode?.title || body.episode.title === body.episode.id ? `title is ${JSON.stringify(body?.episode?.title)}` : null);
await check('/api/episodes/stats', '/api/episodes/stats', status(200));

if (failures.length) {
	console.error(`Smoke test FAILED against ${BASE}: ${failures.length} problem(s), ${passed} passed`);
	for (const f of failures) console.error('  ✗ ' + f);
	process.exit(1);
}
console.log(`Smoke test passed against ${BASE}: ${passed} checks` + (skipped.length ? `; skipped ${skipped.join(', ')}` : ''));

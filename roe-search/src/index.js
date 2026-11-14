import FRONTEND_HTML from './frontend.html';
import EPISODES_HTML from './episodes.html';
import GUESTS_HTML from './guests.html';
import ADMIN_HTML from './admin.html';
import MAP_HTML from './map.html';
import FERRY_BUILDING_WEBP from './ferry-building-v2.webp';
import LEAFLET_JS from './vendor/leaflet-1.9.4.js';
import LEAFLET_CSS from './vendor/leaflet-1.9.4.css';
import FUSE_JS from './vendor/fuse-7.0.0.min.js';
import MINI_GLOBE_JS from './mini-globe.js';
import CHAPTERS_JS from './chapters.js';
import { HOST_NAMES } from '../../roe-pipeline/src/hosts.js';
import { decodePathPart, ifRangeMatches, parseRange, rangeBounds, rateLimitKey } from './http.js';
import { guestLists, NO_GUESTS } from './guests.js';
import { parseChapters, chapterCount } from './chapter-list.js';

// ── Rate limiting ─────────────────────────────────────────────────────
// Per-IP budgets, counted by Cloudflare's rate-limiting bindings ("ratelimits"
// in wrangler.jsonc, which also sets their sizes), so every copy of the Worker
// draws on the same count. An IPv6 client counts as its /64 (rateLimitKey). Cloudflare counts per location and may let a few
// extra through: this slows one client hammering the site; it isn't exact
// accounting.
//
// Each kind of route has its own budget, so a busy map session can't use up
// search. Routes with none: the pages, /audio, the admin API (behind its
// password, whose wrong guesses have their own limit: see Admin password) and
// the public feeds /api/episodes/latest and /api/episodes/stats, which other
// sites read and browsers cache for an hour.
function rateLimiterFor(pathname) {
	switch (pathname) {
		case '/api/search':
			return 'SEARCH_LIMITER';
		case '/api/semantic-search':
			return 'SEMANTIC_LIMITER';
		case '/api/map-places':
		case '/api/place-detail':
		case '/api/episodes':
		case '/api/guests':
		case '/api/on-this-day':
			return 'BROWSE_LIMITER';
	}
	// One episode, or its places. A bigger budget: /episodes asks for each card's
	// places as it scrolls into view, so a quick scroll makes hundreds of these.
	if (pathname.startsWith('/api/episode/')) return 'EPISODE_LIMITER';
	return null;
}

const missingLimiters = new Set();

// Whether this request is within its budget. With no binding (an old local
// config) or a failed check the request goes through: a fault in the limiter
// shouldn't take the site down with it.
async function withinRateLimit(env, name, key) {
	const limiter = env[name];
	if (!limiter) {
		if (!missingLimiters.has(name)) {
			missingLimiters.add(name);
			console.warn(`No ${name} binding, so its routes are not rate limited`);
		}
		return true;
	}
	try {
		const { success } = await limiter.limit({ key });
		return success;
	} catch (err) {
		console.error(`${name} failed; letting the request through`, err);
		return true;
	}
}

// ── Security headers ──────────────────────────────────────────────────

const HTML_HEADERS = {
	'Content-Type': 'text/html; charset=utf-8',
	'X-Content-Type-Options': 'nosniff',
	'X-Frame-Options': 'DENY',
	'Referrer-Policy': 'strict-origin-when-cross-origin',
	// Browsers that have seen the site use https only, for 180 days (subdomains
	// left out: foggy.rollovereasy.org is another project). Ignored over http.
	'Strict-Transport-Security': 'max-age=15552000',
};

// The one address the site lives at. Plain http and www.rollovereasy.org get a
// permanent redirect there, so the admin password never crosses the network
// unencrypted and www works. Other hosts (roe.localhost in development) are left alone.
const CANONICAL_HOST = 'rollovereasy.org';

function canonicalRedirect(url) {
	const host = url.hostname.replace(/\.$/, ''); // "rollovereasy.org." is the same name
	const www = host === `www.${CANONICAL_HOST}`;
	if (!www && !(host === CANONICAL_HOST && (url.protocol === 'http:' || host !== url.hostname))) return null;
	return Response.redirect(`https://${CANONICAL_HOST}${url.pathname}${url.search}`, 301);
}

// Deliberately unchanged for cross-site consumers. /api/episodes/latest sets its
// own Access-Control-Allow-Origin: * instead of adding callers here, because
// adding an origin to this list opens *every* endpoint to it, including
// /api/admin/*. One public endpoint should not cost that.
const ALLOWED_ORIGINS = ['https://rollovereasy.org', 'https://www.rollovereasy.org'];

function getCorsOrigin(request) {
	const origin = request.headers.get('Origin');
	if (!origin) return null;
	if (ALLOWED_ORIGINS.includes(origin)) return origin;
	// Allow localhost for development
	if (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) return origin;
	return null;
}

// Constant-time string compare. Plain `===` short-circuits at the first
// differing byte, leaking a timing signal about how many leading characters
// matched. HMAC-ing both sides with a fresh random key reduces the comparison
// to two fixed-length (32-byte) MACs that we diff in constant time.
async function timingSafeEqual(a, b) {
	const enc = new TextEncoder();
	const key = await crypto.subtle.importKey(
		'raw', crypto.getRandomValues(new Uint8Array(32)),
		{ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
	);
	const [macA, macB] = await Promise.all([
		crypto.subtle.sign('HMAC', key, enc.encode(a)),
		crypto.subtle.sign('HMAC', key, enc.encode(b)),
	]);
	const ua = new Uint8Array(macA), ub = new Uint8Array(macB);
	let diff = 0;
	for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
	return diff === 0;
}

// ── Admin password ────────────────────────────────────────────────────
// Wrong passwords are counted per IP, an IPv6 client per /64 (ADMIN_GUESS_LIMITER: 5 a minute). Past
// that, the client is shut out of every password route for ADMIN_BLOCK_SEC,
// the right password included: counting only the misses would let a guesser
// carry on regardless and just wait for a 200. The block is kept in this
// location's cache, the same scope as the count. A request with no password
// isn't counted, so loading the admin page before logging in costs nothing.
const ADMIN_BLOCK_SEC = 15 * 60;

// One fixed host, so rollovereasy.org and www. share a client's block.
const adminBlockKey = clientIP => new Request(`https://rollovereasy.org/__admin-block/${encodeURIComponent(clientIP)}`);

async function adminBlocked(clientIP) {
	try {
		return !!(await caches.default.match(adminBlockKey(clientIP)));
	} catch (err) {
		console.error('Could not read the admin block list', err);
		return false;
	}
}

async function blockAdmin(clientIP) {
	try {
		await caches.default.put(adminBlockKey(clientIP), new Response('blocked', {
			headers: { 'Cache-Control': `max-age=${ADMIN_BLOCK_SEC}` },
		}));
	} catch (err) {
		console.error('Could not block a client after too many wrong passwords', err);
	}
}

// Null when the request has the right admin password; otherwise the answer to send.
async function refuseAdmin(request, env, clientIP) {
	const password = request.headers.get('X-Admin-Password');
	if (!password || !env.ADMIN_PASSWORD) return json({ error: 'Unauthorized' }, 401, request);
	const tooMany = () => json({ error: `Too many wrong passwords. Try again in ${ADMIN_BLOCK_SEC / 60} minutes.` }, 429, request,
		{ 'Retry-After': String(ADMIN_BLOCK_SEC) });
	if (await adminBlocked(clientIP)) return tooMany();
	if (await timingSafeEqual(password, env.ADMIN_PASSWORD)) return null;
	if (!(await withinRateLimit(env, 'ADMIN_GUESS_LIMITER', clientIP))) {
		await blockAdmin(clientIP);
		return tooMany();
	}
	return json({ error: 'Unauthorized' }, 401, request);
}

// CORS preflight. The actual responses set Allow-Origin via json(); a preflight
// additionally needs Allow-Methods/Headers so cross-origin requests carrying
// the custom X-Admin-Password header (e.g. www. vs apex) aren't rejected.
function handleCorsPreflight(request) {
	const headers = {
		'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password',
		'Access-Control-Max-Age': '86400',
	};
	const origin = getCorsOrigin(request);
	if (origin) {
		headers['Access-Control-Allow-Origin'] = origin;
		headers['Vary'] = 'Origin';
	}
	return new Response(null, { status: 204, headers });
}

// ── Router ────────────────────────────────────────────────────────────

export default {
	async fetch(request, env) {
		try {
			return await handleRequest(request, env);
		} catch (err) {
			// Anything a route did not catch: log it for the dashboard and answer
			// with a 500 (JSON for the API) instead of Cloudflare's error page.
			const url = new URL(request.url);
			console.error('Unhandled error', { method: request.method, path: url.pathname, search: url.search }, err);
			if (url.pathname.startsWith('/api/')) {
				return json({ error: 'Something went wrong. Try again.' }, 500, request);
			}
			return new Response('Something went wrong. Try again.', {
				status: 500,
				headers: { 'Content-Type': 'text/plain; charset=utf-8' },
			});
		}
	},
};

async function handleRequest(request, env) {
	const url = new URL(request.url);
	// What the rate limits and the admin block count by: the address, or an IPv6 address's /64
	const clientIP = rateLimitKey(request.headers.get('CF-Connecting-IP') || 'unknown');

	const redirect = canonicalRedirect(url);
	if (redirect) return redirect;

	// CORS preflight for cross-origin API requests
	if (request.method === 'OPTIONS') {
		return handleCorsPreflight(request);
	}

	// Admin routes — password protected
	if (url.pathname === '/admin') {
		return new Response(ADMIN_HTML, { headers: HTML_HEADERS });
	}
	if (url.pathname.startsWith('/api/admin/')) {
		const refusal = await refuseAdmin(request, env, clientIP);
		if (refusal) return refusal;
		return handleAdminApi(url, env, request);
	}
	// Transcript search is for the admin page only (X6).
	if (url.pathname === '/api/search' || url.pathname === '/api/semantic-search') {
		const refusal = await refuseAdmin(request, env, clientIP);
		if (refusal) return refusal;
	}

	// Spend the route's budget, if it has one (see Rate limiting). The 429 has
	// the same CORS headers as the route's other answers.
	const limiter = rateLimiterFor(url.pathname);
	if (limiter && !(await withinRateLimit(env, limiter, clientIP))) {
		return json({ error: 'Rate limit exceeded. Try again in a minute.' }, 429, request, { 'Retry-After': '60' });
	}

	if (url.pathname === '/map') {
		return new Response(MAP_HTML, { headers: HTML_HEADERS });
	}
	if (url.pathname === '/api/map-places') {
		return handleMapPlaces(env, request);
	}
	if (url.pathname === '/api/place-detail') {
		return handlePlaceDetail(url, env, request);
	}

	if (url.pathname === '/api/search') {
		return handleSearch(url, env, request);
	}
	if (url.pathname === '/api/semantic-search') {
		return handleSemanticSearch(url, env, request);
	}
	// Ahead of /api/episodes for readability only — that route is an exact
	// match, so it could not swallow this one.
	if (url.pathname === '/api/episodes/latest') {
		return handleLatestEpisode(url, env, request);
	}
	if (url.pathname === '/api/episodes/stats') {
		return handleEpisodeStats(env, request);
	}
	if (url.pathname === '/api/episodes') {
		return handleEpisodes(env, request);
	}
	if (url.pathname === '/api/on-this-day') {
		return handleOnThisDay(url, env, request);
	}
	if (url.pathname === '/api/guests') {
		return handleGuests(env, request);
	}
	if (url.pathname.startsWith('/api/episode/')) {
		const rest = url.pathname.slice('/api/episode/'.length);
		const places = rest.endsWith('/places');
		// A broken percent-escape (bots send "%C0%AF") names no episode
		const episodeId = decodePathPart(places ? rest.slice(0, -'/places'.length) : rest);
		if (episodeId === null) return json({ error: 'Episode not found' }, 404, request);
		return places ? handleEpisodePlaces(episodeId, env, request) : handleEpisodeById(episodeId, env, request);
	}
	if (url.pathname === '/episodes') {
		return new Response(EPISODES_HTML, { headers: HTML_HEADERS });
	}
	if (url.pathname === '/guests') {
		return new Response(GUESTS_HTML, { headers: HTML_HEADERS });
	}
	if (url.pathname.startsWith('/audio/')) {
		return handleAudio(request, url, env);
	}
	// The header photo on every page (800 px, faint behind the title), and the map
	// pages' Leaflet and Fuse, served from here rather than unpkg so a slow or
	// failed CDN can't hold up or break a page. Cached for good, so a new version
	// needs a new name: the file, here and in the pages that use it.
	// The episode cards' mini-maps (src/mini-globe.js). Re-checked on every visit, so its name never has to change
	// (Leaflet's and Fuse's are versioned and kept for good instead).
	if (url.pathname === '/mini-globe.js') {
		return new Response(MINI_GLOBE_JS, {
			headers: {
				'Content-Type': 'text/javascript; charset=utf-8',
				'Cache-Control': 'no-cache',
				'X-Content-Type-Options': 'nosniff',
			},
		});
	}
	// The cards' "Chapters" list (src/chapters.js), re-checked on every visit like the mini-maps' script
	if (url.pathname === '/chapters.js') {
		return new Response(CHAPTERS_JS, {
			headers: {
				'Content-Type': 'text/javascript; charset=utf-8',
				'Cache-Control': 'no-cache',
				'X-Content-Type-Options': 'nosniff',
			},
		});
	}
	const asset = STATIC_FILES[url.pathname];
	if (asset) {
		return new Response(asset[0], {
			headers: {
				'Content-Type': asset[1],
				'Cache-Control': 'public, max-age=31536000, immutable',
				'X-Content-Type-Options': 'nosniff',
			},
		});
	}
	if (url.pathname === '/robots.txt') {
		// Search engines are welcome (the owner's call, Nov 2026; March's block-all rule is gone).
		// On rollovereasy.org, Cloudflare's managed robots.txt puts its own section above
		// this one, which keeps the AI-training crawlers out.
		return new Response('User-agent: *\nAllow: /\n', {
			headers: { 'Content-Type': 'text/plain; charset=utf-8' },
		});
	}
	if (url.pathname.startsWith('/api/')) {
		return json({ error: 'Not found' }, 404, request);
	}
	// The homepage lives at "/" (shared links use ?episode=). Anything else is
	// an unknown page: still show the homepage, but say so with a 404.
	return new Response(FRONTEND_HTML, {
		status: url.pathname === '/' ? 200 : 404,
		headers: HTML_HEADERS,
	});
}

const STATIC_FILES = {
	'/ferry-building-v2.webp': [FERRY_BUILDING_WEBP, 'image/webp'],
	'/vendor/leaflet-1.9.4.js': [LEAFLET_JS, 'text/javascript; charset=utf-8'],
	'/vendor/leaflet-1.9.4.css': [LEAFLET_CSS, 'text/css; charset=utf-8'],
	'/vendor/fuse-7.0.0.min.js': [FUSE_JS, 'text/javascript; charset=utf-8'],
};

function sanitizeFtsQuery(input) {
	const terms = input
		.replace(/["\*\(\)\{\}\[\]:^~]/g, ' ')
		.split(/\s+/)
		.filter(t => t.length > 0)
		.map(t => '"' + t.replace(/"/g, '') + '"');
	if (terms.length === 0) return null;
	return terms.join(' ');
}

// Matching lines sent per keyword-search card (hits carries the full count).
const SEARCH_LINES_PER_EPISODE = 10;

async function handleSearch(url, env, request) {
	const query = url.searchParams.get('q')?.trim();
	if (!query) {
		return json({ error: 'Missing ?q= parameter' }, 400, request);
	}

	const sanitized = sanitizeFtsQuery(query);
	if (!sanitized) {
		return json({ error: 'Invalid search query' }, 400, request);
	}

	const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
	const pageSize = 20;
	const offset = (page - 1) * pageSize;

	try {
	// Paginate by episodes, not segments — avoids duplicate episode cards. The
	// episodes with the most matching lines come first, newest first among ties.
	// total_episodes (the same on every row) counts all matching episodes, for has_more.
	// Each card carries its first SEARCH_LINES_PER_EPISODE matching lines, in time
	// order, and hits, the episode's full count: all the lines of 20 episodes came
	// to 1.9 MB for "the".
	const { results } = await env.DB.prepare(`
		WITH matched_episodes AS (
			SELECT
				e.id AS episode_id,
				COUNT(*) AS hits,
				COUNT(*) OVER () AS total_episodes
			FROM transcript_fts fts
			JOIN transcript_segments s ON s.rowid = fts.rowid
			JOIN episodes e ON e.id = s.episode_id
			WHERE transcript_fts MATCH ?1
			GROUP BY e.id
			ORDER BY hits DESC, e.id DESC
			LIMIT ?2 OFFSET ?3
		),
		matched_lines AS (
			SELECT
				s.episode_id,
				s.start_ms,
				s.end_ms,
				s.text,
				ROW_NUMBER() OVER (PARTITION BY s.episode_id ORDER BY s.start_ms) AS line_no
			FROM matched_episodes me
			JOIN transcript_segments s ON s.episode_id = me.episode_id
			JOIN transcript_fts fts ON fts.rowid = s.rowid
			WHERE transcript_fts MATCH ?1
		)
		SELECT
			me.episode_id,
			e.title AS episode_title,
			e.duration_ms AS episode_duration_ms,
			e.summary AS episode_summary,
			me.hits,
			l.start_ms,
			l.end_ms,
			l.text,
			me.total_episodes
		FROM matched_episodes me
		JOIN episodes e ON e.id = me.episode_id
		JOIN matched_lines l ON l.episode_id = me.episode_id
		WHERE l.line_no <= ?4
		ORDER BY me.hits DESC, me.episode_id DESC, l.start_ms
	`)
		.bind(sanitized, pageSize, offset, SEARCH_LINES_PER_EPISODE)
		.all();

	// Group results by episode
	const episodeMap = new Map();
	for (const row of results) {
		if (!episodeMap.has(row.episode_id)) {
			episodeMap.set(row.episode_id, {
				episode_id: row.episode_id,
				title: row.episode_title,
				duration_ms: row.episode_duration_ms,
				summary: row.episode_summary,
				audio_file: `/audio/${row.episode_id}.m4a`,
				hits: row.hits,
				matches: [],
			});
		}
		episodeMap.get(row.episode_id).matches.push({
			start_ms: row.start_ms,
			end_ms: row.end_ms,
			text: row.text,
		});
	}

	// Sort matches chronologically within each episode
	for (const ep of episodeMap.values()) {
		ep.matches.sort((a, b) => a.start_ms - b.start_ms);
	}

	return json({
		query,
		page,
		results: Array.from(episodeMap.values()),
		// Another page exists if matching episodes remain after this one.
		has_more: offset + episodeMap.size < (results[0]?.total_episodes ?? 0),
	}, 200, request);
	} catch (err) {
		console.error('/api/search failed', { query, page }, err);
		return json({ error: 'Search failed. Try simplifying your query.' }, 400, request);
	}
}

async function handleSemanticSearch(url, env, request) {
	const query = url.searchParams.get('q')?.trim();
	if (!query) {
		return json({ error: 'Missing ?q= parameter' }, 400, request);
	}

	try {
		// Embed the query
		const embeddingResult = await env.AI.run('@cf/baai/bge-base-en-v1.5', { text: [query] });
		const queryVector = embeddingResult?.data?.[0];
		if (!queryVector) {
			return json({ error: 'Could not embed the query. Try again.' }, 502, request);
		}

		// Query Vectorize. 50 is the most it returns with returnMetadata: 'all'.
		const vectorResults = await env.VECTORIZE.query(queryVector, {
			topK: 50,
			returnMetadata: 'all',
		});
		// Closest first (cosine: higher is closer), so each card sits where its best chunk ranks.
		const matches = (vectorResults?.matches || []).sort((a, b) => b.score - a.score);

		// Collect unique episode IDs to enrich with D1 metadata. Skip any
		// vector that's missing metadata or an episode_id rather than letting
		// `undefined` leak into the response (e.g. "/audio/undefined.m4a").
		const episodeIds = [...new Set(matches.map((m) => m.metadata?.episode_id).filter(Boolean))];

		let episodeMeta = {};
		if (episodeIds.length > 0) {
			const placeholders = episodeIds.map(() => '?').join(', ');
			const { results } = await env.DB.prepare(
				`SELECT id, title, duration_ms, summary FROM episodes WHERE id IN (${placeholders})`
			)
				.bind(...episodeIds)
				.all();
			for (const row of results) {
				episodeMeta[row.id] = row;
			}
		}

		// Group results by episode (same pattern as handleSearch)
		const episodeMap = new Map();
		for (const match of matches) {
			const meta = match.metadata;
			if (!meta || !meta.episode_id) continue;
			const epId = meta.episode_id;
			// Vectors outlive deleted episodes, and a card for one would have dead audio.
			if (!episodeMeta[epId]) continue;

			if (!episodeMap.has(epId)) {
				const dbMeta = episodeMeta[epId];
				episodeMap.set(epId, {
					episode_id: epId,
					title: dbMeta.title || meta.title,
					duration_ms: dbMeta.duration_ms || null,
					summary: dbMeta.summary || null,
					audio_file: `/audio/${epId}.m4a`,
					matches: [],
				});
			}
			episodeMap.get(epId).matches.push({
				start_ms: meta.start_ms,
				end_ms: meta.end_ms,
				text: meta.text,
				score: match.score,
			});
		}

		// Sort matches chronologically within each episode
		for (const ep of episodeMap.values()) {
			ep.matches.sort((a, b) => a.start_ms - b.start_ms);
		}

		return json({
			query,
			page: 1,
			results: Array.from(episodeMap.values()),
			has_more: false,
		}, 200, request);
	} catch (err) {
		console.error('/api/semantic-search failed', { query }, err);
		return json({ error: 'Semantic search failed. Try again.' }, 500, request);
	}
}

// The newest episode and a link to it, and nothing else. /api/episodes is the
// only other listing and it returns every episode (several hundred KB) to render
// one line, which is why this exists rather than a limit param on that route.
//
// ORDER BY id DESC, not published_at: most rows (529 of 544 in Sep 2026) have a
// null published_at, so that column cannot order the table. Episode ids are
// roll-over-easy_YYYY-MM-DD_HH-MM-SS with zero-padded dates, so sorting them as
// text is sorting them by date — the same assumption handleEpisodes already
// makes. The date is read back out of the id for the same reason.
//
// Only complete episodes count, here and in the stats below: a pipeline run
// that stops partway leaves a row whose title is still its id, with no summary
// or audio, and other sites show whatever this returns.
const COMPLETE_EPISODE = "title <> id AND summary IS NOT NULL AND TRIM(summary) <> '' AND audio_file IS NOT NULL";

async function handleLatestEpisode(url, env, request) {
	try {
		const episode = await env.DB.prepare(
			`SELECT id, title, duration_ms FROM episodes WHERE ${COMPLETE_EPISODE} ORDER BY id DESC LIMIT 1`
		).first();

		if (!episode) {
			return json({ error: 'No episodes found.' }, 404, request);
		}

		const date = (episode.id.match(/_(\d{4}-\d{2}-\d{2})_/) || [])[1] || null;

		// Open to any origin, and deliberately not via ALLOWED_ORIGINS: this is
		// public podcast metadata, sent with no credentials, so there is nothing
		// here to protect — whereas listing a caller in ALLOWED_ORIGINS would
		// hand it every other endpoint too. A plain GET with no custom headers
		// is a simple request, so no preflight has to be answered for it.
		//
		// A new episode appears weekly at most, so an hour of caching costs
		// freshness nothing and spares the database the repeat reads.
		const PUBLIC = {
			'Access-Control-Allow-Origin': '*',
			'Cache-Control': 'public, max-age=3600',
		};

		return json({
			episode: {
				id: episode.id,
				title: episode.title,
				date,
				duration_ms: episode.duration_ms,
				// Matches the share link the episodes page builds for itself.
				url: url.origin + '/episodes#' + episode.id,
			},
		}, 200, null, PUBLIC);
	} catch (err) {
		console.error('/api/episodes/latest failed', err);
		return json({ error: 'Failed to load the latest episode.' }, 500, null,
			{ 'Access-Control-Allow-Origin': '*' });
	}
}

// Archive totals in one small response, for the same reason as
// /api/episodes/latest: the alternative is pulling every episode and adding
// them up in the client. Public CORS and caching for the same reasons too — the
// numbers move once a week at most. Totals cover complete episodes only, so
// latest_date agrees with /api/episodes/latest, and the hosts aren't guests.
async function handleEpisodeStats(env, request) {
	try {
		const [totals, guests] = await Promise.all([
			env.DB.prepare(
				'SELECT COUNT(*) AS episodes, SUM(duration_ms) AS total_ms, ' +
				`MIN(id) AS first_id, MAX(id) AS last_id FROM episodes WHERE ${COMPLETE_EPISODE}`
			).first(),
			env.DB.prepare(
				'SELECT COUNT(DISTINCT guest_name) AS guests FROM episode_guests ' +
				`WHERE LOWER(TRIM(guest_name)) NOT IN (${HOST_NAMES.map((_, i) => '?' + (i + 1)).join(', ')})`
			).bind(...HOST_NAMES.map(name => name.toLowerCase())).first(),
		]);

		const dateOf = id => (id && (id.match(/_(\d{4}-\d{2}-\d{2})_/) || [])[1]) || null;

		return json({
			stats: {
				episodes: totals?.episodes ?? 0,
				// Rounded here so every caller shows the same number.
				hours: Math.round((totals?.total_ms ?? 0) / 3600000),
				guests: guests?.guests ?? 0,
				first_date: dateOf(totals?.first_id),
				latest_date: dateOf(totals?.last_id),
			},
		}, 200, null, {
			'Access-Control-Allow-Origin': '*',
			'Cache-Control': 'public, max-age=3600',
		});
	} catch (err) {
		console.error('/api/episodes/stats failed', err);
		return json({ error: 'Failed to load archive stats.' }, 500, null,
			{ 'Access-Control-Allow-Origin': '*' });
	}
}

async function handleEpisodes(env, request) {
	try {
		const [{ results: episodes }, { results: guestRows }] = await Promise.all([
			env.DB.prepare(`
				SELECT e.id, e.title, e.duration_ms, e.published_at, e.summary, e.guest_start_ms,
				       ${chapterCount('e.chapters')} AS chapter_count,
				       COALESCE(pc.cnt, 0) AS place_count
				FROM episodes e
				LEFT JOIN (SELECT episode_id, COUNT(*) AS cnt FROM place_mentions GROUP BY episode_id) pc
				  ON pc.episode_id = e.id
				ORDER BY e.id
			`).all(),
			env.DB.prepare('SELECT episode_id, guest_name, at_interview FROM episode_guests ORDER BY at_interview DESC, rowid').all(),
		]);

		const lists = guestLists(guestRows);
		const enriched = episodes.map(ep => ({
			...ep,
			...(lists.get(ep.id) ?? NO_GUESTS),
		}));

		return json({ episodes: enriched }, 200, request);
	} catch (err) {
		console.error('/api/episodes failed', err);
		return json({ error: 'Failed to load episodes.' }, 500, request);
	}
}

async function handleAudio(request, url, env) {
	const key = url.pathname.slice('/audio/'.length);
	if (!key || !/^[\w-]+\.m4a$/.test(key)) {
		return new Response('Not found', { status: 404 });
	}

	// bytes=START-END, bytes=START- and the last N bytes (bytes=-N); anything else gets the whole file
	let range = parseRange(request.headers.get('Range'));

	// The .m4a, or until scripts/repair-missing-m4a.js makes it, the raw MP3
	// audio_file names: roe-pipeline can't convert audio, so a new show has only that.
	let objectKey = key;
	let object = await getAudio(env, key, range);
	let isFallback = false;
	if (!object) {
		const rawKey = await rawMp3Key(key.slice(0, -'.m4a'.length), env);
		if (rawKey) {
			objectKey = rawKey;
			object = await getAudio(env, rawKey, range);
			isFallback = true;
		}
	}
	// A range past the end of the file: a 416, unless it came with If-Range, when
	// the file has likely been replaced by a shorter one: the whole new one then
	if (object instanceof Response) {
		if (!request.headers.has('If-Range')) return object;
		range = null;
		object = await getAudio(env, objectKey, null);
	}
	if (!object) {
		return new Response('Not found', { status: 404 });
	}
	// A range resuming bytes from another version of the file (an .m4a replaced
	// since, or the MP3 before it): send the whole file instead.
	if (range && !ifRangeMatches(request.headers.get('If-Range'), object.httpEtag, object.uploaded)) {
		await object.body.cancel();
		range = null;
		object = await getAudio(env, objectKey, null);
		if (!object) return new Response('Not found', { status: 404 });
	}

	const headers = new Headers();
	headers.set('Content-Type', isFallback ? 'audio/mpeg' : 'audio/mp4');
	headers.set('Accept-Ranges', 'bytes');
	// Validators, so a browser can tell a replaced file from the one it has parts of
	headers.set('ETag', object.httpEtag);
	headers.set('Last-Modified', object.uploaded.toUTCString());
	// Don't cache the fallback: once the m4a lands, byte ranges cached from
	// the MP3 would be spliced into the m4a stream.
	headers.set('Cache-Control', isFallback ? 'no-store' : 'public, max-age=86400');

	if (range) {
		const bounds = rangeBounds(range, object.size); // object.size: the whole file, not the slice
		if (!bounds) {
			await object.body.cancel();
			return rangeNotSatisfiable(object.size);
		}
		headers.set('Content-Range', `bytes ${bounds.start}-${bounds.end}/${object.size}`);
		headers.set('Content-Length', String(bounds.length));
		return new Response(object.body, { status: 206, headers });
	}

	headers.set('Content-Length', String(object.size));
	return new Response(object.body, { status: 200, headers });
}

const rangeNotSatisfiable = (size) => new Response('Range Not Satisfiable', {
	status: 416,
	headers: { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' },
});

// One audio file from R2 (a range of it if asked): the object, null if there is
// no such file, or a 416 for a range that starts past its end. R2 refuses a range
// that runs past the end by throwing, so it is asked again for the part that
// exists. Any other failure (R2 down) is thrown on, for the router's 500.
async function getAudio(env, key, range) {
	try {
		return await env.AUDIO.get(key, range ? { range } : {});
	} catch (err) {
		if (!range) throw err;
		const head = await env.AUDIO.head(key);
		if (!head) return null;
		const bounds = rangeBounds(range, head.size);
		if (!bounds) return rangeNotSatisfiable(head.size);
		return env.AUDIO.get(key, { range: { offset: bounds.start, length: bounds.length } });
	}
}

// R2 key of the episode's raw MP3, taken from the audio_file URL the
// roe-pipeline Worker records (…/Roll%20Over%20Easy%20YYYY-MM-DD.mp3).
async function rawMp3Key(episodeId, env) {
	const row = await env.DB.prepare('SELECT audio_file FROM episodes WHERE id = ?1')
		.bind(episodeId)
		.first();
	if (!row?.audio_file) return null;
	try {
		const key = decodeURIComponent(new URL(row.audio_file).pathname.slice(1));
		return key.toLowerCase().endsWith('.mp3') ? key : null;
	} catch (err) {
		console.error('/audio: unreadable audio_file URL', { episodeId, audio_file: row.audio_file }, err);
		return null;
	}
}

async function handleEpisodeById(episodeId, env, request) {
	try {
		const [{ results }, { results: guestRows }] = await Promise.all([
			env.DB.prepare(
				'SELECT id, title, duration_ms, summary, guest_start_ms, chapters FROM episodes WHERE id = ?1'
			).bind(episodeId).all(),
			env.DB.prepare(
				'SELECT episode_id, guest_name, at_interview FROM episode_guests WHERE episode_id = ?1 ORDER BY at_interview DESC, rowid'
			).bind(episodeId).all(),
		]);

		if (results.length === 0) {
			return json({ error: 'Episode not found' }, 404, request);
		}

		const ep = results[0];
		const { chapters, bad } = parseChapters(ep.chapters);
		if (bad) console.error('/api/episode: stored chapters that do not read', { episodeId });
		return json({
			episode: {
				id: ep.id,
				title: ep.title,
				duration_ms: ep.duration_ms,
				summary: ep.summary,
				audio_file: `/audio/${ep.id}.m4a`,
				guest_start_ms: ep.guest_start_ms,
				chapters,
				...(guestLists(guestRows).get(ep.id) ?? NO_GUESTS),
			},
		}, 200, request);
	} catch (err) {
		console.error('/api/episode failed', { episodeId }, err);
		return json({ error: 'Failed to fetch episode' }, 500, request);
	}
}

// Places mentioned in one episode, for the mini-maps on the homepage and
// /episodes. Most-mentioned places across the archive come first, because the
// pages name the first three ("12 places mentioned like …").
async function handleEpisodePlaces(episodeId, env, request) {
	try {
		const { results } = await env.DB.prepare(
			`SELECT p.name, p.lat, p.lng
			 FROM place_mentions pm
			 JOIN places p ON p.id = pm.place_id
			 WHERE pm.episode_id = ?1
			 ORDER BY (SELECT COUNT(*) FROM place_mentions x WHERE x.place_id = p.id) DESC, p.name`
		)
			.bind(episodeId)
			.all();

		return json({ episode_id: episodeId, places: results }, 200, request);
	} catch (err) {
		console.error('/api/episode/places failed', { episodeId }, err);
		return json({ error: 'Failed to fetch places' }, 500, request);
	}
}

async function handleOnThisDay(url, env, request) {
	// Use Pacific time for "today"
	const now = new Date();
	const pacificDate = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
	const month = String(pacificDate.getMonth() + 1).padStart(2, '0');
	const day = String(pacificDate.getDate()).padStart(2, '0');
	const todayMmDd = url.searchParams.get('date') || `${month}-${day}`;

	try {
		// Shows from the nearest calendar day that has any (today on 336 days). off = days
		// from ?1 wrapped to -183..182; 2000 is a leap year so 02-29 parses; ties pick the day before.
		// A subquery, not a JOIN: joined, SQLite re-ran `nearest` for every episode
		// (590K rows read per request on D1, against 1.6K).
		const { results } = await env.DB.prepare(`
			WITH nearest AS (
				SELECT SUBSTR(id, 21, 5) AS mmdd,
				       ((CAST(julianday('2000-' || SUBSTR(id, 21, 5)) - julianday('2000-' || ?1) AS INTEGER) + 549) % 366) - 183 AS off
				FROM episodes
				WHERE julianday('2000-' || ?1) IS NOT NULL
				ORDER BY ABS(off), off
				LIMIT 1
			)
			SELECT id, title, duration_ms, summary, guest_start_ms, ${chapterCount('chapters')} AS chapter_count, SUBSTR(id, 21, 5) AS mmdd
			FROM episodes
			WHERE SUBSTR(id, 21, 5) = (SELECT mmdd FROM nearest)
			ORDER BY id DESC
		`)
			.bind(todayMmDd)
			.all();

		const ids = results.map(r => r.id);
		let lists = new Map();
		if (ids.length > 0) {
			const placeholders = ids.map(() => '?').join(',');
			const { results: guestRows } = await env.DB.prepare(
				`SELECT episode_id, guest_name, at_interview FROM episode_guests WHERE episode_id IN (${placeholders}) ORDER BY at_interview DESC, rowid`
			).bind(...ids).all();
			lists = guestLists(guestRows);
		}

		return json({
			date: todayMmDd,
			// The day the episodes are from: date itself, or the nearest day with shows.
			shown_date: results[0]?.mmdd ?? todayMmDd,
			episodes: results.map(ep => ({
				id: ep.id,
				title: ep.title,
				duration_ms: ep.duration_ms,
				summary: ep.summary,
				guest_start_ms: ep.guest_start_ms,
				chapter_count: ep.chapter_count,
				...(lists.get(ep.id) ?? NO_GUESTS),
				audio_file: `/audio/${ep.id}.m4a`,
			})),
		}, 200, request);
	} catch (err) {
		console.error('/api/on-this-day failed', { date: todayMmDd }, err);
		return json({ error: 'Failed to fetch episodes' }, 500, request);
	}
}

async function handleGuests(env, request) {
	try {
		const { results } = await env.DB.prepare(`
			SELECT g.guest_name, e.id, e.title, e.duration_ms
			FROM episode_guests g
			JOIN episodes e ON e.id = g.episode_id
			ORDER BY g.guest_name COLLATE NOCASE, e.id DESC
		`).all();

		const guestMap = new Map();
		for (const row of results) {
			if (!guestMap.has(row.guest_name)) {
				guestMap.set(row.guest_name, { name: row.guest_name, episodes: [] });
			}
			guestMap.get(row.guest_name).episodes.push({
				id: row.id,
				title: row.title,
				duration_ms: row.duration_ms,
			});
		}

		const guests = Array.from(guestMap.values());
		return json({ guests, total_guests: guests.length }, 200, request);
	} catch (err) {
		// A real error status: an empty list with a 200 read as "no guests yet".
		console.error('/api/guests failed', err);
		return json({ error: 'Failed to load guests.' }, 500, request);
	}
}

async function handleMapPlaces(env, request) {
	try {
		const { results } = await env.DB.prepare(`
			SELECT
				p.id,
				p.name,
				p.lat,
				p.lng,
				COUNT(pm.episode_id) AS episode_count
			FROM places p
			JOIN place_mentions pm ON pm.place_id = p.id
			GROUP BY p.id
			ORDER BY episode_count DESC
		`).all();

		// A place's episodes come with its card (/api/place-detail), not here.
		const places = results.map(p => ({
			name: p.name,
			lat: p.lat,
			lng: p.lng,
			episode_count: p.episode_count,
		}));

		const total_mentions = places.reduce((s, p) => s + p.episode_count, 0);
		// About 120 KB that changes when an episode is added (weekly at most): an hour
		// in the browser's cache spares repeat visits the download and the query.
		return json({ places, total_mentions }, 200, request, { 'Cache-Control': 'public, max-age=3600' });
	} catch (err) {
		console.error('/api/map-places failed', err);
		return json({ error: 'Failed to load places.' }, 500, request);
	}
}

async function handlePlaceDetail(url, env, request) {
	const name = url.searchParams.get('name')?.trim();
	if (!name) return json({ error: 'Missing ?name= parameter' }, 400, request);

	const place = await env.DB.prepare('SELECT id, name FROM places WHERE name = ?1')
		.bind(name).first();
	if (!place) return json({ error: 'Place not found' }, 404, request);

	const { results: rows } = await env.DB.prepare(
		`SELECT pm.episode_id, e.title, pm.snippet, pm.snippet_start_ms
		 FROM place_mentions pm JOIN episodes e ON e.id = pm.episode_id
		 WHERE pm.place_id = ?1`
	).bind(place.id).all();

	const series = rows.map(r => ({
		episode_id: r.episode_id,
		date: (String(r.episode_id).match(/(\d{4}-\d{2}-\d{2})/) || [])[1] || '',
		title: r.title,
		snippet: r.snippet,
		snippet_start_ms: r.snippet_start_ms,
	})).sort((a, b) => a.date.localeCompare(b.date));

	return json({ name: place.name, episode_count: series.length, series }, 200, request);
}

async function handleAdminApi(url, env, request) {
	const path = url.pathname.slice('/api/admin/'.length);

	// The pipeline's ingest log (N5): what became of each recent upload, for the Uploads tab
	if (path === 'ingest-log') {
		try {
			const { results } = await env.DB.prepare(
				'SELECT id, at, key, size, outcome, detail FROM ingest_log ORDER BY id DESC LIMIT 100'
			).all();
			return json({ uploads: results }, 200, request);
		} catch (err) {
			console.error('/api/admin/ingest-log failed', err);
			return json({ error: "Couldn't read the upload log" }, 500, request);
		}
	}

	if (path === 'unreviewed') {
		try {
			// One query for every unreviewed episode and its guests, instead of
			// one guest query per episode (the admin page loads this on every visit).
			const { results } = await env.DB.prepare(`
				SELECT e.id, e.title, e.published_at, g.guest_name
				FROM episodes e
				LEFT JOIN episode_guests g ON g.episode_id = e.id
				WHERE e.guests_reviewed = 0
				ORDER BY e.id DESC, g.guest_name
			`).all();

			const episodes = [];
			const byId = new Map();
			for (const row of results) {
				let ep = byId.get(row.id);
				if (!ep) {
					ep = { id: row.id, title: row.title, published_at: row.published_at, guests: [] };
					byId.set(row.id, ep);
					episodes.push(ep);
				}
				if (row.guest_name !== null) ep.guests.push(row.guest_name);
			}
			return json({ episodes }, 200, request);
		} catch (err) {
			console.error('/api/admin/unreviewed failed', err);
			return json({ error: 'Failed to fetch unreviewed episodes' }, 500, request);
		}
	}

	if (path === 'guest/rename' && request.method === 'POST') {
		try {
			const body = await request.json();
			const old_name = body.old_name;
			const new_name = String(body.new_name ?? '').trim();
			if (!old_name || !new_name) return json({ error: 'Missing old_name or new_name' }, 400, request);
			if (new_name === old_name) return json({ ok: true }, 200, request);
			// Add the new name, then drop the old, in one transaction. An episode that
			// already lists both spellings keeps one row; an UPDATE would hit the
			// (episode_id, guest_name) key there and fail the whole rename.
			await env.DB.batch([
				env.DB.prepare('INSERT OR IGNORE INTO episode_guests (episode_id, guest_name, at_interview) SELECT episode_id, ?1, at_interview FROM episode_guests WHERE guest_name = ?2')
					.bind(new_name, old_name),
				env.DB.prepare('DELETE FROM episode_guests WHERE guest_name = ?1').bind(old_name),
			]);
			return json({ ok: true }, 200, request);
		} catch (err) {
			console.error('/api/admin/guest/rename failed', err);
			return json({ error: 'Rename failed' }, 500, request);
		}
	}

	if (path === 'guest/delete' && request.method === 'POST') {
		try {
			const body = await request.json();
			const { guest_name, episode_id } = body;
			if (!guest_name) return json({ error: 'Missing guest_name' }, 400, request);
			// From one episode (a review-queue card), or from every episode (All Guests)
			const statement = episode_id
				? env.DB.prepare('DELETE FROM episode_guests WHERE guest_name = ?1 AND episode_id = ?2').bind(guest_name, episode_id)
				: env.DB.prepare('DELETE FROM episode_guests WHERE guest_name = ?1').bind(guest_name);
			const { meta } = await statement.run();
			return json({ ok: true, removed: meta?.changes ?? null }, 200, request);
		} catch (err) {
			console.error('/api/admin/guest/delete failed', err);
			return json({ error: 'Delete failed' }, 500, request);
		}
	}

	if (path === 'episode/reviewed' && request.method === 'POST') {
		try {
			const body = await request.json();
			const { episode_id } = body;
			if (!episode_id) return json({ error: 'Missing episode_id' }, 400, request);
			await env.DB.prepare('UPDATE episodes SET guests_reviewed = 1 WHERE id = ?1')
				.bind(episode_id).run();
			return json({ ok: true }, 200, request);
		} catch (err) {
			console.error('/api/admin/episode/reviewed failed', err);
			return json({ error: 'Update failed' }, 500, request);
		}
	}

	if (path === 'episode/duration' && request.method === 'POST') {
		try {
			const body = await request.json();
			const { episode_id, duration_ms } = body;
			if (!episode_id || !duration_ms) return json({ error: 'Missing episode_id or duration_ms' }, 400, request);
			await env.DB.prepare('UPDATE episodes SET duration_ms = ?1 WHERE id = ?2')
				.bind(duration_ms, episode_id).run();
			return json({ ok: true }, 200, request);
		} catch (err) {
			console.error('/api/admin/episode/duration failed', err);
			return json({ error: 'Update failed' }, 500, request);
		}
	}

	return json({ error: 'Not found' }, 404, request);
}

function json(data, status = 200, request, extraHeaders) {
	const headers = {
		'Content-Type': 'application/json',
		'X-Content-Type-Options': 'nosniff',
	};
	if (request) {
		const origin = getCorsOrigin(request);
		if (origin) {
			headers['Access-Control-Allow-Origin'] = origin;
			headers['Vary'] = 'Origin';
		}
	}
	// Pass request as null alongside extraHeaders to opt a route out of the
	// allowlist and set its own CORS — see handleLatestEpisode.
	Object.assign(headers, extraHeaders || {});
	return new Response(JSON.stringify(data), { status, headers });
}

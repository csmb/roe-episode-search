// The "Chapters" list on the episode cards (the homepage's and /episodes'). A page renders a closed toggle for an
// episode with chapters (chapter_count > 0):
//   <div class="chapters" data-episode data-count data-audio data-title data-unit="s|ms">
//     <button type="button" class="chapters-toggle" aria-expanded="false" aria-controls="…">Chapters (14)</button>
//     <ol class="chapter-list" id="…" hidden></ol>
//   </div>
// and this module does the rest: the first time a toggle opens, it fetches the episode's chapters from
// /api/episode/:id and lists them. Each chapter is an .ep-btn.ep-skip-btn with data-audio, data-title and data-start
// in the page's unit (seconds on /episodes, ms on the homepage), so the page's own click handler plays it; this module
// marks the chapter playing until another button plays or the audio fails to load. Its CSS is added here, as
// mini-globe.js adds its own; the toggle's arrow is drawn by CSS from aria-expanded, so screen readers don't read it.
// Spec: docs/superpowers/specs/2026-10-18-episode-chapters-design.md. The pure helpers are exported for npm test.

/** "0:00", "12:35", or "1:02:10" past an hour. */
export function chapterTime(ms) {
	const total = Math.floor(ms / 1000);
	const h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, s = total % 60;
	const ss = String(s).padStart(2, '0');
	return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + ss : m + ':' + ss;
}

export function escapeHtml(str) {
	return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

/** The list's rows: a play button each, with its time and title. A chapter without a whole-number time is left out. */
export function chapterListHtml(chapters, { audio, title, unit }) {
	return chapters.filter(c => Number.isInteger(c?.start_ms) && c.start_ms >= 0).map(c => {
		const time = chapterTime(c.start_ms);
		const start = unit === 'ms' ? c.start_ms : Math.floor(c.start_ms / 1000);
		return '<li><button type="button" class="ep-btn ep-skip-btn chapter-btn" data-audio="' + escapeHtml(audio) + '" data-title="' + escapeHtml(title)
			+ '" data-start="' + escapeHtml(start) + '" aria-label="' + escapeHtml('Play from ' + time + ': ' + c.title) + '">'
			+ '<span class="chapter-time">' + time + '</span><span class="chapter-title">' + escapeHtml(c.title) + '</span></button></li>';
	}).join('');
}

/** Mark `playing` (a row, or null for none) as the chapter playing: its colour and bar, and aria-current for screen readers. */
export function markChapter(rows, playing) {
	for (const r of rows) {
		r.classList.toggle('playing', r === playing);
		if (r === playing) r.setAttribute('aria-current', 'true');
		else r.removeAttribute('aria-current');
	}
}

/** What a failed load shows: the reason, and a button that tries again. */
export function errorHtml() {
	return '<li class="chapter-note">Couldn’t load chapters. <button type="button" class="chapters-retry">Try again</button></li>';
}

const note = text => '<li class="chapter-note">' + escapeHtml(text) + '</li>';

// The pages' colours: #505050/#303030 text, #6b6b6b for times (5.3:1 on white), #c14a05 on #fff3eb for what's playing;
// lighter ones on the dark cards when the system is set to dark.
// Focus rings are the pages' own (:focus-visible, #505050): orange here means playing.
export const CSS = `
.chapters { margin-top: 8px; }
.chapters-toggle { display: inline-flex; align-items: center; gap: 8px; min-height: 32px; padding: 4px 2px; background: none; border: none;
	font: inherit; font-size: 0.85rem; font-weight: 600; color: #505050; cursor: pointer; }
.chapters-toggle::before { content: ''; border-left: 6px solid currentColor; border-block: 5px solid transparent; transition: transform 0.15s ease; }
.chapters-toggle[aria-expanded="true"]::before { transform: rotate(90deg); }
.chapters-toggle:hover { color: #303030; }
.chapter-list { list-style: none; margin: 2px 0 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.chapter-list[hidden] { display: none; }   /* the flex above beats the hidden attribute: closed, the list would stay */
.chapter-list .chapter-btn { display: grid; grid-template-columns: 4.2em minmax(0, 1fr); align-items: baseline; align-content: center; gap: 8px; width: 100%;
	min-height: 36px; padding: 8px; border-radius: 6px; background: none; text-align: left; font-size: 0.85rem; font-weight: 400; color: #303030; }
.chapter-list .chapter-btn:hover { background: #f2f2f2; color: #303030; }
.chapter-list .chapter-btn:active { transform: none; background: #ebebeb; }
.chapter-time { font-variant-numeric: tabular-nums; color: #6b6b6b; }
.chapter-title { overflow-wrap: anywhere; line-height: 1.4; }
.chapter-list .chapter-btn.playing { background: #fff3eb; color: #c14a05; box-shadow: inset 3px 0 0 #c14a05; }
.chapter-list .chapter-btn.playing .chapter-time { color: #c14a05; }
.chapter-note { padding: 8px; font-size: 0.85rem; color: #6b6b6b; }
.chapters-retry { margin-left: 4px; padding: 4px 10px; min-height: 32px; border: none; border-radius: 6px; background: #f7f7f7;
	font: inherit; font-weight: 600; color: #505050; cursor: pointer; }
.chapters-retry:hover { background: #ebebeb; color: #303030; }
@media (max-width: 768px), (pointer: coarse) {
	.chapters-toggle, .chapters-retry { min-height: 44px; }
	.chapter-list .chapter-btn { min-height: 44px; padding: 12px 8px; }
}
@media (prefers-reduced-motion: reduce) {
	.chapters-toggle::before { transition: none; }
}
/* The system's dark setting, on the dark cards: #c8c8c8/#e0e0e0 text, #a3a3a3 times, #ffa36b on #3b2416 for what's playing. */
@media (prefers-color-scheme: dark) {
	.chapters-toggle { color: #c8c8c8; }
	.chapters-toggle:hover { color: #fff; }
	.chapter-list .chapter-btn { color: #e0e0e0; }
	.chapter-list .chapter-btn:hover { background: #2a2a2a; color: #fff; }
	.chapter-list .chapter-btn:active { background: #333; }
	.chapter-time { color: #a3a3a3; }
	.chapter-list .chapter-btn.playing { background: #3b2416; color: #ffa36b; box-shadow: inset 3px 0 0 #ffa36b; }
	.chapter-list .chapter-btn.playing .chapter-time { color: #ffa36b; }
	.chapter-note { color: #a3a3a3; }
	.chapters-retry { background: #2c2c2c; color: #d6d6d6; }
	.chapters-retry:hover { background: #383838; color: #fff; }
}
`;

/** Fetch a card's chapters into its list (once it has them, the list is kept). */
async function load(box) {
	const list = box.querySelector('.chapter-list');
	if (box.dataset.loaded === '1' || box.dataset.loading === '1') return;
	box.dataset.loading = '1';
	list.innerHTML = note('Loading chapters…');
	try {
		const res = await fetch('/api/episode/' + encodeURIComponent(box.dataset.episode));
		if (!res.ok) throw new Error('HTTP ' + res.status);
		const chapters = (await res.json()).episode?.chapters ?? [];
		const html = chapterListHtml(chapters, { audio: box.dataset.audio, title: box.dataset.title, unit: box.dataset.unit });
		if (!html) throw new Error('no chapters in the response');
		list.innerHTML = html;
		box.dataset.loaded = '1';
	} catch (err) {
		list.innerHTML = errorHtml();
		console.error('chapters', box.dataset.episode, err);
	} finally {
		delete box.dataset.loading;
	}
}

/** Open or close a card's list; opening loads the chapters the first time (or after a failed load). */
function toggle(box) {
	const btn = box.querySelector('.chapters-toggle');
	const open = btn.getAttribute('aria-expanded') !== 'true';
	btn.setAttribute('aria-expanded', String(open));
	box.querySelector('.chapter-list').hidden = !open;
	if (open) load(box);
}

if (typeof window !== 'undefined') {
	const style = document.createElement('style');
	style.textContent = CSS;
	document.head.append(style);
	const chapterRows = () => document.querySelectorAll('.chapter-btn');
	document.addEventListener('click', e => {
		const toggleBtn = e.target.closest?.('.chapters-toggle');
		if (toggleBtn) {
			toggle(toggleBtn.closest('.chapters'));
			return;
		}
		const retry = e.target.closest?.('.chapters-retry');
		if (retry) {
			load(retry.closest('.chapters'));
			return;
		}
		// The chapter playing stays marked until another button plays
		const play = e.target.closest?.('.ep-btn[data-audio]');
		if (play) markChapter(chapterRows(), play.classList.contains('chapter-btn') ? play : null);
	});
	// …or the audio fails to load, when the pages unmark their own Play button too
	document.getElementById('audio-player')?.addEventListener('error', () => markChapter(chapterRows(), null));
}

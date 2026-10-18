// The "Chapters" list on the episode cards (the homepage's and /episodes'). A page renders a closed toggle for an
// episode with chapters (chapter_count > 0):
//   <div class="chapters" data-episode data-count data-audio data-title data-unit="s|ms">
//     <button type="button" class="chapters-toggle" aria-expanded="false" aria-controls="…">▸ Chapters (14)</button>
//     <ol class="chapter-list" id="…" hidden></ol>
//   </div>
// and this module does the rest: the first time a toggle opens, it fetches the episode's chapters from
// /api/episode/:id and lists them. Each chapter is an .ep-btn.ep-skip-btn with data-audio, data-title and data-start
// in the page's unit (seconds on /episodes, ms on the homepage), so the page's own click handler plays it; this module
// marks the chapter playing until another button plays. Its CSS is added here, as mini-globe.js adds its own.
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

/** The toggle's words: "▸ Chapters (14)" closed, "▾ Chapters (14)" open. */
export function toggleText(count, open) {
	return (open ? '▾' : '▸') + ' Chapters (' + count + ')';
}

/** The list's rows: a play button each, with its time and title. */
export function chapterListHtml(chapters, { audio, title, unit }) {
	return chapters.map(c => {
		const time = chapterTime(c.start_ms);
		const start = unit === 'ms' ? c.start_ms : Math.floor(c.start_ms / 1000);
		return '<li><button type="button" class="ep-btn ep-skip-btn chapter-btn" data-audio="' + escapeHtml(audio) + '" data-title="' + escapeHtml(title)
			+ '" data-start="' + start + '" aria-label="' + escapeHtml('Play from ' + time + ': ' + c.title) + '">'
			+ '<span class="chapter-time">' + time + '</span><span class="chapter-title">' + escapeHtml(c.title) + '</span></button></li>';
	}).join('');
}

const note = text => '<li class="chapter-note">' + escapeHtml(text) + '</li>';

// The pages' colours: #505050/#303030 text, #6b6b6b for times (5.3:1 on white), #c14a05 on #fff3eb for what's playing.
const CSS = `
.chapters { margin-top: 8px; }
.chapters-toggle { display: inline-flex; align-items: center; gap: 4px; min-height: 32px; padding: 4px 2px; background: none; border: none;
	font: inherit; font-size: 0.85rem; font-weight: 600; color: #505050; cursor: pointer; }
.chapters-toggle:hover { color: #303030; }
.chapters-toggle:focus-visible, .chapter-list .chapter-btn:focus-visible { outline: 2px solid #c14a05; outline-offset: 2px; }
.chapter-list { list-style: none; margin: 2px 0 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.chapter-list .chapter-btn { display: grid; grid-template-columns: 4.2em minmax(0, 1fr); align-items: baseline; align-content: center; gap: 8px; width: 100%;
	min-height: 36px; padding: 6px 8px; border-radius: 6px; background: none; text-align: left; font-size: 0.85rem; font-weight: 400; color: #303030; }
.chapter-list .chapter-btn:hover { background: #f2f2f2; color: #303030; }
.chapter-time { font-variant-numeric: tabular-nums; color: #6b6b6b; }
.chapter-title { overflow-wrap: anywhere; line-height: 1.4; }
.chapter-list .chapter-btn.playing { background: #fff3eb; color: #c14a05; }
.chapter-list .chapter-btn.playing .chapter-time { color: #c14a05; }
.chapter-note { padding: 6px 8px; font-size: 0.85rem; color: #6b6b6b; }
@media (max-width: 768px), (pointer: coarse) {
	.chapters-toggle, .chapter-list .chapter-btn { min-height: 44px; }
}
`;

/** Open or close a card's list; the first open (or one after a failed load) fetches the chapters. */
async function toggle(box) {
	const btn = box.querySelector('.chapters-toggle');
	const list = box.querySelector('.chapter-list');
	const open = btn.getAttribute('aria-expanded') !== 'true';
	btn.setAttribute('aria-expanded', String(open));
	btn.textContent = toggleText(box.dataset.count, open);
	list.hidden = !open;
	if (!open || box.dataset.loaded === '1' || box.dataset.loading === '1') return;
	box.dataset.loading = '1';
	list.innerHTML = note('Loading chapters…');
	try {
		const res = await fetch('/api/episode/' + encodeURIComponent(box.dataset.episode));
		if (!res.ok) throw new Error('HTTP ' + res.status);
		const chapters = (await res.json()).episode?.chapters ?? [];
		if (chapters.length === 0) throw new Error('no chapters in the response');
		list.innerHTML = chapterListHtml(chapters, { audio: box.dataset.audio, title: box.dataset.title, unit: box.dataset.unit });
		box.dataset.loaded = '1';
	} catch (err) {
		list.innerHTML = note('Couldn’t load chapters — try again.');
		console.error('chapters', box.dataset.episode, err);
	} finally {
		delete box.dataset.loading;
	}
}

if (typeof window !== 'undefined') {
	const style = document.createElement('style');
	style.textContent = CSS;
	document.head.append(style);
	document.addEventListener('click', e => {
		const toggleBtn = e.target.closest?.('.chapters-toggle');
		if (toggleBtn) {
			toggle(toggleBtn.closest('.chapters'));
			return;
		}
		// The chapter playing stays marked until another button plays
		const play = e.target.closest?.('.ep-btn[data-audio]');
		if (!play) return;
		for (const b of document.querySelectorAll('.chapter-btn.playing')) if (b !== play) b.classList.remove('playing');
		if (play.classList.contains('chapter-btn')) play.classList.add('playing');
	});
}

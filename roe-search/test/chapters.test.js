// node --test roe-search/test/
// chapters.js's pure helpers: the times, the toggle's words, and the list's markup (every GPT-written word escaped).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { chapterTime, chapterListHtml, escapeHtml, markChapter, errorHtml, CSS } from '../src/chapters.js';

test('times read like the player\'s: m:ss, and h:mm:ss past an hour', () => {
	assert.equal(chapterTime(0), '0:00');
	assert.equal(chapterTime(754_000), '12:34');
	assert.equal(chapterTime(3_730_000), '1:02:10');
});

test('each chapter is a play button in the page\'s unit: seconds on /episodes, ms on the homepage', () => {
	const chapters = [{ start_ms: 0, title: 'Hello' }, { start_ms: 3_730_500, title: 'Late' }];
	const s = chapterListHtml(chapters, { audio: '/audio/x.m4a', title: 'Show', unit: 's' });
	assert.match(s, /^<li><button type="button" class="ep-btn ep-skip-btn chapter-btn" data-audio="\/audio\/x\.m4a" data-title="Show" data-start="0" aria-label="Play from 0:00: Hello">/);
	assert.match(s, /data-start="3730" aria-label="Play from 1:02:10: Late"><span class="chapter-time">1:02:10<\/span><span class="chapter-title">Late<\/span><\/button><\/li>$/);
	assert.match(chapterListHtml(chapters, { audio: '/a', title: 'S', unit: 'ms' }), /data-start="3730500"/);
});

test('titles and attributes are escaped: markup and quotes stay text', () => {
	const html = chapterListHtml([{ start_ms: 0, title: 'Rikki\'s & <b>"Friends"</b>' }], { audio: '/audio/a"b.m4a', title: 'It\'s <on>', unit: 's' });
	assert.ok(!html.includes('<b>'), html);
	assert.match(html, /<span class="chapter-title">Rikki&#x27;s &amp; &lt;b&gt;&quot;Friends&quot;&lt;\/b&gt;<\/span>/);
	assert.match(html, /data-audio="\/audio\/a&quot;b\.m4a" data-title="It&#x27;s &lt;on&gt;"/);
	assert.match(html, /aria-label="Play from 0:00: Rikki&#x27;s &amp; &lt;b&gt;&quot;Friends&quot;&lt;\/b&gt;"/);
	assert.equal(escapeHtml(5), '5');
});

test('a chapter whose time isn\'t a whole number of ms is left out, so nothing but a number reaches data-start', () => {
	const html = chapterListHtml([{ start_ms: '"><img src=x onerror=alert(1)>', title: 'Bad' }, { start_ms: 1.5, title: 'Half' }, { start_ms: 0, title: 'Good' }], { audio: '/a', title: 'S', unit: 'ms' });
	assert.ok(!html.includes('<img') && !html.includes('Bad') && !html.includes('Half'), html);
	assert.match(html, /data-start="0"/);
});

// Stand-ins for the row buttons: a class list and attributes
const row = () => {
	const classes = new Set(), attrs = new Map();
	return {
		classes, attrs,
		classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
		setAttribute: (k, v) => attrs.set(k, v),
		removeAttribute: (k) => attrs.delete(k),
	};
};

test('one row is marked playing, for the eye and for screen readers (aria-current); the rest, or all on a failed load, are cleared', () => {
	const rows = [row(), row(), row()];
	markChapter(rows, rows[1]);
	assert.deepEqual(rows.map((r) => [r.classes.has('playing'), r.attrs.get('aria-current') ?? null]), [[false, null], [true, 'true'], [false, null]]);
	markChapter(rows, rows[2]);
	assert.deepEqual(rows.map((r) => r.classes.has('playing')), [false, false, true]);
	markChapter(rows, null);
	assert.deepEqual(rows.map((r) => r.classes.has('playing') || r.attrs.has('aria-current')), [false, false, false]);
});

test('a failed load says so and offers a real Try again button', () => {
	assert.equal(errorHtml(), '<li class="chapter-note">Couldn\u2019t load chapters. <button type="button" class="chapters-retry">Try again</button></li>');
});


test('a closed list is hidden: its flex layout would otherwise beat the hidden attribute, and it would never close', () => {
	assert.match(CSS, /\.chapter-list\s*\{[^}]*display:\s*flex/, 'the list lays out as flex (the case this guards)');
	assert.match(CSS, /\.chapter-list\[hidden\]\s*\{\s*display:\s*none;?\s*\}/);
});

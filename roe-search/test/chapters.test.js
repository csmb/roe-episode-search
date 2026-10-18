// node --test roe-search/test/
// chapters.js's pure helpers: the times, the toggle's words, and the list's markup (every GPT-written word escaped).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { chapterTime, toggleText, chapterListHtml, escapeHtml } from '../src/chapters.js';

test('times read like the player\'s: m:ss, and h:mm:ss past an hour', () => {
	assert.equal(chapterTime(0), '0:00');
	assert.equal(chapterTime(754_000), '12:34');
	assert.equal(chapterTime(3_730_000), '1:02:10');
});

test('the toggle says how many, and which way it points', () => {
	assert.equal(toggleText(14, false), '▸ Chapters (14)');
	assert.equal(toggleText('14', true), '▾ Chapters (14)');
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

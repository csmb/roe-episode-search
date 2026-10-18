// node --test roe-search/test/
// The chapters the API sends: the stored JSON as a list, and the count, which must never fail a query.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { parseChapters, chapterCount } from '../src/chapter-list.js';

test('the stored chapters as a list; none, or a bad value, gives an empty one', () => {
	assert.deepEqual(parseChapters('[{"start_ms":0,"title":"Hello"},{"start_ms":754000,"title":" Gratitude Tower "}]'),
		{ chapters: [{ start_ms: 0, title: 'Hello' }, { start_ms: 754000, title: 'Gratitude Tower' }], bad: false });
	assert.deepEqual(parseChapters(null), { chapters: [], bad: false });
	assert.deepEqual(parseChapters(''), { chapters: [], bad: false });
	assert.deepEqual(parseChapters('[{"start_ms":0,'), { chapters: [], bad: true });
	assert.deepEqual(parseChapters('{"start_ms":0}'), { chapters: [], bad: true });
});

test('a chapter without a whole-number time or a title is left out, and the value counts as bad', () => {
	assert.deepEqual(parseChapters('[{"start_ms":0,"title":"A"},{"start_ms":"5","title":"B"},{"start_ms":60000,"title":""},{"start_ms":-1,"title":"C"}]'),
		{ chapters: [{ start_ms: 0, title: 'A' }], bad: true });
});

test('the count in SQL: the list\'s length, and 0 for none or a value that isn\'t JSON (never an error)', () => {
	const db = new DatabaseSync(':memory:');
	const count = (value) => db.prepare(`SELECT ${chapterCount('c')} AS n FROM (SELECT ? AS c)`).get(value).n;
	assert.equal(count('[{"start_ms":0,"title":"A"},{"start_ms":1,"title":"B"}]'), 2);
	assert.equal(count(null), 0);
	assert.equal(count('[]'), 0);
	assert.equal(count('[{"start_ms":0,'), 0);
	assert.equal(count('{"a":1}'), 0);
});

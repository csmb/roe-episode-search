// node --test scripts/test/*.test.js
// process-episode.js seedSQL: the one import that replaces an episode's transcript lines.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roe-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.ROE_PERSIST_TO ??= tmp; // a test run: no keys from .env
const { seedSQL, STEPS, chaptersWriteSQL } = await import('../process-episode.js');
const { DatabaseSync } = await import('node:sqlite');

const lines = (n) => Array.from({ length: n }, (_, i) => ({ start_ms: i * 1000, end_ms: i * 1000 + 900, text: `Line ${i}` }));
const statements = (sql) => sql.trim().split('\n');

test('the row comes first (the lines point at it), then the delete, the chapters cleared, the lines 50 at a time, and the length last', () => {
	const sql = statements(seedSQL('roll-over-easy_2030-01-02_07-30-00', lines(120), 7_200_000));
	assert.equal(sql.length, 3 + 3 + 1);
	assert.equal(sql[0], "INSERT OR IGNORE INTO episodes (id, title) VALUES ('roll-over-easy_2030-01-02_07-30-00', 'roll-over-easy_2030-01-02_07-30-00');");
	assert.equal(sql[1], "DELETE FROM transcript_segments WHERE episode_id = 'roll-over-easy_2030-01-02_07-30-00';");
	assert.equal(sql[2], "UPDATE episodes SET chapters = NULL WHERE id = 'roll-over-easy_2030-01-02_07-30-00';");
	assert.deepEqual(sql.slice(3, 6).map((s) => s.match(/\('/g).length), [50, 50, 20]);
	assert.match(sql[3], /^INSERT INTO transcript_segments \(episode_id, start_ms, end_ms, text\) VALUES \('roll-over-easy_2030-01-02_07-30-00', 0, 900, 'Line 0'\), /);
	assert.equal(sql.at(-1), "UPDATE episodes SET duration_ms = 7200000 WHERE id = 'roll-over-easy_2030-01-02_07-30-00';");
});

test('quotes are escaped, spelling fixes applied, and every statement ends its line', () => {
	const sql = seedSQL("it's-an-id", [{ start_ms: 5, end_ms: 9, text: "The soldier's; it's 7:30" }], 10);
	assert.match(sql, /VALUES \('it''s-an-id', 5, 9, 'The Suldrew''s; it''s 7:30'\);/);
	assert.ok(statements(sql).every((s) => s.endsWith(';')));
});

test('the steps, in order: chapters after the interview time, before the audio upload', () => {
	assert.deepEqual(STEPS, ['transcribe', 'seed-db', 'embeddings', 'summary', 'guest-start', 'chapters', 'upload-audio']);
});

test('chapters are written only onto the lines they were made from (a re-seed meanwhile wins)', () => {
	const db = new DatabaseSync(':memory:');
	db.exec(fs.readFileSync(new URL('../../schema.sql', import.meta.url), 'utf-8'));
	const id = "it's-an-id";
	db.prepare('INSERT INTO episodes (id, title) VALUES (?, ?)').run(id, 'Show');
	const add = db.prepare('INSERT INTO transcript_segments (episode_id, start_ms, end_ms, text) VALUES (?, ?, ?, ?)');
	for (const l of lines(3)) add.run(id, l.start_ms, l.end_ms, l.text);
	const chapters = [{ start_ms: 0, title: "Rikki's" }];
	const read = () => db.prepare('SELECT chapters FROM episodes').get().chapters;

	db.exec(chaptersWriteSQL(id, chapters, lines(3)));
	assert.equal(read(), JSON.stringify(chapters));

	db.exec("UPDATE episodes SET chapters = NULL");
	db.exec(chaptersWriteSQL(id, chapters, lines(4)), 'made from a longer transcript than D1 has now');
	assert.equal(read(), null);
});


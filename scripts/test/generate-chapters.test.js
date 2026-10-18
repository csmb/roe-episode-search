// node --test scripts/test/*.test.js
// generate-chapters.js: the episodes as read, the plan, one episode's chapters with a stubbed OpenAI, what to
// check, the chapters-only write with its guards, backup and restore.sql, run on schema.sql in node:sqlite.
// Nothing reaches the network or D1.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roe-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.ROE_PERSIST_TO ??= tmp; // a test run: no keys from .env; backups go to <tmp>/transcripts/.backups
const {
	retry, loadEpisodes, planEpisode, chapterNotes, makeChapters, checkChapterList, wantedFromReview, chapterChanges,
	chaptersUpdateSQL, restoreSQL, writeChapters, reviewMarkdown, reviewMdPath,
} = await import('../generate-chapters.js');
const { clock } = await import('../../roe-pipeline/src/chapters.js');
retry.waitsMs = [0, 0, 0];

const SCHEMA = fs.readFileSync(new URL('../../schema.sql', import.meta.url), 'utf-8');
const A = 'roll-over-easy_2026-10-15_07-30-00'; // reviewed, no chapters yet
const B = 'roll-over-easy_2026-10-08_07-30-00'; // has chapters
const C = 'roll-over-easy_2014-01-16_07-30-00'; // thin: 50 lines
const OLD_B = JSON.stringify([{ start_ms: 0, title: 'Old start' }]);

function sqliteDb() {
	const sqlite = new DatabaseSync(':memory:');
	sqlite.exec('PRAGMA foreign_keys = ON');
	sqlite.exec(SCHEMA);
	return {
		sqlite,
		query: (sql) => sqlite.prepare(sql).all().map((r) => ({ ...r })),
		importSQL(sql) {
			sqlite.exec('BEGIN');
			try {
				sqlite.exec(sql);
				sqlite.exec('COMMIT');
			} catch (err) {
				sqlite.exec('ROLLBACK');
				throw err;
			}
		},
	};
}

// A line every 10 seconds, naming Rikki's now and then
const talk = (minutes) => Array.from({ length: minutes * 6 }, (_, i) => ({ start_ms: i * 10_000, end_ms: i * 10_000 + 9_000, text: i % 50 === 0 ? `Line ${i} about Rikki's in the Castro.` : `Line ${i} about the fog.` }));

function seeded() {
	const db = sqliteDb();
	const ep = db.sqlite.prepare('INSERT INTO episodes (id, title, duration_ms, guests_reviewed, guest_start_ms, chapters) VALUES (?, ?, ?, ?, ?, ?)');
	ep.run(A, "Valkyries, Say Less and Rikki's!", 7_200_000, 1, 1_022_000, null);
	ep.run(B, 'Gratitude Tower Unveiled!', 7_200_000, 0, null, OLD_B);
	ep.run(C, 'Roll Over Easy · January 16, 2014', 7_200_000, 0, null, null);
	const line = db.sqlite.prepare('INSERT INTO transcript_segments (episode_id, start_ms, end_ms, text) VALUES (?, ?, ?, ?)');
	for (const [id, lines] of [[A, talk(120)], [B, talk(120)], [C, talk(120).slice(0, 50)]]) for (const l of lines) line.run(id, l.start_ms, l.end_ms, l.text);
	const guest = db.sqlite.prepare('INSERT INTO episode_guests (episode_id, guest_name, at_interview) VALUES (?, ?, ?)');
	guest.run(A, 'Danielle', 0);
	guest.run(A, 'Raina Mast', 1);
	return db;
}
const linesOf = (db, id) => db.query(`SELECT start_ms, end_ms, text FROM transcript_segments WHERE episode_id = '${id}' ORDER BY start_ms, id`);

const every = (n, stepMin, title = (i) => `Part ${i + 1} of the show`) => Array.from({ length: n }, (_, i) => ({ start: clock(i * stepMin * 60_000), title: title(i) }));
const chat = (chapters) => () => Response.json({ choices: [{ message: { content: JSON.stringify({ chapters }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 30_000, completion_tokens: 600 } });
function stub(...replies) {
	const calls = [];
	const fn = async (url, init) => {
		calls.push(JSON.parse(init.body));
		return replies[Math.min(calls.length - 1, replies.length - 1)]();
	};
	fn.calls = calls;
	return fn;
}
const quiet = () => {};

test('the episodes as read: guests in interview order, chapters as stored, and the lines\' count, characters and end', () => {
	const eps = loadEpisodes(seeded(), [A, B, C]);
	assert.deepEqual(eps.get(A).guests, ['Raina Mast', 'Danielle']);
	assert.equal(eps.get(A).chapters, null);
	assert.equal(eps.get(B).chapters, OLD_B);
	assert.deepEqual([eps.get(A).line_count, eps.get(A).last_end_ms], [720, 7_199_000]);
	assert.equal(eps.get(C).line_count, 50);
});

test('the plan: thin shows cost nothing; a 2-hour show is about half a cent', () => {
	const eps = loadEpisodes(seeded(), [A, C]);
	const c = planEpisode(eps.get(C));
	assert.equal(c.thin, true);
	assert.equal(c.usd, 0);
	const a = planEpisode(eps.get(A));
	assert.equal(a.thin, false);
	assert.ok(a.tokens > 5_000 && a.usd > 0.0005 && a.usd < 0.01, JSON.stringify(a));
});

test('one episode: made with its guests and interview time, and what it cost', async () => {
	const db = seeded();
	const ep = loadEpisodes(db, [A]).get(A);
	const fetchImpl = stub(chat(every(12, 10)));
	const record = await makeChapters(ep, linesOf(db, A), { apiKey: 'sk-test', fetchImpl, log: quiet });
	assert.equal(record.status, 'made');
	assert.equal(record.chapters.length, 12);
	assert.equal(record.old_chapters, null);
	assert.deepEqual(record.transcript, { lines: 720, chars: record.transcript.chars, last_end_ms: 7_199_000 });
	assert.ok(Math.abs(record.usd - (30_000 * 0.15 + 600 * 0.6) / 1e6) < 1e-12);
	const system = fetchImpl.calls[0].messages[0].content;
	assert.match(system, /Raina Mast, Danielle/);
	assert.match(system, /The interview starts at 17:02/);
});

test('one episode: a thin one asks nothing; a busy OpenAI is asked again; two bad answers and a bad key fail', async () => {
	const db = seeded();
	const eps = loadEpisodes(db, [A, C]);
	const none = stub(chat(every(12, 10)));
	assert.equal((await makeChapters(eps.get(C), linesOf(db, C), { apiKey: 'sk-test', fetchImpl: none, log: quiet })).status, 'thin');
	assert.equal(none.calls.length, 0);

	const busy = stub(() => new Response('busy', { status: 503 }), chat(every(12, 10)));
	assert.equal((await makeChapters(eps.get(A), linesOf(db, A), { apiKey: 'sk-test', fetchImpl: busy, log: quiet })).status, 'made');

	const few = await makeChapters(eps.get(A), linesOf(db, A), { apiKey: 'sk-test', fetchImpl: stub(chat(every(3, 10))), log: quiet });
	assert.equal(few.status, 'failed');
	assert.equal(few.error, 'No chapters: 3 usable chapters, not 10–20 (asked twice)');
	assert.ok(few.usd > 0, 'the two answers are paid for');
	assert.equal(few.stopRun, undefined);

	const denied = await makeChapters(eps.get(A), linesOf(db, A), { apiKey: 'sk-test', fetchImpl: stub(() => new Response('bad key', { status: 401 })), log: quiet });
	assert.equal(denied.status, 'failed');
	assert.equal(denied.stopRun, true);
});

test('what to check: a host in a title, a name the transcript never says', () => {
	const lines = [{ start_ms: 0, end_ms: 1, text: "Welcome to Rikki's, with Raina." }];
	const notes = chapterNotes([
		{ start_ms: 0, title: "Good morning from Rikki's" },
		{ start_ms: 300_000, title: 'Sequoia joins the show' },
		{ start_ms: 600_000, title: 'Raina on the Valkyries' },
	], lines, { guests: ['Raina Mast'] });
	assert.deepEqual(notes, ['"Sequoia joins the show" names a host', '"Raina on the Valkyries": "Valkyries" isn\'t in the transcript']);
});

test('a chapter list from the file is checked before it is written', () => {
	assert.equal(checkChapterList([{ start_ms: 0, title: 'A' }, { start_ms: 120_000, title: 'B' }]), null);
	assert.equal(checkChapterList([]), 'no chapters');
	assert.equal(checkChapterList('x'), 'no chapters');
	assert.equal(checkChapterList([{ start_ms: 5, title: 'A' }]), 'the first chapter isn\'t at 0:00');
	assert.equal(checkChapterList([{ start_ms: 0, title: 'A' }, { start_ms: -1, title: 'B' }]), 'chapter 2 has no time');
	assert.equal(checkChapterList([{ start_ms: 0, title: 'A' }, { start_ms: 60_000, title: ' ' }]), 'chapter 2 has no title');
	assert.equal(checkChapterList([{ start_ms: 0, title: 'A' }, { start_ms: 0, title: 'B' }]), 'chapter 2 isn\'t after chapter 1');
	assert.equal(checkChapterList(Array.from({ length: 21 }, (_, i) => ({ start_ms: i * 120_000, title: 'x' }))), '21 chapters, more than 20');
});

test('which chapters get written: only where D1 has the chapters and the transcript they were made against', () => {
	const db = seeded();
	const now = loadEpisodes(db, [A, B]);
	const print = (id) => ({ lines: now.get(id).line_count, chars: now.get(id).chars, last_end_ms: now.get(id).last_end_ms });
	const NEW = JSON.stringify([{ start_ms: 0, title: 'New' }]);
	const { changes, leftAlone, already } = chapterChanges([
		{ id: A, old_chapters: null, new_chapters: NEW, transcript: print(A) },
		{ id: B, old_chapters: null, new_chapters: NEW, transcript: print(B) },                         // B has chapters now
		{ id: 'roll-over-easy_2030-01-01_07-30-00', old_chapters: null, new_chapters: NEW, transcript: print(A) },
	], now);
	assert.deepEqual(changes.map((c) => c.id), [A]);
	assert.deepEqual(leftAlone.map((l) => l.why), ['its chapters changed after the new ones were made', 'not in the database']);
	assert.deepEqual(already, []);
	const moved = chapterChanges([{ id: A, old_chapters: null, new_chapters: NEW, transcript: { ...print(A), lines: 719 } }], now);
	assert.deepEqual(moved.leftAlone.map((l) => l.why), ['its transcript changed after the chapters were made from it']);
	db.sqlite.prepare('UPDATE episodes SET chapters = ? WHERE id = ?').run(NEW, A);
	assert.deepEqual(chapterChanges([{ id: A, old_chapters: null, new_chapters: NEW, transcript: print(A) }], loadEpisodes(db, [A])).already, [A]);
});

test('the SQL sets the chapters only, only on the old value and the same transcript; restore.sql puts the old ones back', () => {
	const db = seeded();
	const NEW_A = JSON.stringify([{ start_ms: 0, title: "Rikki's & <Friends>" }]);
	const NEW_B = JSON.stringify([{ start_ms: 0, title: 'New B' }]);
	const changes = [
		{ id: A, old_chapters: null, new_chapters: NEW_A, transcript: { lines: 720, last_end_ms: 7_199_000 } },
		{ id: B, old_chapters: OLD_B, new_chapters: NEW_B, transcript: { lines: 720, last_end_ms: 7_199_000 } },
	];
	const before = db.query('SELECT * FROM episodes ORDER BY id');
	db.sqlite.prepare('DELETE FROM transcript_segments WHERE episode_id = ? AND start_ms = 0').run(B); // B's transcript changes meanwhile
	db.importSQL(chaptersUpdateSQL(changes));
	const after = db.query('SELECT * FROM episodes ORDER BY id');
	assert.equal(after.find((r) => r.id === A).chapters, NEW_A);
	assert.equal(after.find((r) => r.id === B).chapters, OLD_B, 'a changed transcript is left alone');
	for (const r of after) {
		const b = before.find((x) => x.id === r.id);
		assert.deepEqual({ ...r, chapters: null }, { ...b, chapters: null }, 'nothing but chapters changes');
	}
	db.importSQL(restoreSQL(changes));
	assert.equal(db.query(`SELECT chapters FROM episodes WHERE id = '${A}'`)[0].chapters, null);
});

test('writing: backed up first, one import, read back; restore.sql in the backup undoes it', () => {
	const db = seeded();
	const now = loadEpisodes(db, [A, B]);
	const print = (id) => ({ lines: now.get(id).line_count, chars: now.get(id).chars, last_end_ms: now.get(id).last_end_ms });
	const NEW = JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ start_ms: i * 600_000, title: `Part ${i + 1}` })));
	const result = writeChapters(db, [
		{ id: A, old_chapters: null, new_chapters: NEW, transcript: print(A) },
		{ id: B, old_chapters: OLD_B, new_chapters: NEW, transcript: print(B) },
	], { database: 'local', source: 'a test' });
	assert.deepEqual(result.written, [A, B]);
	assert.deepEqual(result.problems, []);
	assert.ok(result.dir.startsWith(path.join(tmp, 'transcripts', '.backups')), result.dir);
	assert.deepEqual(fs.readdirSync(result.dir).sort(), ['README.txt', 'applied.sql', 'before.json', 'restore.sql']);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(result.dir, 'before.json'), 'utf-8')).episodes.map((e) => [e.id, e.chapters]), [[A, null], [B, OLD_B]]);
	db.importSQL(fs.readFileSync(path.join(result.dir, 'restore.sql'), 'utf-8'));
	assert.deepEqual(db.query(`SELECT id, chapters FROM episodes WHERE id IN ('${A}', '${B}') ORDER BY id`), [{ id: B, chapters: OLD_B }, { id: A, chapters: null }]);
});

test('--apply: the file\'s chapters, less failed and thin ones, broken lists and those the repair is working on', () => {
	const ok = Array.from({ length: 12 }, (_, i) => ({ start_ms: i * 600_000, title: `Part ${i + 1}` }));
	const t = { lines: 720, chars: 1, last_end_ms: 1 };
	const review = { episodes: [
		{ id: A, status: 'made', old_chapters: null, transcript: t, chapters: ok },
		{ id: B, status: 'made', old_chapters: OLD_B, transcript: t, chapters: [{ start_ms: 9, title: 'x' }] },
		{ id: C, status: 'thin', old_chapters: null, transcript: t },
		{ id: 'roll-over-easy_2026-10-01_07-30-00', status: 'failed', error: 'x', transcript: t },
		{ id: 'roll-over-easy_2020-07-16_07-30-00', status: 'made', old_chapters: null, transcript: t, chapters: ok },
	] };
	const progress = { episodes: { 'roll-over-easy_2020-07-16_07-30-00': { state: 'staged' } } };
	const { wanted, skipped } = wantedFromReview(review, progress);
	assert.deepEqual(wanted, [{ id: A, old_chapters: null, new_chapters: JSON.stringify(ok), transcript: t }]);
	assert.deepEqual(skipped, [{ id: B, why: 'its chapters in the file can\'t be written: the first chapter isn\'t at 0:00' }, { id: 'roll-over-easy_2020-07-16_07-30-00', why: 'the repair is working on it' }]);
});

test('the review page: each episode\'s chapters, what to check, and how to write them', () => {
	const md = reviewMarkdown({
		made_at: '2026-10-18T19:00:00.000Z', model: 'gpt-4o-mini', database: 'production', picked: '--only 2026-10-15',
		episodes: [
			{ id: A, date: '2026-10-15', title: 'Valkyries!', status: 'made', old_chapters: OLD_B, chapters: [{ start_ms: 0, title: 'Hello' }, { start_ms: 3_730_000, title: 'Late' }], notes: ['"Late" names a host'], usd: 0.005 },
			{ id: C, date: '2014-01-16', title: 'Thin', status: 'thin', usd: 0 },
			{ id: B, date: '2026-10-08', title: 'Tower', status: 'failed', error: 'No chapters: x', usd: 0.001 },
		],
	}, path.join(projectRoot(), 'transcripts', '.chapters', 'f.json'));
	assert.match(md, /^# Chapters: gpt-4o-mini, production/m);
	assert.match(md, /1 made, 1 too thin, 1 failed; OpenAI \$0\.0060/);
	assert.match(md, /## 2026-10-15 · Valkyries!/);
	assert.match(md, /It had chapters: these replace them\./);
	assert.match(md, /- 0:00 Hello\n- 1:02:10 Late/);
	assert.match(md, /Check: "Late" names a host/);
	assert.match(md, /## 2014-01-16 · Thin\n\nThe transcript is too thin for chapters\./);
	assert.match(md, /## 2026-10-08 · Tower\n\nFailed: No chapters: x/);
	assert.match(md, /node scripts\/generate-chapters\.js --apply "transcripts\/\.chapters\/f\.json" --yes/);
});

function projectRoot() {
	return path.resolve(new URL('../..', import.meta.url).pathname);
}

test('the .md beside a review file never replaces the file itself, whatever its name', () => {
	assert.equal(reviewMdPath('/x/2026-10-18-gpt-4o-mini.json'), '/x/2026-10-18-gpt-4o-mini.md');
	assert.equal(reviewMdPath('/x/Edited.JSON'), '/x/Edited.md');
	assert.equal(reviewMdPath('/x/edited.txt'), '/x/edited.txt.md');
});

test('the review page survives a hand-edited entry whose chapters aren\'t a list', () => {
	const md = reviewMarkdown({ made_at: '2026-10-18T19:00:00.000Z', model: 'gpt-4o-mini', database: 'production', picked: 'x',
		episodes: [{ id: A, date: '2026-10-15', title: 'V', status: 'made', chapters: 'oops', usd: 0 }] }, '/x/f.json');
	assert.match(md, /## 2026-10-15 · V\n\nIts chapters in the file aren't a list\./);
});

test('--apply tidies hand-edited titles the way GPT\'s are, and refuses a chapter past the show\'s end', () => {
	const t = { lines: 720, chars: 1, last_end_ms: 1 };
	const long = 'A very long hand-edited title that goes on well past the eighty characters a chapter title may have';
	const { wanted } = wantedFromReview({ episodes: [{ id: A, status: 'made', old_chapters: null, transcript: t,
		chapters: [{ start_ms: 0, title: '  Good\nmorning  ' }, { start_ms: 120_000, title: long }] }] });
	const titles = JSON.parse(wanted[0].new_chapters).map((c) => c.title);
	assert.equal(titles[0], 'Good morning');
	assert.ok(titles[1].length <= 80 && titles[1].endsWith('…'), titles[1]);

	const db = seeded();
	const now = loadEpisodes(db, [A]);
	const print = { lines: now.get(A).line_count, chars: now.get(A).chars, last_end_ms: now.get(A).last_end_ms };
	const late = JSON.stringify([{ start_ms: 0, title: 'Hello' }, { start_ms: 7_200_000, title: 'After the end' }]);
	assert.deepEqual(chapterChanges([{ id: A, old_chapters: null, new_chapters: late, transcript: print }], now).leftAlone.map((l) => l.why),
		['a chapter starts at or after the show\'s end (2:00:00)']);
});

test('no OpenAI credits left stops the run at once: no retries, and no more shows asked', async () => {
	const db = seeded();
	const ep = loadEpisodes(db, [A]).get(A);
	let calls = 0;
	const broke = async () => { calls++; return new Response(JSON.stringify({ error: { message: 'You have no credits remaining.', type: 'insufficient_quota', code: 'credit_balance_exhausted' } }), { status: 429 }); };
	const record = await makeChapters(ep, linesOf(db, A), { apiKey: 'sk-test', fetchImpl: broke, log: quiet });
	assert.equal(record.status, 'failed');
	assert.equal(record.stopRun, true);
	assert.equal(calls, 1, 'asked once, not again after 5, 20 and 60 seconds');
	assert.match(record.error, /no credits remaining/);
});


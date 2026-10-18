#!/usr/bin/env node

/**
 * Make episodes' chapters (the "Chapters" list on the site's episode cards) with
 * GPT-4o-mini from their transcript in D1, and write them to episodes.chapters:
 * the backfill for the episodes made before chapters existed (and after a repair,
 * which leaves them empty), or a redo of any one. The chapters come from
 * roe-pipeline/src/chapters.js, the Worker's own code, so old and new episodes'
 * chapters are made the same way.
 *
 *   --plan               the episodes, their size and cost; nothing asked or written
 *   --all                every episode without chapters (a thin transcript is left out)
 *   --only <date|id>,…   these episodes, even when they have chapters (made again)
 *   --max-cost <usd>     what OpenAI may cost in all (default $0: the plan, then stop)
 *
 * Nothing is written by a run: the chapters are saved after every episode in
 * transcripts/.chapters/<time>-gpt-4o-mini.json, and a .md to read. Then
 *   --apply <that .json> --yes   writes the chapters in the file (edit them there
 *                                first if you like), without asking GPT again
 * Writing: a backup in transcripts/.backups/<date>-chapters/ (before.json,
 * applied.sql, restore.sql, README.txt); one D1 import that sets `chapters` only,
 * each where it is still what it was when the new ones were made and the
 * transcript is still the one they were made from; then a check that they are in.
 *
 * An episode the repair is working on (transcripts/.repair/progress.json) is left
 * out: its transcript is about to change.
 *
 * Usage:
 *   node scripts/generate-chapters.js (--all | --only <date|id>,…) [--plan] [--max-cost <usd>] [--local]
 *   node scripts/generate-chapters.js --apply <file.json> [--yes] [--local]
 */

import fs from 'node:fs';
import path from 'node:path';

import { escapeSQL, loadEnv, parseFlags, projectRoot, transcriptsDir } from './lib.js';
import { newBackupDir } from './episode-backup.js';
import { dateOf, loadRepairState, pickForRun, repairBusy } from './repaired-episodes.js';
import { transcriptPrint, wranglerDb } from './rewrite-summaries.js';
import { CHARS_PER_TOKEN, OPENAI_USD_PER_TOKEN, withRetries } from './summary-engines.js';
import { BLOCK_MS, CHAPTERS_MODEL, CHAPTERS_REPLY_TOKENS, MAX_CHAPTERS, clock, composeChapters, cutTitle } from '../roe-pipeline/src/chapters.js';
import { isThinTranscript, THIN_MIN_COVERAGE, THIN_MIN_SEGMENTS } from '../roe-pipeline/src/summary.js';
import { HOST_NAMES } from '../roe-pipeline/src/hosts.js';

const USAGE = `Usage: node scripts/generate-chapters.js (--all | --only <date|id>,…) [--plan] [--max-cost <usd>] [--local]
       node scripts/generate-chapters.js --apply <file.json> [--yes] [--local]

  --all               every episode without chapters (a transcript too thin for them is left out)
  --only <date|id>,…  these episodes, even if they have chapters (made again)
  --plan              list the episodes, their size and what OpenAI would cost; nothing is asked or written
  --max-cost <usd>    what OpenAI may cost in all (default 0: the plan, then stop)
  --apply <file>      write the chapters a run saved (transcripts/.chapters/…json), as they are in the file
  --yes               with --apply: write them (without it, it says what it would write)
  --local             the local D1 copy (with ROE_PERSIST_TO, a scratch one)`;

export const retry = { waitsMs: [5_000, 20_000, 60_000] }; // a busy or failing OpenAI; tests set 0s
const FAILED_IN_A_ROW = 3; // this many episodes failing one after another: something is wrong, stop
const PROMPT_TOKENS = 700; // the instructions and the episode's facts
const LABEL_TOKENS = 5; // a block's "[1:02:10] "

function stamp(d = new Date()) {
	return `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()} ${d.toTimeString().slice(0, 8)}`;
}
const plural = (n, word, many = `${word}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? word : many}`;
const dollars = (usd) => `$${usd < 0.1 && usd > 0 ? usd.toFixed(4) : usd.toFixed(2)}`;
const rel = (file) => {
	const inside = path.relative(projectRoot, file);
	return inside && !inside.startsWith('..') && !path.isAbsolute(inside) ? inside : file;
};
const sqlText = (value) => (value == null ? 'NULL' : `'${escapeSQL(String(value))}'`);
const inList = (ids) => ids.map(sqlText).join(', ');
const linesSQL = (id) => `SELECT start_ms, end_ms, text FROM transcript_segments WHERE episode_id = ${sqlText(id)} ORDER BY start_ms, id`;

function writeFileAtomic(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(`${file}.tmp`, text);
	fs.renameSync(`${file}.tmp`, file);
}

// ── D1 ────────────────────────────────────────────────────────────────

/**
 * The episodes as this script uses them, by ID: the row (chapters as stored, a JSON
 * string or null), the guests (interview guests first, as the site lists them), and
 * the lines' count, characters and last end.
 */
export function loadEpisodes(db, ids) {
	if (ids.length === 0) return new Map();
	const list = inList(ids);
	const rows = db.query(`SELECT id, title, duration_ms, guest_start_ms, chapters FROM episodes WHERE id IN (${list})`);
	const guests = db.query(`SELECT episode_id, guest_name FROM episode_guests WHERE episode_id IN (${list}) ORDER BY at_interview DESC, rowid`);
	const stats = db.query(`SELECT episode_id, COUNT(*) AS line_count, SUM(LENGTH(text)) AS chars, MAX(end_ms) AS last_end_ms FROM transcript_segments WHERE episode_id IN (${list}) GROUP BY episode_id`);
	const statsOf = new Map(stats.map((s) => [s.episode_id, s]));
	return new Map(rows.map((r) => {
		const s = statsOf.get(r.id);
		return [r.id, {
			...r,
			chapters: r.chapters ?? null,
			guests: guests.filter((g) => g.episode_id === r.id).map((g) => g.guest_name),
			line_count: s?.line_count ?? 0,
			chars: s?.chars ?? 0,
			last_end_ms: s?.last_end_ms ?? 0,
		}];
	}));
}

const sameTranscript = (ep, print) => ep.line_count === print.lines && ep.last_end_ms === print.last_end_ms && (print.chars == null || ep.chars === print.chars);

// ── The plan ──────────────────────────────────────────────────────────

/** One episode's size and cost, from its line counts: thin (the Worker's rule), the prompt's tokens, what OpenAI would cost. */
export function planEpisode(ep) {
	const thin = ep.line_count < THIN_MIN_SEGMENTS || (ep.duration_ms > 0 && ep.last_end_ms < THIN_MIN_COVERAGE * ep.duration_ms);
	const tokens = PROMPT_TOKENS + Math.ceil(ep.chars / CHARS_PER_TOKEN) + Math.ceil(ep.last_end_ms / BLOCK_MS) * LABEL_TOKENS;
	return { thin, tokens, usd: thin ? 0 : tokens * OPENAI_USD_PER_TOKEN.in + CHAPTERS_REPLY_TOKENS * OPENAI_USD_PER_TOKEN.out };
}

function printPlan(episodes, { database, picked }) {
	const todo = episodes.filter((e) => !e.plan.thin);
	const thin = episodes.length - todo.length;
	const tokens = todo.reduce((n, e) => n + e.plan.tokens, 0);
	const usd = todo.reduce((n, e) => n + e.plan.usd, 0);
	console.log(`[${stamp()}] Chapters with ${CHAPTERS_MODEL} for ${picked}, in the ${database === 'local' ? 'local D1 copy' : 'production database'}`);
	if (episodes.length <= 20) {
		for (const e of episodes) {
			console.log(`  ${dateOf(e.id)}  ${plural(e.line_count, 'line')}  ${e.plan.thin ? 'too thin: none' : `~${e.plan.tokens.toLocaleString('en-US')} tokens, ${dollars(e.plan.usd)}`}${e.chapters ? '  (has chapters: made again)' : ''}`);
		}
	}
	console.log(`  ${plural(todo.length, 'episode')} to make (~${(tokens / 1e6).toFixed(1)}M tokens, about ${dollars(usd)})${thin ? `; ${plural(thin, 'episode')} too thin for chapters` : ''}`);
}

// ── One episode ───────────────────────────────────────────────────────

const WORD = /[\p{L}\p{N}'’-]+/gu;

/** Things to check in an episode's chapters: a host named in a title, a capitalized word the transcript never says. */
export function chapterNotes(chapters, lines, ep) {
	const said = new Set(lines.flatMap((l) => l.text.toLowerCase().match(WORD) ?? []));
	for (const g of ep.guests ?? []) for (const w of g.toLowerCase().match(WORD) ?? []) said.add(w);
	const hosts = new RegExp(`\\b(?:${HOST_NAMES.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');
	const notes = [];
	for (const c of chapters) {
		if (hosts.test(c.title)) {
			notes.push(`"${c.title}" names a host`);
			continue;
		}
		const words = c.title.match(WORD) ?? [];
		const missing = words.slice(1).find((w) => /^\p{Lu}/u.test(w) && w.length >= 3 && !said.has(w.toLowerCase()));
		if (missing) notes.push(`"${c.title}": "${missing}" isn't in the transcript`);
	}
	return notes;
}

/**
 * One episode's chapters, as a record for the review file: made, too thin, or failed
 * (with what the answers cost). A bad key or model stops the run (stopRun).
 */
export async function makeChapters(ep, lines, { apiKey, fetchImpl = fetch, log = console.warn } = {}) {
	const record = { id: ep.id, date: dateOf(ep.id), title: ep.title, old_chapters: ep.chapters ?? null, transcript: transcriptPrint(lines) };
	if (isThinTranscript(lines, ep.duration_ms)) return { ...record, status: 'thin', usd: 0 };
	const used = { promptTokens: 0, replyTokens: 0 };
	const usd = () => used.promptTokens * OPENAI_USD_PER_TOKEN.in + used.replyTokens * OPENAI_USD_PER_TOKEN.out;
	const count = (u) => {
		used.promptTokens += u?.promptTokens ?? 0;
		used.replyTokens += u?.replyTokens ?? 0;
	};
	try {
		const made = await withRetries(async () => {
			try {
				const out = await composeChapters({ episodeId: ep.id, segments: lines, durationMs: ep.duration_ms, guests: ep.guests ?? [], guestStartMs: ep.guest_start_ms ?? null }, apiKey, { fetchImpl });
				count(out);
				return out;
			} catch (err) {
				count(err.usage);
				// No credits left: asking again, or for the next show, can't help
				if (err.status === 429 && /insufficient_quota|credit_balance_exhausted/.test(err.message)) {
					throw Object.assign(new Error('OpenAI: no credits remaining (insufficient_quota); add credits, then run again'), { permanent: true, noCredits: true });
				}
				throw err;
			}
		}, retry.waitsMs, log);
		return { ...record, status: 'made', chapters: made.chapters, notes: chapterNotes(made.chapters, lines, ep), usd: usd() };
	} catch (err) {
		// The whole message on one line: OpenAI's error body is pretty-printed JSON, so its first line is only "{"
		return { ...record, status: 'failed', error: err.message.replace(/\s+/g, ' ').slice(0, 300), usd: usd(), ...([401, 403, 404].includes(err.status) || err.noCredits ? { stopRun: true } : {}) };
	}
}

// ── The review file ───────────────────────────────────────────────────

/** The .md beside a run's .json: each episode's chapters, what to check, and the command that writes them. */
export function reviewMarkdown(review, jsonFile) {
	const n = (status) => review.episodes.filter((e) => e.status === status).length;
	const spent = review.episodes.reduce((s, e) => s + (e.usd ?? 0), 0);
	const out = [
		`# Chapters: ${review.model}, ${review.database}`,
		'',
		`${review.picked}, made ${new Date(review.made_at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}. ${n('made')} made, ${n('thin')} too thin, ${n('failed')} failed; OpenAI ${dollars(spent)}.`,
		'',
		`To write them as they are in the .json (edit it first to leave some out or change a title): \`node scripts/generate-chapters.js --apply "${rel(jsonFile)}"${review.database === 'local' ? ' --local' : ''} --yes\``,
	];
	for (const e of review.episodes) {
		out.push('', `## ${e.date} · ${e.title}`, '');
		if (e.status === 'thin') out.push('The transcript is too thin for chapters.');
		else if (e.status === 'failed') out.push(`Failed: ${e.error}`);
		else if (!Array.isArray(e.chapters)) out.push('Its chapters in the file aren\'t a list.');
		else {
			if (e.old_chapters) out.push('It had chapters: these replace them.', '');
			out.push(...e.chapters.map((c) => `- ${clock(c.start_ms)} ${c.title}`));
			if (e.notes?.length) out.push('', ...e.notes.map((note) => `Check: ${note}`));
		}
	}
	return out.join('\n') + '\n';
}

/** The .md beside a review file: never the file itself, whatever it's called (--apply takes any path). */
export function reviewMdPath(jsonFile) {
	return /\.json$/i.test(jsonFile) ? jsonFile.replace(/\.json$/i, '.md') : `${jsonFile}.md`;
}

function saveReview(review, jsonFile) {
	writeFileAtomic(jsonFile, JSON.stringify(review, null, 1) + '\n');
	writeFileAtomic(reviewMdPath(jsonFile), reviewMarkdown(review, jsonFile));
}

// ── Writing ───────────────────────────────────────────────────────────

/** Why a chapter list (from a file, perhaps edited) can't be written, or null when it can. */
export function checkChapterList(list) {
	if (!Array.isArray(list) || list.length === 0) return 'no chapters';
	if (list.length > MAX_CHAPTERS) return `${list.length} chapters, more than ${MAX_CHAPTERS}`;
	for (const [i, c] of list.entries()) {
		if (!Number.isInteger(c?.start_ms) || c.start_ms < 0) return `chapter ${i + 1} has no time`;
		if (typeof c.title !== 'string' || !c.title.trim()) return `chapter ${i + 1} has no title`;
		if (i === 0 && c.start_ms !== 0) return 'the first chapter isn\'t at 0:00';
		if (i > 0 && c.start_ms <= list[i - 1].start_ms) return `chapter ${i + 1} isn't after chapter ${i}`;
	}
	return null;
}

/** The chapters in a review file to write: made ones whose list checks out, less those the repair is working on. */
export function wantedFromReview(review, progress = null) {
	const busy = repairBusy(progress);
	const wanted = [];
	const skipped = [];
	for (const e of review.episodes ?? []) {
		if (e.status !== 'made') continue;
		const problem = checkChapterList(e.chapters);
		if (problem) skipped.push({ id: e.id, why: `its chapters in the file can't be written: ${problem}` });
		else if (busy.has(e.id)) skipped.push({ id: e.id, why: 'the repair is working on it' });
		else wanted.push({ id: e.id, old_chapters: e.old_chapters ?? null, new_chapters: JSON.stringify(e.chapters.map((c) => ({ start_ms: c.start_ms, title: cutTitle(c.title) }))), transcript: e.transcript });
	}
	return { wanted, skipped };
}

/** Which of `wanted` to write, given D1 now: only where the chapters and the transcript are still the ones read. */
export function chapterChanges(wanted, now) {
	const changes = [];
	const leftAlone = [];
	const already = [];
	for (const w of wanted) {
		const ep = now.get(w.id);
		if (!ep) leftAlone.push({ id: w.id, why: 'not in the database' });
		else if (ep.chapters === w.new_chapters) already.push(w.id);
		else if ((ep.chapters ?? null) !== (w.old_chapters ?? null)) leftAlone.push({ id: w.id, why: 'its chapters changed after the new ones were made' });
		else if (!sameTranscript(ep, w.transcript)) leftAlone.push({ id: w.id, why: 'its transcript changed after the chapters were made from it' });
		else if (ep.duration_ms > 0 && JSON.parse(w.new_chapters).some((c) => c.start_ms >= ep.duration_ms)) leftAlone.push({ id: w.id, why: `a chapter starts at or after the show's end (${clock(ep.duration_ms)})` });
		else changes.push({ id: w.id, old_chapters: ep.chapters ?? null, new_chapters: w.new_chapters, transcript: w.transcript });
	}
	return { changes, leftAlone, already };
}

/** The one import: `chapters` only, each where it is still the old value and the transcript has the same lines and end. */
export function chaptersUpdateSQL(changes) {
	return changes.map((c) => {
		const id = sqlText(c.id);
		return `UPDATE episodes SET chapters = ${sqlText(c.new_chapters)} WHERE id = ${id} AND chapters IS ${sqlText(c.old_chapters)}`
			+ ` AND (SELECT COUNT(*) FROM transcript_segments WHERE episode_id = ${id}) = ${c.transcript.lines}`
			+ ` AND (SELECT MAX(end_ms) FROM transcript_segments WHERE episode_id = ${id}) = ${c.transcript.last_end_ms};`;
	}).join('\n') + '\n';
}

/** Puts the old chapters back, each where the chapters are still the ones written. */
export function restoreSQL(changes) {
	return [
		'-- Puts back the chapters generate-chapters.js replaced (it changed nothing but the chapters column),',
		'-- each only where the chapters are still the ones it wrote.',
		...changes.map((c) => `UPDATE episodes SET chapters = ${sqlText(c.old_chapters)} WHERE id = ${sqlText(c.id)} AND chapters IS ${sqlText(c.new_chapters)};`),
	].join('\n') + '\n';
}

function backupChapters(changes, sql, { database, source }) {
	const dir = newBackupDir('chapters');
	const persistTo = process.env.ROE_PERSIST_TO ? ` --persist-to "${path.resolve(process.env.ROE_PERSIST_TO)}"` : '';
	const target = database === 'local' ? `--local${persistTo}` : '--remote';
	fs.writeFileSync(path.join(dir, 'before.json'), JSON.stringify({
		taken_at: new Date().toISOString(), database, source,
		episodes: changes.map((c) => ({ id: c.id, chapters: c.old_chapters, new_chapters: c.new_chapters })),
	}, null, 1) + '\n');
	fs.writeFileSync(path.join(dir, 'applied.sql'), sql);
	fs.writeFileSync(path.join(dir, 'restore.sql'), restoreSQL(changes));
	fs.writeFileSync(path.join(dir, 'README.txt'), [
		`Chapters generate-chapters.js wrote, ${new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}, in the ${database === 'local' ? 'local D1 copy (--local)' : 'production D1 database'}.`,
		...(source ? [`They came from ${source}.`] : []),
		'',
		`  before.json   each episode's chapters before (chapters) and the ones written (new_chapters): ${changes.length}`,
		'  applied.sql   the import that wrote them',
		'  restore.sql   puts the old chapters back (the chapters column only; nothing else was changed),',
		'                each where the chapters are still the ones written',
		'',
		'To put them back:',
		'  cd roe-search',
		`  npx wrangler d1 execute roe-episodes ${target} --file "${path.join(dir, 'restore.sql')}"`,
		...(database === 'local' ? [] : ['(If wrangler answers 7403, load the project\'s keys first: set -a && source ../.env && set +a)']),
		'',
	].join('\n'));
	return dir;
}

/**
 * Write chapters: read the episodes again, back up, one import, then read back what D1
 * has, even when the import reported an error (it may have applied all the same).
 */
export function writeChapters(db, wanted, { database = 'production', source = '' } = {}) {
	const before = loadEpisodes(db, wanted.map((w) => w.id));
	const { changes, leftAlone, already } = chapterChanges(wanted, before);
	if (changes.length === 0) return { dir: null, written: [], leftAlone, already, problems: [] };
	const sql = chaptersUpdateSQL(changes);
	const dir = backupChapters(changes, sql, { database, source });
	let importError = null;
	try {
		db.importSQL(sql);
	} catch (err) {
		importError = err;
	}
	const after = loadEpisodes(db, changes.map((c) => c.id));
	const written = [];
	const problems = [];
	for (const c of changes) {
		const a = after.get(c.id);
		const b = before.get(c.id);
		if (!a) problems.push(`${c.id}: no longer in the database`);
		else if (a.chapters !== c.new_chapters) problems.push(`${c.id}: its chapters aren't the new ones (did its transcript or chapters change as they were written?)`);
		else written.push(c.id);
		if (a && (a.title !== b.title || a.guest_start_ms !== b.guest_start_ms)) problems.push(`${c.id}: something besides its chapters changed`);
	}
	if (importError) problems.unshift(`the import reported an error (${importError.message.split('\n')[0]}); what D1 holds now is checked below`);
	return { dir, written, leftAlone, already, problems };
}

function reportWrite(result) {
	if (result.dir) {
		console.log(`[${stamp()}] Backed up to ${rel(result.dir)} (restore.sql puts the old chapters back)`);
		console.log(`[${stamp()}] Wrote chapters for ${plural(result.written.length, 'episode')}${result.problems.length ? '' : '; checked: they are in'}`);
	} else {
		console.log(`[${stamp()}] Nothing to write`);
	}
	if (result.already.length > 0) console.log(`  ${plural(result.already.length, 'episode')} already had these chapters`);
	for (const l of result.leftAlone) console.log(`  left alone: ${l.id}: ${l.why}`);
	for (const p of result.problems) console.log(`  PROBLEM: ${p}`);
}

function applyFile(file, db, { yes, database, progress }) {
	const review = JSON.parse(fs.readFileSync(file, 'utf-8'));
	if ((review.database ?? 'production') !== database) {
		quit(`${rel(file)} was made from the ${review.database === 'local' ? 'local D1 copy' : 'production database'}: ${database === 'local' ? 'leave out' : 'add'} --local`);
	}
	const { wanted, skipped } = wantedFromReview(review, progress);
	for (const s of skipped) console.log(`  left out: ${s.id}: ${s.why}`);
	const where = database === 'local' ? 'the local D1 copy' : 'production D1';
	if (!yes) {
		const { changes, leftAlone, already } = chapterChanges(wanted, loadEpisodes(db, wanted.map((w) => w.id)));
		if (already.length > 0) console.log(`  ${plural(already.length, 'episode')} already had these chapters`);
		for (const l of leftAlone) console.log(`  left alone: ${l.id}: ${l.why}`);
		console.log(`[${stamp()}] ${rel(file)}: chapters for ${plural(changes.length, 'episode')} to write to ${where}. Nothing was written: add --yes to write them (the old ones are backed up first).`);
		return 0;
	}
	console.log(`[${stamp()}] Writing the chapters in ${rel(file)} to ${where}`);
	const result = writeChapters(db, wanted, { database, source: rel(file) });
	reportWrite(result);
	review.writes = [...(review.writes ?? []), { at: new Date().toISOString(), backup: result.dir, ids: result.written }];
	saveReview(review, file);
	return result.problems.length > 0 ? 1 : 0;
}

// ── The run ───────────────────────────────────────────────────────────

function quit(problem) {
	console.error(problem);
	process.exit(1);
}

async function main() {
	const { flags, rest } = parseFlags(process.argv.slice(2), {
		'--all': 'flag', '--only': 'value', '--plan': 'flag', '--max-cost': 'value', '--apply': 'value', '--yes': 'flag', '--local': 'flag',
	}, USAGE);
	const stop = (problem) => quit(`${problem}\n\n${USAGE}`);
	if (rest.length > 0) stop(`Not an option: ${rest.join(' ')}`);
	const isLocal = !!flags.local;
	const database = isLocal ? 'local' : 'production';
	if (process.env.ROE_PERSIST_TO && !isLocal) stop('ROE_PERSIST_TO is set (a test run): add --local');
	loadEnv();
	const db = wranglerDb({ isLocal });

	if (flags.apply) {
		const extra = ['all', 'only', 'plan', 'max-cost'].filter((f) => flags[f] !== undefined);
		if (extra.length > 0) stop(`--apply goes with --yes and --local only (not --${extra.join(', --')})`);
		process.exitCode = applyFile(path.resolve(flags.apply), db, { yes: !!flags.yes, database, progress: loadRepairState({ isLocal }) });
		return;
	}
	if (!flags.all === !flags.only) stop('Say which episodes: --all or --only <date|id>,…');
	if (flags.yes) stop('--yes goes with --apply: a run saves the chapters for you to read first');
	const maxCost = flags['max-cost'] === undefined ? 0 : Number(flags['max-cost']);
	if (!(maxCost >= 0)) stop('--max-cost needs an amount in dollars');

	// Which episodes: --all is those without chapters
	const rows = db.query('SELECT id, chapters FROM episodes ORDER BY id');
	let picked;
	try {
		({ episodes: picked } = pickForRun(flags.all ? rows.filter((r) => r.chapters == null) : rows, { all: flags.all, only: flags.only }, { isLocal }));
	} catch (err) {
		quit(err.message);
	}
	if (picked.length === 0) quit(flags.all ? 'Every episode has chapters (or the repair is working on the rest).' : 'No episodes to do.');
	const loaded = loadEpisodes(db, picked.map((p) => p.id));
	let episodes = picked.map((p) => loaded.get(p.id)).filter(Boolean);
	for (const ep of episodes) ep.plan = planEpisode(ep);
	const label = flags.all ? 'every episode without chapters' : `--only ${flags.only}`;
	printPlan(episodes, { database, picked: label });
	if (flags.plan) {
		console.log('\nNothing was asked or written (--plan).');
		return;
	}
	if (flags.all) episodes = episodes.filter((e) => !e.plan.thin);
	if (episodes.length === 0) quit('\nNothing to make: every one of them is too thin for chapters.');
	const estimate = episodes.reduce((n, e) => n + e.plan.usd, 0);
	if (estimate > maxCost) quit(`\nOpenAI would cost about ${dollars(estimate)}, more than --max-cost ${dollars(maxCost)}: run again with --max-cost ${Math.max(0.01, Math.ceil(estimate * 1.25 * 100) / 100).toFixed(2)} to go ahead. Nothing was asked or written.`);
	const apiKey = process.env.OPENAI_API_KEY;
	if (!apiKey) quit('\nOPENAI_API_KEY is not set (add it to .env)');

	const made = new Date();
	const fileStamp = [made.getFullYear(), made.getMonth() + 1, made.getDate()].map((n) => String(n).padStart(2, '0')).join('-') + `-${made.toTimeString().slice(0, 8).replace(/:/g, '')}`;
	const reviewFile = path.join(transcriptsDir, '.chapters', `${fileStamp}-${CHAPTERS_MODEL}.json`);
	const review = { made_at: made.toISOString(), model: CHAPTERS_MODEL, database, picked: label, episodes: [] };
	console.log(`\n[${stamp()}] Asking ${CHAPTERS_MODEL} for ${plural(episodes.length, 'episode')}; saved as it goes to ${rel(reviewFile)} (and .md)\n`);
	let spent = 0;
	let failedInARow = 0;
	let stopped = null;
	for (const [i, ep] of episodes.entries()) {
		if (!ep.plan.thin && spent + ep.plan.usd > maxCost) {
			stopped = `the next one would take OpenAI past --max-cost ${dollars(maxCost)} (${dollars(spent)} spent)`;
			break;
		}
		const lines = db.query(linesSQL(ep.id));
		const { stopRun, ...record } = await makeChapters(ep, lines, { apiKey });
		spent += record.usd ?? 0;
		review.episodes.push(record);
		saveReview(review, reviewFile);
		const how = record.status === 'made' ? `${record.chapters.length} chapters${record.notes.length ? ` (${plural(record.notes.length, 'thing')} to check)` : ''}` : record.status === 'thin' ? 'too thin for chapters' : `FAILED: ${record.error}`;
		console.log(`[${stamp()}] ${i + 1}/${episodes.length} ${ep.id.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? ep.id}: ${how}`);
		if (stopRun) {
			stopped = record.error;
			break;
		}
		failedInARow = record.status === 'failed' ? failedInARow + 1 : 0;
		if (failedInARow >= FAILED_IN_A_ROW) {
			stopped = `${FAILED_IN_A_ROW} episodes in a row failed (the last: ${record.error})`;
			break;
		}
	}
	const n = (status) => review.episodes.filter((e) => e.status === status).length;
	console.log(`\n[${stamp()}] ${stopped ? `Stopped: ${stopped}` : 'Done'}. ${n('made')} made, ${n('thin')} too thin, ${n('failed')} failed${stopped ? `, ${episodes.length - review.episodes.length} not asked` : ''}; OpenAI ${dollars(spent)}`);
	console.log(`  Read them: ${rel(reviewMdPath(reviewFile))}`);
	console.log(`\nNothing was written. To write them: node scripts/generate-chapters.js --apply "${rel(reviewFile)}"${isLocal ? ' --local' : ''} --yes`);
	process.exitCode = stopped ? 1 : 0;
}

if (import.meta.main) {
	main().catch((err) => {
		console.error(`\n[${stamp()}] Error: ${err.message}`);
		process.exit(1);
	});
}

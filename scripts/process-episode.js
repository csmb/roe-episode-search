#!/usr/bin/env node

/**
 * Process a single episode through the full pipeline:
 *   1. Transcribe: locally with whisper.cpp, or with Whisper on Workers AI
 *      (--engine workers-ai, the Cloudflare pipeline's own code, about 6 cents a show)
 *   2. Seed D1 database (only a transcript that covers the recording)
 *   3. Generate embeddings → Vectorize, from the lines in D1 (the episode's
 *      other vectors, found by listing the index, are deleted)
 *   4. Generate AI summary
 *   5. Detect guest-interview start (guest_start_ms)
 *   6. Chapters (GPT-4o-mini, from the lines in D1; only when there are none)
 *   7. Upload audio → R2
 *
 * Usage:
 *   node scripts/process-episode.js /path/to/roll-over-easy_2026-02-16_07-30-00.mp3
 *   node scripts/process-episode.js --episode-id ID --skip transcribe,seed-db,upload-audio …
 *     (only transcribe, seed-db and upload-audio read the audio: without them
 *     the file can be left out, e.g. to redo an episode's embeddings)
 *
 * Options:
 *   --episode-id ID          Override auto-parsed episode ID
 *   --force step1,step2      Redo these steps even if already done
 *   --skip step1,step2       Skip specific steps (transcribe, seed-db, embeddings, summary, guest-start, chapters, upload-audio)
 *   --include-reviewed       Also redo a reviewed episode's title, summary, guests and interview time
 *   --local                  Use the local D1 copy and R2 instead of production (no embeddings)
 *   --engine whisper.cpp|workers-ai  How to transcribe (default whisper.cpp)
 *   --no-gpu                 Run whisper.cpp on the CPU (slower; for when the GPU start-up hangs)
 *   --accept-short           Seed a transcript that stops early (e.g. a recording that was lost)
 *
 * whisper.cpp can hang for good while it starts the GPU on this Mac, so it
 * first gets a one-second test run (a hang stops the run with a message), and
 * the real run is stopped if it takes much longer than the recording should.
 *
 * An episode whose guests were reviewed by hand (guests_reviewed = 1) keeps its
 * title, summary, guests and interview time, even with --force, unless
 * --include-reviewed is given (new guests then go back to the review queue).
 * The interview time is only filled in when empty, unless guest-start is
 * forced. Forcing transcribe also forces seed-db, so D1 gets the new
 * transcript. A mistyped option or step name stops the run.
 *
 * Transcripts are written by transcript-file.js for both engines (spelling
 * fixes and loop removal before saving, a meta block, the re-transcribe list).
 * The seed step refuses a transcript that ends past its recording or before 90%
 * of it, re-seeds when D1 holds a different version of the transcript, and
 * gives the episode the recording's real length. It replaces the lines in one
 * D1 import, so a crash leaves the old transcript or the new one, never part of
 * one. The embeddings step deletes the vectors a replaced transcript had and
 * the new one doesn't.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
	loadEnv, escapeSQL, wranglerExec, queryJSON, runSQL, runSQLFile,
	stepTimer, logWarn, transcriptsDir, applyWordCorrections, convertAudio, probeDurationMs,
	R2_BUCKET, R2_PUBLIC_URL,
} from './lib.js';
import { SF_VOCAB_PROMPT } from '../roe-pipeline/src/whisper-prompt.js';
import { parseEpisodeId as parseEpisodeKey } from '../roe-pipeline/src/parse-episode-id.js';
import { cleanSegments } from '../roe-pipeline/src/clean-segments.js';
import { checkCoverage } from '../roe-pipeline/src/coverage.js';
import { chunkSegments, replaceEmbeddings } from '../roe-pipeline/src/embeddings.js';
import { summarizeEpisode, saveSummary } from './generate-summaries.js';
import { chunkEpisode, vectorIdSnapshot } from './vector-ids.js';
import { detectGuestStart, MIN_START_MS } from './guest-start.js';
import { composeChapters } from '../roe-pipeline/src/chapters.js';
import { transcribeAndSave } from './transcribe.js';
import { remoteAI, remoteVectorize } from './remote-cloudflare.js';
import {
	buildTranscript, writeTranscript, readTranscript, transcriptPath, PROMPT_SHA1,
	rememberStaleVectors, staleVectors, forgetStaleVectors,
} from './transcript-file.js';

loadEnv();

// ── Constants ──────────────────────────────────────────────────────────

const DB_BATCH_SIZE = 50;
const RESEED_IF_OFF_MS = 60_000; // D1 and the disk file differ by more than this at the end…
const RESEED_IF_OFF_SHARE = 0.2; // …or by this share of their lines: re-seed

// Which D1 (and R2) every step uses: production, or the local copy with --local.
const db = { isLocal: false };

const WHISPER_MODEL_CANDIDATES = [
	path.join(os.homedir(), '.cache', 'whisper-cpp', 'ggml-large-v3.bin'),
	path.join(os.homedir(), 'code', 'transcribe_audio', 'whisper-env', 'ggml-large-v3.bin'),
];
const WHISPER_MODEL_PATH = WHISPER_MODEL_CANDIDATES.find((p) => fs.existsSync(p)) || WHISPER_MODEL_CANDIDATES[0];

// The models the repair driver can choose (process-episode itself uses large-v3).
// large-v3-turbo ran 2-3 times faster on this Mac with the same agreement with
// OpenAI's transcripts (2026-09-27, four 25-29 minute stretches).
export const WHISPER_MODELS = {
	'large-v3': WHISPER_MODEL_PATH,
	'large-v3-turbo': path.join(os.homedir(), '.cache', 'whisper-cpp', 'ggml-large-v3-turbo.bin'),
};

const VAD_MODEL_PATH = path.join(os.homedir(), '.cache', 'whisper-cpp', 'ggml-silero-v6.2.0.bin');

// The spelling-hint prompt is the Worker's (roe-pipeline/src/whisper-prompt.js):
// the local one had grown past the ~224 tokens Whisper reads and lost the hosts' names.

// whisper-cli can hang for good while it starts the GPU (Metal) on this Mac: 0% CPU,
// no message (2026-09-26: a test run hung for an hour, and a new `whisper-cli
// --version` then stopped at "ggml_metal_device_init"). Every whisper-cli run
// starts the Metal device before it reads its options, even with -ng, so --no-gpu
// also sets GGML_METAL_DEVICES=0, which leaves Metal out altogether.
const WHISPER_TEST_LIMIT_MS = 60_000; // the one-second test run takes about 5 s (15 s on the CPU)
// The real run's limit. The GPU does a show in about a quarter of its length on
// this Mac, so 4x only stops a stuck run. On the CPU three 90-second stretches of
// talk took 2.3-2.6x their length, and a fanless Mac slows down over hours, so 4x
// would be too tight there: 8x. Plus a few minutes to load the model.
const WHISPER_TIME_FACTOR = { gpu: 4, cpu: 8 };
const WHISPER_LOAD_ALLOWANCE_MS = 5 * 60_000;

function whisperOptions(noGpu) {
	return {
		gpuArgs: noGpu ? ['-ng'] : [],
		env: noGpu ? { ...process.env, GGML_METAL_DEVICES: '0' } : process.env,
	};
}

/**
 * Run whisper-cli on one second of silence with the model (the GPU start-up, the
 * model and one pass of it), under a hard time limit, before any real work.
 * Returns what went wrong, or null.
 */
export function whisperStartProblem(noGpu = false, modelPath = WHISPER_MODEL_PATH) {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roe-whisper-test-'));
	const { gpuArgs, env } = whisperOptions(noGpu);
	try {
		const wavPath = path.join(tmpDir, 'silence.wav');
		execFileSync('ffmpeg', ['-nostdin', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '1', wavPath], { stdio: 'pipe' });
		execFileSync('whisper-cli', [...gpuArgs, '-m', modelPath, '--language', 'en', '-nt', wavPath], {
			encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], env, timeout: WHISPER_TEST_LIMIT_MS, killSignal: 'SIGKILL',
		});
		return null;
	} catch (err) {
		const last = `${err.stderr ?? ''}`.trim().split('\n').at(-1)?.trim();
		if (err.code === 'ETIMEDOUT') {
			return `whisper-cli did not finish a one-second test run in ${WHISPER_TEST_LIMIT_MS / 1000} s and was stopped${last ? ` (its last message: "${last}")` : ''}`;
		}
		return `whisper-cli failed a one-second test run: ${last || err.message}`;
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

// ── Step 1: Prerequisite checks ────────────────────────────────────────

// Only checks tools the steps that will actually run depend on. Whisper (CLI +
// models) is transcribe-only; ffmpeg is used by both transcribe and upload-audio.
// This keeps embed/summary-only runs (e.g. process-all phase 2, merge-episode)
// from failing on a machine without whisper installed. The keys those steps
// need are checked here too, so a missing one stops the run before anything is
// written, not halfway through it.
function checkPrerequisites(skip = new Set(), engine = 'whisper.cpp') {
	const timer = stepTimer('PREREQUISITES');
	const missing = [];

	const needsWhisper = !skip.has('transcribe') && engine === 'whisper.cpp';
	const needsFfmpeg = !skip.has('transcribe') || !skip.has('upload-audio');

	if (needsWhisper) {
		try {
			execFileSync('which', ['whisper-cli'], { stdio: 'pipe' });
		} catch {
			missing.push('whisper-cli — install with: brew install whisper-cpp');
		}

		if (!fs.existsSync(WHISPER_MODEL_PATH)) {
			missing.push(
				`Whisper model not found at ${WHISPER_MODEL_PATH}\n` +
				'  Download with: curl -L --create-dirs -o ' + WHISPER_MODEL_PATH + ' https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3.bin'
			);
		}

		if (!fs.existsSync(VAD_MODEL_PATH)) {
			missing.push(
				`Silero VAD model not found at ${VAD_MODEL_PATH}\n` +
				'  Download with: curl -L https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v6.2.0.bin -o ' + VAD_MODEL_PATH
			);
		}
	}

	if (needsFfmpeg) {
		try {
			execFileSync('which', ['ffmpeg'], { stdio: 'pipe' });
		} catch {
			missing.push('ffmpeg — install with: brew install ffmpeg');
		}
	}

	if ((!skip.has('summary') || !skip.has('chapters')) && !process.env.OPENAI_API_KEY) {
		missing.push('OPENAI_API_KEY (for the summary and chapters) — add it to .env');
	}
	if (!skip.has('transcribe') && engine === 'workers-ai' && !(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN)) {
		missing.push('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (for the workers-ai engine) — add them to .env');
	}
	// (A test run refuses the embeddings step anyway, so it doesn't need the keys.)
	if (!skip.has('embeddings') && !db.isLocal && !process.env.ROE_PERSIST_TO && !(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN)) {
		missing.push('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (for the embeddings) — add them to .env');
	}

	if (missing.length > 0) {
		console.error('\nMissing prerequisites:\n');
		missing.forEach((m) => console.error(`  - ${m}`));
		console.error('');
		process.exit(1);
	}

	timer.done();
}

// ── Step 2: Episode ID parsing ─────────────────────────────────────────

/**
 * The episode ID in a file name, by the Worker's rules
 * (roe-pipeline/src/parse-episode-id.js), so a file gets the same ID whichever
 * pipeline runs it. Any audio extension works here; the Worker only takes MP3s.
 * Returns null for a name it can't read (it would otherwise become a junk
 * episode ID on the live site). Callers must handle null.
 */
export function parseEpisodeId(filePath) {
	const stem = path.basename(filePath, path.extname(filePath));
	return parseEpisodeKey(`${stem}.mp3`);
}

// ── Step 3: Transcribe ─────────────────────────────────────────────────

async function transcribe(mp3Path, episodeId, force, engine, noGpu) {
	const timer = stepTimer(`TRANSCRIBE (${engine})`);

	if (!force && fs.existsSync(transcriptPath(episodeId))) {
		timer.done('transcript already exists, skipping');
		return;
	}

	let transcript;
	let reasons;
	if (engine === 'workers-ai') {
		({ transcript, reasons } = await transcribeAndSave(mp3Path, episodeId));
	} else {
		({ transcript, reasons } = transcribeWithWhisperCpp(mp3Path, episodeId, noGpu));
	}

	const m = transcript.meta;
	if (!m.coverage.ok) logWarn(`[${episodeId}] ${m.coverage.problems.join('; ')}`);
	if (reasons.length > 0) console.log(`  On the re-transcribe list: ${reasons.join('; ')}`);
	timer.done(`${transcript.segments.length} segments (${m.lines_removed.cleaning} removed by cleanup, ${m.lines_removed.loops} by the loop check)`);
}

/** whisper.cpp, then save the transcript (keeping the old one's vector IDs for the embeddings step). */
function transcribeWithWhisperCpp(mp3Path, episodeId, noGpu) {
	const transcript = whisperCppTranscript(mp3Path, episodeId, noGpu);
	const old = readTranscript(episodeId);
	const reasons = writeTranscript(transcript, { oldVectorIds: old ? chunkEpisode(old).map((c) => c.id) : [] });
	return { transcript, reasons };
}

/**
 * whisper.cpp on this machine, then the Worker's cleaning
 * (roe-pipeline/src/clean-segments.js). Returns the transcript without saving
 * it: repair-archive.js checks a new transcript before it replaces the old one.
 * `modelPath` is a ggml model file (WHISPER_MODELS); the transcript's meta names it.
 * `timeFactor` sets the time limit, as a multiple of the recording's length (a faster
 * model can have a tighter one).
 */
export function whisperCppTranscript(mp3Path, episodeId, noGpu = false, { modelPath = WHISPER_MODEL_PATH, timeFactor = WHISPER_TIME_FACTOR[noGpu ? 'cpu' : 'gpu'] } = {}) {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roe-whisper-'));
	const audioMs = probeDurationMs(mp3Path);
	const { gpuArgs, env } = whisperOptions(noGpu);
	const limitMs = WHISPER_LOAD_ALLOWANCE_MS + timeFactor * audioMs;

	try {
		// Convert MP3 → WAV (16kHz mono)
		const wavPath = path.join(tmpDir, 'audio.wav');
		console.log('  Converting to WAV (16kHz mono)...');
		execFileSync('ffmpeg', ['-nostdin', '-y', '-i', mp3Path, '-vn', '-ar', '16000', '-ac', '1', wavPath], {
			encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
		});

		// Run whisper.cpp
		const whisperOutput = path.join(tmpDir, 'output');
		console.log(`  Running whisper.cpp${noGpu ? ' on the CPU' : ''} (this will take a while; stopped if still running after ${Math.round(limitMs / 60000)} min)...`);
		try {
			execFileSync('whisper-cli', [
				...gpuArgs,
				'-m', modelPath,
				'--language', 'en',
				'--output-json-full',
				'--output-file', whisperOutput,
				'--prompt', SF_VOCAB_PROMPT,
				// Don't feed Whisper its own recent text: that's what makes it go quiet after
				// a song or repeat a line (added 3/14, lost in the April refactor; of 78
				// transcripts that stop early, 76 were made without it). Carrying the prompt
				// into every window keeps the spelling hints working without that context.
				'--max-context', '0',
				'--carry-initial-prompt',
				'--vad',
				'--vad-model', VAD_MODEL_PATH,
				'--suppress-nst',
				wavPath,
			], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'inherit'], env, timeout: limitMs, killSignal: 'SIGKILL', maxBuffer: 50 * 1024 * 1024 });
		} catch (err) {
			if (err.code !== 'ETIMEDOUT') throw err;
			throw new Error(`whisper.cpp was still running after ${Math.round(limitMs / 60000)} min on a ${Math.round(audioMs / 60000)}-min recording, so it was stopped. It may be stuck: try again with ${noGpu ? '' : '--no-gpu or '}--engine workers-ai.`);
		}

		// Parse whisper.cpp JSON
		const whisperJsonPath = `${whisperOutput}.json`;
		if (!fs.existsSync(whisperJsonPath)) {
			throw new Error(`Whisper output not found at ${whisperJsonPath}`);
		}

		const whisperData = JSON.parse(fs.readFileSync(whisperJsonPath, 'utf-8'));
		const parsed = (whisperData.transcription || [])
			.map((seg) => ({ start_ms: seg.offsets.from, end_ms: seg.offsets.to, text: (seg.text || '').trim() }))
			.filter((seg) => seg.text.length >= 3); // whisper.cpp's stray fragments

		const segments = cleanSegments(parsed);
		return buildTranscript({
			episodeId,
			segments,
			audioMs,
			audioFile: mp3Path,
			engine: 'whisper.cpp',
			model: path.basename(modelPath, '.bin'),
			settings: { language: 'en', prompt_sha1: PROMPT_SHA1, max_context: 0, carry_initial_prompt: true, vad: true, suppress_nst: true, gpu: !noGpu },
			removedByCleaning: parsed.length - segments.length,
		});
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

/**
 * A transcript file from before transcript-file.js has no meta block, and may
 * still hold a loop the old filters missed. Clean it the way new ones are and
 * save it, keeping the original in transcripts/.backups/, so D1 and the search
 * vectors are built from the same lines.
 */
function upgradeOldTranscript(episodeId, transcript, mp3Path) {
	const backupDir = path.join(transcriptsDir, '.backups', `${new Date().toLocaleDateString('sv')}-before-meta`); // today's local date
	fs.mkdirSync(backupDir, { recursive: true });
	fs.copyFileSync(transcriptPath(episodeId), path.join(backupDir, `${episodeId}.json`));
	const upgraded = buildTranscript({
		episodeId,
		title: transcript.title,
		segments: transcript.segments,
		audioMs: probeDurationMs(mp3Path),
		audioFile: mp3Path,
		engine: 'unknown (made before 2026-09-27)',
		model: 'unknown',
	});
	upgraded.meta.created_at = null;
	upgraded.meta.upgraded_at = new Date().toISOString();
	writeTranscript(upgraded, { oldVectorIds: chunkEpisode(transcript).map((c) => c.id) });
	console.log(`  Old transcript file cleaned and given a meta block (original kept in ${path.relative(transcriptsDir, backupDir)}/)`);
	return upgraded;
}

// ── Step 4: Seed D1 database ───────────────────────────────────────────

function seedDB(episodeId, force, mp3Path, acceptShort) {
	const timer = stepTimer('SEED-DB');
	const id = escapeSQL(episodeId);

	let transcript = readTranscript(episodeId);
	if (!transcript) throw new Error(`No transcript file for ${episodeId}; run the transcribe step first`);
	if (!transcript.meta) transcript = upgradeOldTranscript(episodeId, transcript, mp3Path);
	const { segments, meta } = transcript;

	// A transcript with no segments is a failed transcription — refuse to seed
	// an empty episode. Thrown before any D1 mutation.
	if (!Array.isArray(segments) || segments.length === 0) {
		throw new Error(`Transcript for ${episodeId} has no segments — refusing to seed an empty episode`);
	}
	// Measured again here, not taken from the file's meta, in case the lines were edited since
	const coverage = checkCoverage(segments, meta.audio_ms || probeDurationMs(mp3Path));
	const shortProblem = coverage.ok ? null : `Transcript for ${episodeId}: ${coverage.problems.join('; ')}`;

	const [inD1] = queryJSON(
		`SELECT e.duration_ms AS duration_ms,
			(SELECT COUNT(*) FROM transcript_segments WHERE episode_id = '${id}') AS lines,
			(SELECT MAX(end_ms) FROM transcript_segments WHERE episode_id = '${id}') AS end_ms
		 FROM episodes e WHERE e.id = '${id}'`,
		db
	);
	const endMs = segments.reduce((max, s) => Math.max(max, s.end_ms), 0);
	if (!force && inD1?.duration_ms != null && inD1.lines > 0) {
		// Already seeded: but from this transcript? An early partial one seeded first
		// used to stay in D1 while better transcripts on disk were skipped.
		const offMs = Math.abs((inD1.end_ms ?? 0) - endMs);
		const offShare = Math.abs(inD1.lines - segments.length) / Math.max(inD1.lines, segments.length);
		if (offMs <= RESEED_IF_OFF_MS && offShare <= RESEED_IF_OFF_SHARE) {
			timer.done('episode already in DB, skipping');
			return;
		}
		const difference = `D1 has a different transcript (${inD1.lines} lines to ${Math.round((inD1.end_ms ?? 0) / 60000)} min; the file has ${segments.length} to ${Math.round(endMs / 60000)} min)`;
		if (shortProblem && !acceptShort) {
			// Don't swap what's live for a file that is itself incomplete
			logWarn(`${difference}, but ${shortProblem.replace(`Transcript for ${episodeId}: `, 'the file ')}; D1 left as it is`);
			timer.done('left as it is');
			return;
		}
		console.log(`  ${difference}: re-seeding`);
	}

	// A new episode (or a forced seed) only gets a transcript that covers the recording
	if (shortProblem) {
		if (!acceptShort) throw new Error(`${shortProblem}. Not seeding it: transcribe it again (--force transcribe), or seed it anyway with --accept-short.`);
		logWarn(`${shortProblem} (seeding anyway: --accept-short)`);
	}

	// The vectors built from what D1 held go once the new ones are uploaded
	if (inD1?.lines > 0) {
		const oldLines = queryJSON(`SELECT start_ms, end_ms, text FROM transcript_segments WHERE episode_id = '${id}' ORDER BY start_ms`, db);
		rememberStaleVectors(episodeId, chunkSegments(episodeId, oldLines).map((c) => c.id));
	}

	// The old lines go, the new ones go in and the length is set in one D1 import,
	// so a crash leaves the old transcript or the new one, never part of one. The
	// length is the recording's real length, not the last line's end, which would
	// hide a transcript that stops early.
	const durationMs = meta.audio_ms || endMs;
	runSQLFile(seedSQL(episodeId, segments, durationMs), db);

	const [seeded] = queryJSON(
		`SELECT duration_ms, (SELECT COUNT(*) FROM transcript_segments WHERE episode_id = '${id}') AS lines FROM episodes WHERE id = '${id}'`,
		db
	);
	if (seeded?.lines !== segments.length || seeded?.duration_ms !== durationMs) {
		throw new Error(`The seed of ${episodeId} did not land: D1 has ${seeded?.lines ?? 0} lines and duration ${seeded?.duration_ms ?? 'none'}, not ${segments.length} and ${durationMs}`);
	}
	timer.done(`${segments.length} segments inserted, duration ${Math.round(durationMs / 60000)} min`);
}

/**
 * The SQL that replaces an episode's transcript lines, for one D1 import
 * (lib.js runSQLFile): all of it applies or none of it does.
 *
 * - transcript_segments.episode_id has a foreign key to episodes, so a missing
 *   episodes row is created first. An existing one is kept as it is (title,
 *   audio, guests and places survive a re-seed) and never deleted: guests and
 *   places point at it too.
 * - duration_ms is set last.
 * - chapters is cleared (they were made from the old lines).
 *
 * Staging the new lines under a temporary episode ID and swapping them in with
 * one UPDATE would avoid the import's pause, but the foreign key would need a
 * temporary episodes row too, and the site lists every episodes row.
 */
export function seedSQL(episodeId, segments, durationMs) {
	const id = escapeSQL(episodeId);
	const sql = [
		`INSERT OR IGNORE INTO episodes (id, title) VALUES ('${id}', '${id}');`,
		`DELETE FROM transcript_segments WHERE episode_id = '${id}';`,
		// Made from the lines this replaces: the chapters step makes new ones
		`UPDATE episodes SET chapters = NULL WHERE id = '${id}';`,
	];
	// 50 lines to a statement (spelling fixes are in the file already; applying them again changes nothing)
	for (let i = 0; i < segments.length; i += DB_BATCH_SIZE) {
		const values = segments.slice(i, i + DB_BATCH_SIZE)
			.map((s) => `('${id}', ${s.start_ms}, ${s.end_ms}, '${escapeSQL(applyWordCorrections(s.text))}')`)
			.join(', ');
		sql.push(`INSERT INTO transcript_segments (episode_id, start_ms, end_ms, text) VALUES ${values};`);
	}
	sql.push(`UPDATE episodes SET duration_ms = ${durationMs} WHERE id = '${id}';`);
	return sql.join('\n') + '\n';
}

// ── Step 5: Generate embeddings → Vectorize ────────────────────────────

/**
 * Embed the lines D1 has, with the length D1 has (what the site shows and
 * plays: the local file can differ, or be missing), then delete every other
 * vector of the episode. Those are the IDs a listing of the index finds under
 * its ID, and any a replaced transcript left for deletion (a write still in
 * Vectorize's queue is out of the listing's sight). Upserts go first, so search
 * never goes without the episode, and a failed embed changes nothing.
 */
async function generateEmbeddings(episodeId) {
	const timer = stepTimer('EMBEDDINGS');

	if (db.isLocal) {
		timer.done('--local: Vectorize has no local copy, skipping');
		return;
	}
	// These calls go to Cloudflare's API directly, not through lib.js's test-run check
	if (process.env.ROE_PERSIST_TO) throw new Error('ROE_PERSIST_TO is set (a test run): refusing to write embeddings to production');

	const id = escapeSQL(episodeId);
	const [episode] = queryJSON(`SELECT duration_ms FROM episodes WHERE id = '${id}'`, db);
	if (!episode) throw new Error(`${episodeId} is not in D1, so there is nothing to embed (run the seed-db step first)`);
	if (episode.duration_ms == null) throw new Error(`${episodeId} has no length in D1: its seed never finished (run the seed-db step again)`);
	const lines = queryJSON(`SELECT start_ms, end_ms, text FROM transcript_segments WHERE episode_id = '${id}' ORDER BY start_ms, id`, db);

	// The Worker's own embeddings code, through REST stand-ins for its bindings
	const vectorize = remoteVectorize();
	console.log('  Listing the search index to find the episode\'s vectors (about half a minute)...');
	const listed = (await vectorIdSnapshot(vectorize)).forEpisode(episodeId);
	const { upserted, deleted } = await replaceEmbeddings(remoteAI(), vectorize, episodeId, lines, episode.duration_ms, [...listed, ...staleVectors(episodeId)]);
	forgetStaleVectors(episodeId);

	timer.done(`${upserted} vectors from D1's ${lines.length} lines${deleted ? `, ${deleted} old ones deleted` : ''}`);
}

// ── Step 6: Generate summary ───────────────────────────────────────────

async function generateSummary(episodeId, force, includeReviewed) {
	const timer = stepTimer('SUMMARY');

	// A reviewed episode keeps its title, summary and guests (even with --force),
	// and any episode keeps an existing summary unless forced. If the check
	// itself fails, the error stops the run rather than risk overwriting them.
	const [row] = queryJSON(
		`SELECT summary, guests_reviewed FROM episodes WHERE id = '${escapeSQL(episodeId)}'`,
		db
	);
	if (row?.guests_reviewed && !includeReviewed) {
		timer.done('guests reviewed by hand, left alone (--include-reviewed to redo)');
		return;
	}
	if (!force && row?.summary) {
		timer.done('summary already exists, skipping');
		return;
	}

	// The Worker's summary (roe-pipeline/src/summary.js), written in one request
	const transcript = readTranscript(episodeId);
	const segments = transcript?.segments || [];
	console.log('  Generating title + summary...');
	const result = await summarizeEpisode(episodeId, segments, transcript?.meta?.audio_ms ?? segments.at(-1)?.end_ms);
	saveSummary(episodeId, result, db);

	timer.done(result.skipped ? 'transcript too thin to summarize; an existing summary is kept' : undefined);
}

// ── Step 7: Detect guest-interview start (guest_start_ms) ──────────────

// Depends on the summary step having populated episode_guests. Reads the
// local transcript for segments and the guest list from D1, then writes
// guest_start_ms — the field that gates the "Skip to interview" button.
function detectGuestStartStep(episodeId, force, includeReviewed) {
	const timer = stepTimer('GUEST-START');

	// Only an empty interview time is filled in, unless forced, and a reviewed
	// episode's is left alone (even with --force). A failed check stops the run.
	const [row] = queryJSON(
		`SELECT guest_start_ms, guests_reviewed FROM episodes WHERE id = '${escapeSQL(episodeId)}'`,
		db
	);
	if (row?.guests_reviewed && !includeReviewed) {
		timer.done('guests reviewed by hand, interview time left alone (--include-reviewed to redo)');
		return;
	}
	if (!force && row?.guest_start_ms != null) {
		timer.done('guest_start_ms already set, skipping');
		return;
	}

	// No guests → no interview marker
	const guestRows = queryJSON(`SELECT guest_name FROM episode_guests WHERE episode_id = '${escapeSQL(episodeId)}'`, db);
	const guests = guestRows.map((g) => g.guest_name);
	if (guests.length === 0) {
		timer.done('no guests, skipping');
		return;
	}

	// Read transcript segments (written by the transcribe step)
	const transcript = readTranscript(episodeId);
	if (!transcript) {
		logWarn(`[${episodeId}] transcript not found, skipping guest-start detection`);
		timer.done('no transcript, skipping');
		return;
	}
	const segments = transcript.segments || [];

	// Duration guard: skip episodes shorter than the 50-minute detection window
	const durationMs = transcript.meta?.audio_ms ?? (segments.length > 0 ? segments[segments.length - 1].end_ms : 0);
	if (durationMs && durationMs < MIN_START_MS) {
		timer.done(`episode shorter than 50min (${durationMs}ms), skipping`);
		return;
	}

	const startMs = detectGuestStart(segments, guests);
	if (startMs == null) {
		timer.done('no guest start detected, skipping');
		return;
	}

	// Sanity check against inflated timestamps
	if (durationMs && startMs > durationMs) {
		timer.done(`detected ${startMs}ms exceeds duration ${durationMs}ms, skipping`);
		return;
	}

	// Unless forced, the write also only lands on an empty value
	runSQL(
		`UPDATE episodes SET guest_start_ms = ${startMs} WHERE id = '${escapeSQL(episodeId)}'${force ? '' : ' AND guest_start_ms IS NULL'}`,
		db
	);

	const minutes = Math.floor(startMs / 60000);
	const seconds = Math.floor((startMs % 60000) / 1000);
	timer.done(`guest_start_ms=${startMs} (${minutes}:${String(seconds).padStart(2, '0')})`);
}

// ── Step 8: Chapters ───────────────────────────────────────────────────

// The Worker's chapters (roe-pipeline/src/chapters.js), from the lines, guests and
// interview time D1 has. Only made when there are none (a new transcript clears
// them), unless forced. A failure is a warning: the run goes on, and
// generate-chapters.js --only <date> makes them later.
async function generateChaptersStep(episodeId, force) {
	const timer = stepTimer('CHAPTERS');
	const id = escapeSQL(episodeId);
	const [row] = queryJSON(`SELECT chapters, duration_ms, guest_start_ms FROM episodes WHERE id = '${id}'`, db);
	if (!row) throw new Error(`${episodeId} is not in D1, so it has no lines to make chapters from (run the seed-db step first)`);
	if (!force && row.chapters != null) {
		timer.done('chapters already made, skipping');
		return;
	}
	const lines = queryJSON(`SELECT start_ms, end_ms, text FROM transcript_segments WHERE episode_id = '${id}' ORDER BY start_ms, id`, db);
	const guests = queryJSON(`SELECT guest_name FROM episode_guests WHERE episode_id = '${id}' ORDER BY at_interview DESC, rowid`, db).map((g) => g.guest_name);
	try {
		const { chapters } = await composeChapters(
			{ episodeId, segments: lines, durationMs: row.duration_ms, guests, guestStartMs: row.guest_start_ms },
			process.env.OPENAI_API_KEY
		);
		if (!chapters) {
			timer.done('the transcript is too thin for chapters, skipping');
			return;
		}
		runSQL(chaptersWriteSQL(episodeId, chapters, lines), db);
		const [after] = queryJSON(`SELECT chapters IS NOT NULL AS written FROM episodes WHERE id = '${id}'`, db);
		if (!after?.written) {
			logWarn(`[${episodeId}] chapters not written: the transcript changed while they were being made (generate-chapters.js --only ${episodeId} makes them from the new one)`);
			timer.done('not written: the transcript changed meanwhile');
			return;
		}
		timer.done(`${chapters.length} chapters`);
	} catch (err) {
		logWarn(`[${episodeId}] no chapters (${err.message.split('\n')[0]}): node scripts/generate-chapters.js --only ${episodeId} makes them later`);
		timer.done('failed, carrying on (see the warning)');
	}
}

/**
 * The UPDATE that stores an episode's chapters, only while D1 still has the lines
 * they were made from (their count and last end): a re-seed meanwhile wins.
 */
export function chaptersWriteSQL(episodeId, chapters, lines) {
	const id = escapeSQL(episodeId);
	const lastEndMs = lines.reduce((max, l) => Math.max(max, l.end_ms), 0);
	return `UPDATE episodes SET chapters = '${escapeSQL(JSON.stringify(chapters))}' WHERE id = '${id}'`
		+ ` AND (SELECT COUNT(*) FROM transcript_segments WHERE episode_id = '${id}') = ${lines.length}`
		+ ` AND (SELECT MAX(end_ms) FROM transcript_segments WHERE episode_id = '${id}') = ${lastEndMs}`;
}

// ── Step 9: Upload audio → R2 ─────────────────────────────────────────

function uploadAudio(mp3Path, episodeId, force) {
	const timer = stepTimer('UPLOAD-AUDIO');

	// Check if already uploaded. audio_file must point at this episode's
	// .m4a — a raw-MP3 URL (e.g. from an ingest flow that stashed the
	// original upload) does NOT count, since the player only ever requests
	// /audio/{id}.m4a. A failed check stops the run.
	if (!force) {
		const existing = queryJSON(
			`SELECT audio_file FROM episodes WHERE id = '${escapeSQL(episodeId)}' AND audio_file IS NOT NULL AND audio_file != ''`,
			db
		);
		if (existing.length > 0 && existing[0].audio_file.endsWith(`/${episodeId}.m4a`)) {
			timer.done('audio already uploaded, skipping');
			return;
		}
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roe-upload-'));

	try {
		// Convert MP3 → M4A (AAC 128k, faststart; lib.js drops cover art)
		console.log('  Converting to M4A...');
		const m4aPath = convertAudio(mp3Path, tmpDir);

		// Upload to R2
		const r2Key = `${episodeId}.m4a`;
		const publicUrl = `${R2_PUBLIC_URL}/${r2Key}`;
		console.log('  Uploading to R2...');
		wranglerExec(['r2', 'object', 'put', db.isLocal ? '--local' : '--remote', `${R2_BUCKET}/${r2Key}`, `--file=${m4aPath}`, '--content-type=audio/mp4']);

		// Update DB
		console.log('  Updating database...');
		runSQL(`UPDATE episodes SET audio_file = '${escapeSQL(publicUrl)}' WHERE id = '${escapeSQL(episodeId)}'`, db);

		timer.done();
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

// ── CLI ────────────────────────────────────────────────────────────────

export const STEPS = ['transcribe', 'seed-db', 'embeddings', 'summary', 'guest-start', 'chapters', 'upload-audio'];
const ENGINES = ['whisper.cpp', 'workers-ai'];

function usage(problem) {
	if (problem) console.error(`${problem}\n`);
	console.error('Usage: node scripts/process-episode.js <mp3-file> [options]');
	console.error('       (with --episode-id and transcribe, seed-db and upload-audio skipped, no file is needed)');
	console.error('');
	console.error('Options:');
	console.error('  --episode-id ID          Override auto-parsed episode ID');
	console.error('  --force step1,step2      Redo these steps even if already done');
	console.error('  --skip step1,step2       Skip these steps');
	console.error('  --include-reviewed       Also redo a reviewed episode\'s title, summary, guests and');
	console.error('                           interview time (left alone otherwise, even with --force)');
	console.error('  --local                  Use the local D1 copy and R2 (embeddings are skipped)');
	console.error('  --engine whisper.cpp|workers-ai  How to transcribe (default whisper.cpp; workers-ai is');
	console.error('                           the Cloudflare pipeline\'s code, about 6 cents for a two-hour show)');
	console.error('  --no-gpu                 Run whisper.cpp on the CPU (about 2.5x the recording\'s length),');
	console.error('                           for when its GPU start-up hangs');
	console.error('  --accept-short           Seed a transcript that stops early or has holes at the end');
	console.error('');
	console.error(`Steps, in order: ${STEPS.join(', ')}`);
	process.exit(1);
}

/** Parse "summary,guest-start" for --force/--skip. A name that isn't a step stops the run. */
function parseSteps(flag, value) {
	const steps = (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
	if (steps.length === 0) usage(`${flag} needs a list of steps, e.g. ${flag} summary,guest-start`);
	const unknown = steps.filter((s) => !STEPS.includes(s));
	if (unknown.length > 0) usage(`${flag}: no step called ${unknown.join(', ')}`);
	return steps;
}

function parseArgs(args) {
	const opts = { force: new Set(), skip: new Set(), episodeId: null, mp3Path: null, includeReviewed: false, local: false, engine: 'whisper.cpp', noGpu: false, acceptShort: false };

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--force' || arg === '--skip') {
			for (const step of parseSteps(arg, args[++i])) opts[arg.slice(2)].add(step);
		} else if (arg === '--episode-id') {
			opts.episodeId = args[++i];
			if (!opts.episodeId || opts.episodeId.startsWith('-')) usage('--episode-id needs an episode ID');
		} else if (arg === '--include-reviewed') {
			opts.includeReviewed = true;
		} else if (arg === '--local') {
			opts.local = true;
		} else if (arg === '--engine') {
			opts.engine = args[++i];
			if (!ENGINES.includes(opts.engine)) usage(`--engine is one of: ${ENGINES.join(', ')}`);
		} else if (arg === '--no-gpu') {
			opts.noGpu = true;
		} else if (arg === '--accept-short') {
			opts.acceptShort = true;
		} else if (arg.startsWith('-')) {
			usage(`Unknown option: ${arg}`);
		} else if (opts.mp3Path) {
			usage(`One audio file at a time (got "${opts.mp3Path}" and "${arg}")`);
		} else {
			opts.mp3Path = arg;
		}
	}

	const both = [...opts.force].filter((s) => opts.skip.has(s));
	if (both.length > 0) usage(`Can't both force and skip: ${both.join(', ')}`);
	// Only these steps read the audio (seed-db to upgrade an old transcript file)
	const readsAudio = ['transcribe', 'seed-db', 'upload-audio'].some((s) => !opts.skip.has(s));
	if (!opts.mp3Path && (readsAudio || !opts.episodeId)) usage();
	return opts;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	db.isLocal = opts.local;

	const mp3Path = opts.mp3Path ? path.resolve(opts.mp3Path) : null;
	if (mp3Path && !fs.existsSync(mp3Path)) {
		console.error(`File not found: ${mp3Path}`);
		process.exit(1);
	}

	const episodeId = opts.episodeId || parseEpisodeId(mp3Path);
	if (!episodeId) {
		console.error(`Could not work out the episode ID from "${path.basename(mp3Path)}".`);
		console.error('Pass it explicitly: --episode-id roll-over-easy_YYYY-MM-DD_07-30-00');
		process.exit(1);
	}
	const { skip, force, includeReviewed } = opts;
	// A new transcript has to replace the one in D1 too, or the site (and the
	// search vectors, which are made from D1's lines) keeps the old one
	const reseed = force.has('transcribe') && !skip.has('seed-db') && !force.has('seed-db');
	if (reseed) force.add('seed-db');

	console.log('=== Roll Over Easy — Episode Processing Pipeline ===');
	console.log(`  File:       ${mp3Path ? path.basename(mp3Path) : '(none: no step here reads the audio)'}`);
	console.log(`  Episode ID: ${episodeId}`);
	console.log(`  Force:      ${force.size > 0 ? [...force].join(', ') : 'none'}${reseed ? ' (seed-db because transcribe is)' : ''}`);
	if (skip.size > 0) console.log(`  Skipping:   ${[...skip].join(', ')}`);
	if (includeReviewed) console.log('  Reviewed:   redo their title, summary, guests and interview time too');
	if (opts.local) console.log('  Database:   local D1 copy');
	if (!skip.has('transcribe')) console.log(`  Engine:     ${opts.engine}${opts.engine === 'whisper.cpp' && opts.noGpu ? ' (on the CPU: --no-gpu)' : ''}`);

	const totalStart = Date.now();

	// Step 1: Prerequisites (only for the tools the un-skipped steps need)
	checkPrerequisites(skip, opts.engine);

	// A whisper.cpp that hangs at start-up stops the run here, with a message
	// (not needed when an existing transcript is kept)
	const whisperRuns = !skip.has('transcribe') && opts.engine === 'whisper.cpp'
		&& (force.has('transcribe') || !fs.existsSync(transcriptPath(episodeId)));
	if (whisperRuns) {
		const timer = stepTimer(`WHISPER TEST${opts.noGpu ? ' (CPU)' : ''}`);
		const problem = whisperStartProblem(opts.noGpu);
		if (problem) {
			console.error(`\n${problem}.`);
			if (opts.noGpu) {
				console.error('Run this again with --engine workers-ai (about 6 cents a show), or fix whisper.cpp first.');
			} else {
				console.error('whisper.cpp can hang while it starts the GPU on this Mac. Check that no whisper-cli is left running');
				console.error('(pgrep -fl whisper-cli), then run this again with --no-gpu (on the CPU, slower) or --engine workers-ai (about 6 cents a show).');
			}
			process.exit(1);
		}
		timer.done('whisper.cpp starts');
	}

	// Step 2: Transcribe
	if (!skip.has('transcribe')) {
		await transcribe(mp3Path, episodeId, force.has('transcribe'), opts.engine, opts.noGpu);
	} else {
		console.log('\n[TRANSCRIBE] Skipped');
	}

	// Step 3: Seed D1
	if (!skip.has('seed-db')) {
		seedDB(episodeId, force.has('seed-db'), mp3Path, opts.acceptShort);
	} else {
		console.log('\n[SEED-DB] Skipped');
	}

	// Step 4: Embeddings
	if (!skip.has('embeddings')) {
		await generateEmbeddings(episodeId);
	} else {
		console.log('\n[EMBEDDINGS] Skipped');
	}

	// Step 5: Summary
	if (!skip.has('summary')) {
		await generateSummary(episodeId, force.has('summary'), includeReviewed);
	} else {
		console.log('\n[SUMMARY] Skipped');
	}

	// Step 6: Guest-interview start detection (needs guests from the summary step)
	if (!skip.has('guest-start')) {
		detectGuestStartStep(episodeId, force.has('guest-start'), includeReviewed);
	} else {
		console.log('\n[GUEST-START] Skipped');
	}

	// Step 7: Chapters (needs the interview time, for the interview chapter)
	if (!skip.has('chapters')) {
		await generateChaptersStep(episodeId, force.has('chapters'));
	} else {
		console.log('\n[CHAPTERS] Skipped');
	}

	// Step 8: Upload audio
	if (!skip.has('upload-audio')) {
		uploadAudio(mp3Path, episodeId, force.has('upload-audio'));
	} else {
		console.log('\n[UPLOAD-AUDIO] Skipped');
	}

	const totalElapsed = ((Date.now() - totalStart) / 1000).toFixed(1);
	console.log(`\n=== All done! (${totalElapsed}s total) ===`);
	console.log(`  Episode "${episodeId}" is now ${opts.local ? 'in the local database' : 'live'}.`);
}

// Only run main() when executed directly (not when imported)
if (import.meta.main) {
	main().catch((err) => {
		console.error(`\nFATAL: ${err.message}`);
		process.exit(1);
	});
}

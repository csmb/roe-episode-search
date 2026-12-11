/**
 * Transcribe an MP3 from R2 with Whisper on Workers AI
 * (@cf/openai/whisper-large-v3-turbo), six minutes at a time. OpenAI's
 * whisper-1, used until 2026-12, shuts down on 2027-02-26, and its replacement
 * (gpt-transcribe) gives no timestamps.
 *
 * Chunks are cut on MP3 frame boundaries, so each is a self-contained stream
 * Whisper can decode alone. The pipeline sends
 * one chunk per alarm and stores the result before the next, so a long show
 * never has to fit in one alarm's 15 minutes, and a crash costs one chunk.
 */

import { cleanSegments, dropRepeatedLines, findLoops, applyWordCorrections, hasInternalLoop, isBareWebAddress, isMostlyNonLatin, isPromptEcho, isSubtitleCredit } from './clean-segments.js';
import { pickChunkSlice } from './mp3-frames.js';
import { fillGaps, retryHole, findBoundaryHole, findGaps, MIN_GAP_MS } from './gap-retry.js';
import { splitLongLine } from './split-lines.js';
import { SF_VOCAB_PROMPT } from './whisper-prompt.js';
import { PermanentError, TIMEOUT_MS, withTimeout } from './limits.js';

export const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
export const TARGET_CHUNK = 20 * 1024 * 1024; // ~20MB: a byte cap for unusually high-bitrate files
// Whisper returns longer lines for longer audio: 16-minute chunks came back as
// ~20-second lines, the same stretch sent alone as ~5-second ones. Six minutes
// also keeps every chunk but the last over the 5-minute hole size, so a hole
// always shows up inside one chunk or across two neighbours.
export const TARGET_CHUNK_SEC = 6 * 60;
const TAIL_MARGIN  = 64 * 1024;        // extra bytes read past TARGET_CHUNK so
                                       // findChunkEnd can always find the next
                                       // frame boundary just past the limit.
const COMPRESSION_RATIO_MAX = 2.4;     // Whisper's own "this segment is looping" threshold
const NO_SPEECH_PROB_MAX = 0.6;        // with AVG_LOGPROB_MIN, Whisper's own "this was silence"
const AVG_LOGPROB_MIN = -1;

/**
 * Progress of a new transcription of the R2 object `head` describes. The size
 * and etag let a later alarm notice that the file was replaced mid-run.
 */
export function newTranscription(head) {
  return { size: head.size, etag: head.etag, fileOffset: 0, timeOffset: 0, chunks: 0, prev: null };
}

/** True once every byte of the file has been sent to Whisper. */
export function transcriptionDone(tx) {
  return tx.fileOffset >= tx.size;
}

/**
 * Transcribe the chunk at `tx.fileOffset`, retrying holes Whisper left in it.
 *
 * @param {R2Bucket} bucket - R2 bucket binding
 * @param {string} key - R2 object key
 * @param {{run: Function}} ai - the Workers AI binding (env.AI), or a stand-in with the same run()
 * @param {object} tx - progress from newTranscription() or the previous call
 * @param {object} [opts]
 * @param {Array} [opts.prevSegments] - the previous chunk's own segments, for a
 *   hole that straddles the boundary between the two chunks
 * @param {number} [opts.deadline] - epoch ms after which no more retry clips are
 *   sent, so the alarm finishes in time; those stretches stay holes
 * @returns {{ tx: object, segments: Array, boundary: Array }} the advanced
 *   progress, this chunk's segments, and any recovered across the boundary
 */
export async function transcribeNextChunk(bucket, key, ai, tx, { prevSegments = [], deadline = Infinity, targetChunk = TARGET_CHUNK, targetSec = TARGET_CHUNK_SEC } = {}) {
  const windowLen = Math.min(targetChunk + TAIL_MARGIN, tx.size - tx.fileOffset);
  const window = await readRange(bucket, key, tx.fileOffset, windowLen);

  const isLastChunk = (tx.fileOffset + windowLen) >= tx.size;
  let sliceStart, sliceEnd;
  try {
    ({ sliceStart, sliceEnd } = pickChunkSlice(window, tx.fileOffset, isLastChunk, targetChunk, targetSec));
  } catch (err) {
    throw new PermanentError(`Chunker failed at file offset ${tx.fileOffset} (key: ${key}): ${err.message}`);
  }

  const chunkBytes = window.subarray(sliceStart, sliceEnd);
  const timeOffset = tx.timeOffset;
  const first = await transcribeChunk(chunkBytes, ai, timeOffset);
  const duration = first.duration;
  const whisper = retryWhisper(ai, deadline);
  const { segments } = await fillGaps(chunkBytes, first.segments, timeOffset, duration, whisper);

  // A hole that ends one chunk and starts the next is too short for either
  // chunk's own check; retry both halves. The previous chunk's bytes went with
  // the alarm that sent them, so read them from R2 again.
  const chunkStartMs = Math.round(timeOffset * 1000);
  let boundary = [];
  if (tx.prev) {
    const hole = findBoundaryHole(prevSegments, tx.prev.endMs, segments, chunkStartMs);
    if (hole) {
      const prevBytes = await readRange(bucket, key, tx.prev.byteStart, tx.prev.byteEnd - tx.prev.byteStart);
      boundary = [
        ...await retryHole(prevBytes, tx.prev.startSec, hole.prev, whisper),
        ...await retryHole(chunkBytes, timeOffset, hole.cur, whisper),
      ];
      console.log(`  Boundary gap ${(hole.prev.startMs / 1000).toFixed(0)}s–${(hole.cur.endMs / 1000).toFixed(0)}s: recovered ${boundary.length} segments`);
    }
  }

  const next = {
    ...tx,
    fileOffset: tx.fileOffset + sliceEnd,
    timeOffset: timeOffset + duration,
    chunks: tx.chunks + 1,
    prev: {
      byteStart: tx.fileOffset + sliceStart,
      byteEnd: tx.fileOffset + sliceEnd,
      startSec: timeOffset,
      endMs: chunkStartMs + Math.round(duration * 1000),
    },
  };
  console.log(`  Chunk ${next.chunks}: ${chunkBytes.length} bytes, ${segments.length} segments, +${duration.toFixed(1)}s`);
  return { tx: next, segments, boundary };
}

/**
 * Put the stored chunks together: sort, clean, fix the names Whisper mishears,
 * drop repetition loops, and list the stretches of 5+ minutes still without
 * transcript after every retry (long music, dead air, a dropped loop, or audio
 * Whisper couldn't recover).
 *
 * @param {Array} segments - every chunk's segments plus the boundary recoveries
 * @param {number} durationMs - length of the audio
 * @returns {{ segments: Array, holes: Array<{startMs: number, endMs: number}>, loops: Array }}
 */
export function finishTranscription(segments, durationMs) {
  const sorted = [...segments].sort((a, b) => a.start_ms - b.start_ms);
  const corrected = dropRepeatedLines(cleanSegments(sorted)).map(s => ({ ...s, text: applyWordCorrections(s.text) }));
  const { segments: cleaned, loops } = findLoops(corrected);
  if (loops.length > 0) {
    console.warn(`  Dropped ${corrected.length - cleaned.length} looping lines: ${loops.map(l => `${Math.round(l.startMs / 60000)}-${Math.round(l.endMs / 60000)} min "${l.top.slice(0, 40)}"`).join(', ')}`);
  }
  console.log(`  Total: ${cleaned.length} segments (${sorted.length - cleaned.length} removed by cleaning), ${durationMs}ms`);

  const holes = findGaps(cleaned, 0, durationMs, MIN_GAP_MS);
  if (holes.length > 0) {
    console.warn(`  ${holes.length} hole(s) of 5+ min left: ${holes.map(h => `${Math.round(h.startMs / 60000)}–${Math.round(h.endMs / 60000)} min`).join(', ')}`);
  }
  return { segments: cleaned, holes, loops };
}

async function readRange(bucket, key, offset, length) {
  const obj = await bucket.get(key, { range: { offset, length } });
  if (!obj) throw new Error(`Failed to read R2 range: offset=${offset}, length=${length} (key: ${key})`);
  return new Uint8Array(await obj.arrayBuffer());
}

// Retry clips get a shorter time limit, and stop once the alarm's time budget is
// spent. retryHole logs and skips a clip that throws, so the rest stays a hole.
function retryWhisper(ai, deadline) {
  return (clip, offsetSec) => {
    if (Date.now() > deadline) return Promise.reject(new Error('no time left in this alarm for retries'));
    return transcribeChunk(clip, ai, offsetSec, { timeoutMs: TIMEOUT_MS.whisperRetry });
  };
}

// A multiple of 3, so each piece's base64 ends without padding and the pieces join cleanly
const BASE64_PIECE = 0x7FFE;

/**
 * Base64 for Workers AI's `audio` input. The Worker has no Buffer (no
 * nodejs_compat). Each piece is encoded on its own, so the whole chunk never
 * exists as one binary string: a 320 kbps chunk is 14 MB, and the Worker has
 * 128 MB in all.
 */
export function toBase64(bytes) {
  const pieces = [];
  for (let i = 0; i < bytes.length; i += BASE64_PIECE) pieces.push(btoa(String.fromCharCode(...bytes.subarray(i, i + BASE64_PIECE))));
  return pieces.join('');
}

// Workers AI errors (developers.cloudflare.com/workers-ai/platform/errors/) that a
// retry can't fix: the audio itself (3006 too large, 5004 invalid data) or the
// model (5007 no such model, 3042 invalid model ID, 5028 deprecated). Anything
// else (3040 out of capacity, a timeout) is worth retrying.
const PERMANENT_AI_ERRORS = /\b(3006|5004|5007|3042|5028)\b/;

/**
 * Send one audio chunk to Whisper on Workers AI.
 *
 * Segments in the wrong script, that read the prompt back, that are a bare web
 * address or a subtitle credit, or that Whisper marks as no speech are dropped
 * here, so fillGaps sees those stretches as holes and retries them. A segment
 * over 10 s is split at its word times (split-lines.js).
 *
 * @param {Uint8Array} chunkBytes - mp3 bytes (caller guarantees frame boundaries).
 * @param {{run: Function}} ai - the Workers AI binding, or a stand-in with the same run()
 */
export async function transcribeChunk(chunkBytes, ai, timeOffsetSec, { timeoutMs = TIMEOUT_MS.whisper } = {}) {
  const input = {
    audio: toBase64(chunkBytes),
    task: 'transcribe',
    // Without this Whisper guesses the language from the first 30 s, which is
    // often music, and sometimes returns a chunk in the wrong language.
    language: 'en',
    initial_prompt: SF_VOCAB_PROMPT,
  };
  let data;
  try {
    // The binding takes no AbortSignal, so the time limit is a race
    data = await withTimeout(ai.run(WHISPER_MODEL, input), timeoutMs, 'Workers AI Whisper');
  } catch (err) {
    // Cut to 500 characters: the message is kept in the run's state and sent in the owner's notice
    const message = String(err?.message ?? err).slice(0, 500);
    const text = message.startsWith('Workers AI Whisper') ? message : `Workers AI Whisper: ${message}`;
    if (PERMANENT_AI_ERRORS.test(message)) throw new PermanentError(text);
    throw new Error(text);
  }
  const duration = data?.transcription_info?.duration;
  // Without it the next chunk would start at this one's start, on top of it
  if (!(duration > 0)) throw new Error('Workers AI Whisper returned no duration');

  const segments = [];
  const recent = []; // the kept segments' texts, before splitting
  for (const seg of data.segments || []) {
    const text = (seg.text || '').trim();
    if (!text || isMostlyNonLatin(text) || isPromptEcho(text) || isBareWebAddress(text) || isSubtitleCredit(text)) continue;
    // Whisper's own sign that a segment is looping ("the the the the …")
    if (seg.compression_ratio > COMPRESSION_RATIO_MAX) continue;
    // Its sign that it heard no speech and isn't sure of the words: text over
    // silence or music ("Thank you for watching."). The same test Whisper's own
    // decoder uses to call a stretch silent.
    if (seg.no_speech_prob > NO_SPEECH_PROB_MAX && seg.avg_logprob < AVG_LOGPROB_MIN) continue;
    // A phrase looping inside the segment: judged on the whole segment, since
    // the split pieces would each be too short for cleanSegments to see it
    if (hasInternalLoop(text)) continue;
    // A segment repeating one of the last few (Whisper stuck on a lyric) is
    // dropped here, so fillGaps sees the stretch as a hole and retries it instead
    // of treating the loop as speech. Checked on Whisper's whole segment, before
    // splitting, so the short pieces of a long one ("Yeah." "Okay." "Yeah.") stay.
    if (recent.slice(-4).includes(text)) continue;
    recent.push(text);
    const at = sec => Math.round((sec + timeOffsetSec) * 1000);
    const line = { start_ms: at(seg.start), end_ms: at(seg.end), text };
    const words = (seg.words || []).map(w => ({ word: w.word, start_ms: at(w.start), end_ms: at(w.end) }));
    segments.push(...splitLongLine(line, words));
  }

  return { segments, duration };
}

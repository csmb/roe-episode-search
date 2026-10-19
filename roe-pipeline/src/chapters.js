/**
 * Chapters for an episode: 10–20 start times with short titles, made by GPT-4o-mini
 * from the transcript, for the "Chapters" list on the site's episode cards.
 *
 * Nothing is written here. The pipeline's chapters step, scripts/process-episode.js
 * and scripts/generate-chapters.js store what composeChapters returns in
 * episodes.chapters, as JSON: [{"start_ms": 0, "title": "…"}, …].
 *
 * GPT reads the transcript in ~30-second blocks, each labelled with its time and
 * grouped in 30-minute parts (without them, GPT-4o-mini divided a show's first hour
 * well and lumped its second, 2026-10-18), and answers with block times. cleanChapters snaps every answer to a block start (so a
 * tap never lands mid-sentence), starts the first chapter at 0:00, puts the interview
 * chapter exactly where "Skip to interview" starts, and keeps chapters 2+ minutes apart.
 * Spec: docs/superpowers/specs/2026-10-18-episode-chapters-design.md
 */

import { HOST_NAMES } from './hosts.js';
import { isThinTranscript } from './summary.js';
import { apiError, PermanentError, TIMEOUT_MS } from './limits.js';

export const CHAPTERS_MODEL = 'gpt-4o-mini';
export const CHAPTERS_REPLY_TOKENS = 1200;
export const BLOCK_MS = 30_000;
export const MIN_CHAPTERS = 10;  // a target: fewer gets one more request, and is kept if that's no better
export const FLOOR_CHAPTERS = 9; // fewer than this is no list at all (the owner, 2026-10-18: "let the shows that keep failing have 9 chapters")
export const MAX_CHAPTERS = 20;
export const MIN_GAP_MS = 2 * 60_000;
export const INTERVIEW_SNAP_MS = 2 * 60_000;
export const TITLE_MAX = 80;
export const PART_MS = 30 * 60_000;
export const MAX_TALK_MS = 20 * 60_000; // more talk than this in one chapter: ask once more
// The fake OpenAI in test/helpers/fakes.js tells this request from the others by these words
export const CHAPTERS_SYSTEM_START = 'You divide a Roll Over Easy show into chapters.';

/** "0:00", "12:35", or "1:02:10" past an hour. */
export function clock(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** The transcript in blocks of about `blockMs`: a block takes every line that starts within `blockMs` of its first. */
export function transcriptBlocks(segments, blockMs = BLOCK_MS) {
  const blocks = [];
  for (const s of [...segments].sort((a, b) => a.start_ms - b.start_ms)) {
    const last = blocks.at(-1);
    if (last && s.start_ms < last.start_ms + blockMs) last.text += ` ${s.text}`;
    else blocks.push({ start_ms: s.start_ms, text: s.text });
  }
  return blocks;
}

/** A chapter's start as GPT gave it ("12:35", "1:02:10", "75:10", or seconds), in ms; null when it isn't one. */
export function readStart(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.round(value * 1000) : null;
  const m = /^\s*(?:(\d+):)?(\d{1,3}):(\d{2})\s*$/.exec(typeof value === 'string' ? value : '');
  if (!m) return null;
  const h = Number(m[1] ?? 0), min = Number(m[2]), s = Number(m[3]);
  if (s > 59 || (m[1] !== undefined && min > 59)) return null;
  return ((h * 60 + min) * 60 + s) * 1000;
}

/** A title on one line, at most TITLE_MAX characters (cut at a word, with "…"). */
export function cutTitle(title) {
  const t = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
  if (t.length <= TITLE_MAX) return t;
  const cut = t.slice(0, TITLE_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/, '')}…`;
}

function showDate(episodeId) {
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(episodeId);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12))
    .toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });
}

/** The request's messages: the instructions and what's known about the episode, then the transcript in blocks. */
export function chapterMessages({ episodeId, blocks, durationMs, guests = [], guestStartMs = null }) {
  const system = [
    `${CHAPTERS_SYSTEM_START} "Roll Over Easy" is a live morning radio show on BFF.fm, broadcast from the Ferry Building in San Francisco. Listeners tap a chapter to play the show from there.`,
    '',
    'Respond with a JSON object: {"chapters": [{"start": "12:35", "title": "…"}, ...]}, with 12 to 18 chapters in time order.',
    '- "start" is the label of the transcript block where the chapter begins, copied exactly ([12:35] gives "12:35"). The first chapter starts at "0:00".',
    '- Chapters are at least 2 minutes apart and together cover the whole show, to its end.',
    '- The transcript is marked in 30-minute parts. Give chapters in every part that has talk, more where there is more talk; a part that is mostly music may have one or none.',
    '- "title" is 2 to 8 words, specific about who, what or where in this show: a guest and what they talk about, a place and what happened there, an event coming up. Never "Discussion", "Conversation", "Segment", "Update", "Final thoughts" or "Chapter 1".',
    '- Every name and place in a title is said in the transcript; never bring in one from elsewhere.',
    '- Never number the parts of one conversation ("Part 2"): title each chapter by what is talked about in it.',
    '- Titles are in sentence case: capitalize only the first word and names.',
    '- A song or a music break belongs to the chapter around it; never give a song its own chapter.',
    `- The hosts go by ${HOST_NAMES.join(', ')}. They are never guests; name a host in a title only when the chapter is about them.`,
    '',
    'About this episode:',
  ];
  const date = showDate(episodeId);
  if (date) system.push(`- Date: ${date}`);
  if (durationMs) system.push(`- Length: ${clock(durationMs)}`);
  if (guests.length > 0) system.push(`- Guests (spell their names this way): ${guests.join(', ')}`);
  if (guestStartMs != null) system.push(`- The interview starts at ${clock(guestStartMs)}: start a chapter there, naming who it's with.`);
  const endMs = durationMs || (blocks.length ? blocks.at(-1).start_ms + BLOCK_MS : 0);
  const parts = Math.max(1, Math.ceil(endMs / PART_MS));
  const lines = [];
  for (let p = 0; p < parts; p++) {
    const from = p * PART_MS, to = Math.min((p + 1) * PART_MS, endMs);
    lines.push(`=== Part ${p + 1} of ${parts}: ${clock(from)}–${clock(to)} ===`);
    for (const b of blocks) if (b.start_ms >= from && (b.start_ms < to || p === parts - 1)) lines.push(`[${clock(b.start_ms)}] ${b.text}`);
  }
  const transcript = lines.join('\n');
  return [
    { role: 'system', content: system.join('\n') },
    { role: 'user', content: `The transcript, in blocks of about 30 seconds:\n\n${transcript}` },
  ];
}

/**
 * GPT's chapters as the site keeps them: readable times before the end, snapped to the
 * nearest block start, in order, the first at 0:00, the interview chapter on the
 * interview time, and 2+ minutes apart (the earlier of two kept, but the interview
 * chapter takes the place of the one before it, unless that's the first).
 */
export function cleanChapters(raw, { blocks, durationMs, guestStartMs = null }) {
  if (!Array.isArray(raw) || blocks.length === 0) return [];
  const starts = blocks.map(b => b.start_ms);
  const snap = ms => starts.reduce((best, s) => (Math.abs(s - ms) < Math.abs(best - ms) ? s : best), starts[0]);
  const list = raw
    .map(c => ({ start_ms: readStart(c?.start), title: cutTitle(c?.title) }))
    // Not past the end, nor in its last 2 minutes (a chapter that short is no use; the first is moved to 0:00 below)
    .filter(c => c.start_ms != null && c.title && (!durationMs || c.start_ms < durationMs - MIN_GAP_MS))
    .map(c => ({ ...c, start_ms: snap(c.start_ms) }))
    .sort((a, b) => a.start_ms - b.start_ms);
  if (list.length === 0) return [];
  list[0] = { ...list[0], start_ms: 0 };

  if (guestStartMs != null) {
    let near = -1;
    for (let i = 1; i < list.length; i++) {
      const off = Math.abs(list[i].start_ms - guestStartMs);
      if (off <= INTERVIEW_SNAP_MS && (near < 0 || off < Math.abs(list[near].start_ms - guestStartMs))) near = i;
    }
    if (near > 0) {
      list[near] = { ...list[near], start_ms: guestStartMs };
      list.sort((a, b) => a.start_ms - b.start_ms);
    }
  }

  const kept = [];
  for (const c of list) {
    const prev = kept.at(-1);
    if (!prev || c.start_ms - prev.start_ms >= MIN_GAP_MS) kept.push(c);
    else if (guestStartMs != null && c.start_ms === guestStartMs && kept.length > 1) kept[kept.length - 1] = c;
  }
  return kept;
}

// "Interview with Erin Fong - Part 2", "Ferry Building history part 3"
const NUMBERED = /\bpart \d+\)?\s*$/i;  // at the end, as GPT writes them (not "Part 1 of the show")

/** Of two usable answers: ten or more chapters, then fewer numbered titles, then less talk in its longest chapter. */
function better(a, b) {
  if (a.enough !== b.enough) return a.enough;
  if (a.numbered !== b.numbered) return a.numbered < b.numbered;
  return a.talkMs < b.talkMs;
}

/**
 * The chapter holding the most talk (its blocks, to the next chapter or the show's
 * end): { start_ms, title, talkMs }. A stretch of music has no lines, so no talk.
 */
export function longestTalk(chapters, blocks, durationMs) {
  let best = null;
  chapters.forEach((c, i) => {
    const end = chapters[i + 1]?.start_ms ?? (durationMs || Infinity);
    const talkMs = blocks.filter(b => b.start_ms >= c.start_ms && b.start_ms < end).length * BLOCK_MS;
    if (!best || talkMs > best.talkMs) best = { start_ms: c.start_ms, title: c.title, talkMs };
  });
  return best;
}

/**
 * Ask GPT-4o-mini for an episode's chapters; a second request when the first answer is
 * unusable (out of range after clean-up, cut off, or not JSON), or leaves MAX_TALK_MS
 * of talk in one chapter (then the second request quotes the answer and names that
 * stretch, and the answer that divides the show better is kept). A thin transcript gets
 * none (chapters: null) and no request. Two unusable answers are a PermanentError; an
 * HTTP failure is thrown as apiError makes it (a 503 can be retried, a 401 can't). Every
 * error thrown carries err.usage, what the answers so far cost.
 */
export async function composeChapters({ episodeId, segments, durationMs, guests = [], guestStartMs = null }, apiKey, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS.chapters } = {}) {
  let promptTokens = 0, replyTokens = 0;
  if (isThinTranscript(segments, durationMs)) return { chapters: null, attempts: 0, promptTokens, replyTokens };
  const blocks = transcriptBlocks(segments);
  const first = chapterMessages({ episodeId, blocks, durationMs, guests, guestStartMs });
  let messages = first;
  let problem = '';
  let best = null;
  let asked = 0;
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      asked = attempt;
      const res = await fetchImpl('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: CHAPTERS_MODEL,
          messages,
          temperature: 0.3,
          max_tokens: CHAPTERS_REPLY_TOKENS,
          response_format: { type: 'json_object' },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw apiError('OpenAI API', res.status, await res.text());
      const data = await res.json();
      promptTokens += data.usage?.prompt_tokens ?? 0;
      replyTokens += data.usage?.completion_tokens ?? 0;
      const choice = data.choices?.[0];
      if (choice?.finish_reason === 'length') {
        problem = 'the reply was cut off';
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(choice?.message?.content ?? '');
      } catch {
        problem = 'the reply was not readable JSON';
        continue;
      }
      const chapters = cleanChapters(parsed?.chapters, { blocks, durationMs, guestStartMs });
      const n = chapters.length;
      // Asked the same way again, GPT gave about the same answer (2026-10-18): quote it and say what was wrong
      const askAgain = content => [...first, { role: 'assistant', content: choice.message.content }, { role: 'user', content }];
      if (n < FLOOR_CHAPTERS || n > MAX_CHAPTERS) {
        problem = `${n} usable chapters, not ${FLOOR_CHAPTERS}–${MAX_CHAPTERS}`;
        messages = askAgain(n > MAX_CHAPTERS
          ? `That gives ${n} chapters, more than ${MAX_CHAPTERS}. Give the whole list again with 12 to 18.`
          : `That gives ${n} usable chapters (they have to be at least 2 minutes apart, none in the last 2 minutes of the show). Give the whole list again with 12 to 18, in every part that has talk.`);
        continue;
      }
      // The better answer: ten or more chapters first, then no numbered titles, then the least talk in one chapter
      const long = longestTalk(chapters, blocks, durationMs);
      const numbered = chapters.filter(c => NUMBERED.test(c.title)).map(c => c.title);
      const candidate = { chapters, enough: n >= MIN_CHAPTERS, numbered: numbered.length, talkMs: long.talkMs };
      if (!best || better(candidate, best)) best = candidate;
      if (!candidate.enough) {
        messages = askAgain(`That gives ${n} usable chapters (they have to be at least 2 minutes apart, none in the last 2 minutes of the show). Give the whole list again with 12 to 18, in every part that has talk.`);
      } else if (numbered.length > 0) {
        // The prompt forbids it, and GPT still did it in 21 of 523 shows (2026-10-18)
        messages = askAgain(`${numbered.map(t => `"${t}"`).join(', ')} number the parts of one conversation. Give the whole list again, with each chapter titled by what is talked about in it.`);
      } else if (long.talkMs >= MAX_TALK_MS) {
        messages = askAgain(`"${long.title}" (${clock(long.start_ms)}) holds ${Math.round(long.talkMs / 60_000)} minutes of talk in one chapter. Give the whole list again, with that stretch divided into chapters too.`);
      } else {
        break;
      }
    }
    if (best) return { chapters: best.chapters, attempts: asked, promptTokens, replyTokens };
    throw new PermanentError(`No chapters: ${problem} (asked twice)`);
  } catch (err) {
    err.usage = { promptTokens, replyTokens };
    throw err;
  }
}

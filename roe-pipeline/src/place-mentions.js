/**
 * Where a transcript names a place (mentionsPlace, also used by places.js and the
 * place scripts), and the quote the map shows for each of an episode's places,
 * which GPT-4o-mini picks from the passages around its mentions.
 * Pure functions are unit-tested; the OpenAI caller is integration-tested via mocks.
 */

import { apiError, TIMEOUT_MS } from './limits.js';

const CONTEXT_BEFORE = 2;
const CONTEXT_AFTER = 2;
const MAX_PASSAGE_CHARS = 6000; // ~1500 tokens

// Words for a kind of place. A shortened name followed by one of these is a
// different place: "Golden Gate" + "Bridge" isn't Golden Gate Park, "Mission"
// + "Street" isn't the Mission District.
const PLACE_KINDS = new Set([
  'bridge', 'street', 'st', 'avenue', 'ave', 'boulevard', 'blvd', 'road', 'way', 'lane', 'drive',
  'park', 'square', 'plaza', 'district', 'tower', 'beach', 'bay', 'station', 'hill', 'heights',
  'valley', 'garden', 'gardens', 'playground', 'field', 'center', 'library', 'school', 'hospital',
  'theater', 'theatre', 'hall', 'building',
]);
// What a shortened name may be followed by and still be the same place ("King St.").
const SAME_KIND = { street: ['street', 'st'], avenue: ['avenue', 'ave'] };
// One-word short names that are everyday words, other cities or common names:
// "Market Street" and "King Street" count only when "Street" (or "St") follows,
// never through "the F Market" or "the king".
const EVERYDAY_WORDS = new Set([
  'market', 'union', 'king', 'main', 'post', 'water', 'church', 'pine', 'bush', 'oak', 'page', 'clay',
  'grove', 'bay', 'beach', 'lake', 'ocean', 'pacific', 'california', 'washington', 'financial', 'design',
  'central', 'diamond', 'front', 'battery', 'mason', 'baker', 'grant', 'taylor', 'howard', 'harrison',
  'jackson', 'franklin', 'lincoln', 'scott', 'pierce', 'jones', 'irving', 'clement', 'bryant', 'cole',
  'fell', 'green', 'mint', 'sunset', 'south', 'north', 'east', 'west', 'stockton', 'sacramento',
  'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
]);
const isEveryday = word => EVERYDAY_WORDS.has(word) || /^\d+(?:st|nd|rd|th)$/.test(word);

/** Lower case, no accents, straight apostrophes, single spaces: how names and lines are compared. */
export function normalizeForMatch(text) {
  return String(text).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
}
const normalize = normalizeForMatch;

/**
 * The forms a place can be named by: its whole name, the name without a
 * trailing district/street/avenue/park/square/plaza ("Dolores" for Dolores
 * Park, with the kind it dropped), and each side of an intersection.
 */
function placeForms(name) {
  const base = normalize(name).trim();
  const forms = [];
  if (base.length >= 3) forms.push({ text: base });
  const m = /^(.*\S)\s+(district|street|avenue|park|square|plaza)$/.exec(base);
  if (m && m[1].length >= 3) forms.push({ text: m[1], kind: m[2], everyday: !m[1].includes(' ') && isEveryday(m[1]) });
  if (base.includes('&')) {
    for (const part of base.split('&')) {
      const p = part.trim();
      if (p.length >= 3) forms.push({ text: p });
    }
  }
  return forms;
}

export function placeMatchVariants(name) {
  return [...new Set(placeForms(name).map(f => f.text))];
}

// Whether `hay` (normalized) names the place in this form, as whole words.
function namesIn(hay, { text, kind, everyday }) {
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])(?:\\s+(\\p{L}+))?`, 'gu');
  for (const hit of hay.matchAll(pattern)) {
    if (!kind) return true;
    const next = hit[1];
    if ((SAME_KIND[kind] || [kind]).includes(next)) return true;
    if (everyday || PLACE_KINDS.has(next)) continue;
    return true;
  }
  return false;
}

/** Whether `text` names the place: see placeForms, PLACE_KINDS and EVERYDAY_WORDS. */
export function mentionsPlace(text, name) {
  const hay = normalize(text);
  return placeForms(name).some(form => namesIn(hay, form));
}

export function findPlacePassages(segments, placeName) {
  if (placeForms(placeName).length === 0) return [];
  const hitIdx = [];
  segments.forEach((s, i) => {
    if (mentionsPlace(s.text || '', placeName)) hitIdx.push(i);
  });
  if (hitIdx.length === 0) return [];

  const windows = [];
  for (const i of hitIdx) {
    const start = Math.max(0, i - CONTEXT_BEFORE);
    const end = Math.min(segments.length - 1, i + CONTEXT_AFTER);
    const last = windows[windows.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      windows.push({ start, end });
    }
  }

  const passages = windows.map(w => ({
    start_ms: segments[w.start].start_ms,
    text: segments.slice(w.start, w.end + 1).map(s => s.text).join(' ').trim(),
  }));

  let total = 0;
  const capped = [];
  for (const p of passages) {
    if (total + p.text.length > MAX_PASSAGE_CHARS && capped.length > 0) break;
    capped.push(p);
    total += p.text.length;
  }
  return capped;
}

export function buildQuotePrompt(placeName, passages) {
  const user = passages.map((p, i) => `[${i + 1}] ${p.text}`).join('\n\n');
  const system =
    `You pick quotes for a map of the places the hosts of the San Francisco radio show ` +
    `"Roll Over Easy" talk about. The excerpts below mention "${placeName}". ` +
    `Respond ONLY with JSON: ` +
    `{"quote": "<the single most representative VERBATIM sentence about ${placeName} from the excerpts>"}. ` +
    `The quote MUST be copied verbatim from an excerpt.`;
  return { system, user };
}

export function parseQuoteResponse(content) {
  const cleaned = String(content).trim()
    .replace(/^```json\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  const obj = JSON.parse(cleaned);
  return typeof obj.quote === 'string' ? obj.quote.slice(0, 600) : '';
}

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const RATE_LIMIT_WAITS_MS = [2_000, 8_000, 20_000];

async function openaiJson(system, user, apiKey) {
  // When OpenAI says "slow down" (429), wait and try again rather than lose
  // the quote: in May hundreds of mentions were left without one this way.
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(OPENAI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0,
        max_tokens: 500,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS.quote),
    });
    if (res.status === 429 && attempt < RATE_LIMIT_WAITS_MS.length) {
      const after = Number(res.headers.get('retry-after')) * 1000;
      await new Promise(r => setTimeout(r, after > 0 && after < 60_000 ? after : RATE_LIMIT_WAITS_MS[attempt]));
      continue;
    }
    if (!res.ok) throw apiError('OpenAI', res.status, await res.text());
    const data = await res.json();
    return data.choices[0].message.content;
  }
}

export async function pickQuote(placeName, passages, apiKey) {
  const { system, user } = buildQuotePrompt(placeName, passages);
  try {
    return parseQuoteResponse(await openaiJson(system, user, apiKey));
  } catch (err) {
    console.warn(`pickQuote retry for "${placeName}" after: ${err.message}`);
    // one retry, then give up (caller leaves analyzed_at so a rerun can retry)
    return parseQuoteResponse(await openaiJson(system, user, apiKey));
  }
}

/**
 * Pick a quote for every place mentioned in one episode and write it to
 * place_mentions, with the start of its passage (the map's link plays from there).
 *
 * @param {D1Database} db
 * @param {string} episodeId
 * @param {Array<{start_ms:number,text:string}>} segments
 * @param {string} openaiApiKey
 * @param {object} [opts]
 * @param {number} [opts.deadline] - epoch ms after which no new GPT call starts;
 *   mentions without a quote keep analyzed_at NULL, so a later run can finish them
 * @param {(message: string) => void} [opts.warn] - notes for the run's warnings
 */
export async function seedPlaceQuotes(db, episodeId, segments, openaiApiKey, { deadline = Infinity, warn = () => {} } = {}) {
  if (!openaiApiKey) {
    console.warn(`[${episodeId}] OPENAI_API_KEY not set — skipping place quotes`);
    return;
  }

  const { results: mentions } = await db
    .prepare(
      `SELECT pm.place_id, pm.episode_id, p.name
       FROM place_mentions pm JOIN places p ON p.id = pm.place_id
       WHERE pm.episode_id = ?`
    )
    .bind(episodeId)
    .all();

  const now = new Date().toISOString();
  let unquoted = 0;

  for (const m of mentions) {
    if (Date.now() > deadline) {
      unquoted++;
      continue;
    }
    const passages = findPlacePassages(segments, m.name);
    let snippet = null;
    let snippetStartMs = null;

    if (passages.length > 0) {
      try {
        snippet = await pickQuote(m.name, passages, openaiApiKey);
        const hit = passages.find(p => snippet && p.text.includes(snippet)) || passages[0];
        snippetStartMs = hit.start_ms;
      } catch (err) {
        console.error(`[${episodeId}] quote failed for "${m.name}": ${err.message}`);
        continue; // leave analyzed_at NULL so a later run retries
      }
    }

    await db
      .prepare(
        `UPDATE place_mentions
         SET snippet = ?, snippet_start_ms = ?, analyzed_at = ?
         WHERE place_id = ? AND episode_id = ?`
      )
      .bind(snippet, snippetStartMs, now, m.place_id, m.episode_id)
      .run();
  }

  if (unquoted > 0) warn(`Ran out of time: ${unquoted} place mention(s) left without a quote`);
  console.log(`[${episodeId}] quotes picked for ${mentions.length - unquoted} of ${mentions.length} places`);
}

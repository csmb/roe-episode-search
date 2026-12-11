/**
 * Split a long transcript line at its word times.
 *
 * Workers AI's whisper-large-v3-turbo sometimes stops breaking lines: 2 of the
 * 20 chunks of 2026-11-19 came back as lowercase, comma-joined lines up to 30 s
 * long. A search hit or a shared clip starts at its line's start, so a 30-second
 * line can start a listener 30 s early. Each line comes with a time for every
 * word, so a line over MAX_LINE_MS is cut into pieces at the best word
 * boundaries: a sentence end first, then a comma, then the longest pause, then
 * the middle.
 */

export const MAX_LINE_MS = 10_000;

// How good a place to cut a word's end is: 2 after . ? !, 1 after , ; :, else 0
function punctuation(word) {
  const last = word.trim().replace(/["'”’)\]]+$/, '').slice(-1);
  if (/[.?!]/.test(last)) return 2;
  return /[,;:]/.test(last) ? 1 : 0;
}

function piece(ws) {
  return {
    start_ms: ws[0].start_ms,
    end_ms: Math.max(ws.at(-1).end_ms, ws[0].start_ms + 1), // never zero-length: cleanSegments drops those
    text: ws.map(x => x.word).join('').trim(),
  };
}

function bisect(ws, maxMs) {
  if (ws.length < 2 || ws.at(-1).end_ms - ws[0].start_ms <= maxMs) return [piece(ws)];
  const middle = (ws[0].start_ms + ws.at(-1).end_ms) / 2;
  let best = 0, bestKey = null;
  for (let i = 0; i < ws.length - 1; i++) {
    const key = [punctuation(ws[i].word), ws[i + 1].start_ms - ws[i].end_ms, -Math.abs(ws[i].end_ms - middle)];
    if (!bestKey || key[0] > bestKey[0] || (key[0] === bestKey[0] && (key[1] > bestKey[1] || (key[1] === bestKey[1] && key[2] > bestKey[2])))) {
      best = i;
      bestKey = key;
    }
  }
  return [...bisect(ws.slice(0, best + 1), maxMs), ...bisect(ws.slice(best + 1), maxMs)];
}

/**
 * @param {{start_ms: number, end_ms: number, text: string}} line
 * @param {Array<{word: string, start_ms: number, end_ms: number}>} words - the line's words in order,
 *   absolute ms, each with the leading space Workers AI gives it
 * @param {number} [maxMs]
 * @returns {Array<{start_ms: number, end_ms: number, text: string}>} the line itself when it is
 *   maxMs or shorter or has fewer than two words; otherwise pieces of at most maxMs where the words allow
 */
export function splitLongLine(line, words, maxMs = MAX_LINE_MS) {
  if (line.end_ms - line.start_ms <= maxMs || !Array.isArray(words) || words.length < 2) return [line];
  return bisect(words, maxMs);
}

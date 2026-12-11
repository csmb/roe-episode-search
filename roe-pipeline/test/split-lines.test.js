import { describe, it, expect } from 'vitest';
import { splitLongLine, MAX_LINE_MS } from '../src/split-lines.js';

const w = (word, s, e) => ({ word, start_ms: s, end_ms: e });
// `n` words of `ms` each from `from`, as Workers AI gives them (" w1", " w2", …); `mark(i)` adds punctuation to word i (1-based)
const run = (n, ms, { from = 0, mark = () => '' } = {}) =>
  Array.from({ length: n }, (_, k) => w(` w${k + 1}${mark(k + 1)}`, from + k * ms, from + (k + 1) * ms));
const lineOf = words => ({ start_ms: words[0].start_ms, end_ms: words.at(-1).end_ms, text: words.map(x => x.word).join('').trim() });
const lastWord = p => p.text.split(' ').at(-1);

describe('splitLongLine', () => {
  it('is 10 s by default', () => {
    expect(MAX_LINE_MS).toBe(10_000);
  });

  it('leaves a line of 10 s or less alone', () => {
    const words = [w(' Good', 0, 3000), w(' morning,', 3000, 6000), w(' everyone.', 6000, 9000)];
    const line = lineOf(words);
    expect(splitLongLine(line, words)).toEqual([line]);
  });

  it('keeps a long line with no word times as it is', () => {
    const line = { start_ms: 0, end_ms: 30_000, text: 'A long line Whisper gave no word times for.' };
    expect(splitLongLine(line, [])).toEqual([line]);
  });

  it('cuts at a sentence end before a comma, and at a comma before a bare pause', () => {
    const words = run(24, 1000, { mark: i => (i === 8 ? ',' : i === 12 ? '.' : '') });
    words[3].end_ms = 3700; // a 300 ms pause after word 4
    const pieces = splitLongLine(lineOf(words), words);
    // The full stop after word 12 is the first cut; words 1–12 are still 12 s, so the comma after word 8
    // cuts them (not the pause after word 4); words 13–24 have neither, so they're cut in the middle.
    expect(pieces.map(lastWord)).toEqual(['w8,', 'w12.', 'w18', 'w24']);
  });

  it('cuts a 30-second run-on line with no full stops into pieces of 10 s or less, in order, losing no words', () => {
    const words = run(60, 500, { mark: i => (i % 5 === 0 ? ',' : '') });
    const pieces = splitLongLine(lineOf(words), words);
    expect(pieces.length).toBeGreaterThan(2);
    for (const p of pieces) expect(p.end_ms - p.start_ms).toBeLessThanOrEqual(10_000);
    for (let i = 1; i < pieces.length; i++) expect(pieces[i].start_ms).toBeGreaterThanOrEqual(pieces[i - 1].end_ms);
    expect(pieces.map(p => p.text).join(' ')).toBe(words.map(x => x.word.trim()).join(' '));
  });

  it('with no punctuation, cuts at the longest pause', () => {
    const words = run(20, 1000);
    words[6].end_ms = 6200; // an 800 ms pause after word 7
    const pieces = splitLongLine(lineOf(words), words);
    expect(pieces[0]).toEqual({ start_ms: 0, end_ms: 6200, text: 'w1 w2 w3 w4 w5 w6 w7' });
  });

  it('keeps the line whole when a word time is missing, not a number, out of order or far outside the line', () => {
    const base = run(24, 1000);
    const line = lineOf(base);
    const broken = [
      base.map((x, i) => (i === 5 ? { ...x, end_ms: NaN } : x)),
      base.map((x, i) => (i === 5 ? { ...x, start_ms: undefined } : x)),
      base.map((x, i) => (i === 5 ? { ...x, start_ms: 20_000, end_ms: 21_000 } : x)),
      base.map((x, i) => (i === 5 ? { ...x, start_ms: 90_000, end_ms: 91_000 } : x)),
      base.map((x, i) => (i === 5 ? { ...x, end_ms: Infinity } : x)),
    ];
    for (const words of broken) expect(splitLongLine(line, words)).toEqual([line]);
  });

  it('keeps the line whole when a word is not text', () => {
    const words = run(24, 1000).map((x, i) => (i === 3 ? { ...x, word: 4 } : x));
    const line = { start_ms: 0, end_ms: 24_000, text: 'A line Workers AI gave a broken word for.' };
    expect(splitLongLine(line, words)).toEqual([line]);
  });

  it('never makes a piece that ends where it starts', () => {
    const words = run(11, 1000, { mark: i => (i === 11 ? '.' : '') });
    words.push(w(' Yeah', 11_000, 11_000)); // a zero-length last word, alone after the full stop
    const pieces = splitLongLine(lineOf(words), words);
    expect(pieces.at(-1).text).toBe('Yeah');
    for (const p of pieces) expect(p.end_ms).toBeGreaterThan(p.start_ms);
  });
});

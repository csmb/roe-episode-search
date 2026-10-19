import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  clock, transcriptBlocks, readStart, cutTitle, chapterMessages, cleanChapters, composeChapters, longestTalk,
  CHAPTERS_SYSTEM_START, TITLE_MAX,
} from '../src/chapters.js';

afterEach(() => { vi.restoreAllMocks(); });

const EP = 'roll-over-easy_2026-10-01_07-30-00';
// A line every 10 seconds: 720 lines for a 2-hour show
const show = (minutes, stepMs = 10_000) => Array.from({ length: (minutes * 60_000) / stepMs },
  (_, i) => ({ start_ms: i * stepMs, end_ms: i * stepMs + stepMs - 500, text: `Line ${i}.` }));
const TWO_HOURS = 120 * 60_000;
const blocks = transcriptBlocks(show(120));
const at = (m, s = 0) => (m * 60 + s) * 1000;

describe('clock', () => {
  it('reads like the site: m:ss, and h:mm:ss past an hour', () => {
    expect(clock(0)).toBe('0:00');
    expect(clock(at(12, 34))).toBe('12:34');
    expect(clock(at(62, 10))).toBe('1:02:10');
  });
});

describe('transcriptBlocks', () => {
  it('groups lines into blocks of about 30 seconds, each starting at its first line', () => {
    expect(blocks).toHaveLength(240);
    expect(blocks.slice(0, 3).map(b => b.start_ms)).toEqual([0, 30_000, 60_000]);
    expect(blocks[0].text).toBe('Line 0. Line 1. Line 2.');
  });

  it('sorts the lines first, and a silence starts a new block at the next line', () => {
    const lines = [
      { start_ms: 20_000, end_ms: 25_000, text: 'b' },
      { start_ms: 0, end_ms: 5_000, text: 'a' },
      { start_ms: 95_000, end_ms: 99_000, text: 'c' },
    ];
    expect(transcriptBlocks(lines)).toEqual([{ start_ms: 0, text: 'a b' }, { start_ms: 95_000, text: 'c' }]);
  });
});

describe('readStart', () => {
  it('reads m:ss, h:mm:ss, minutes past 59, and seconds as a number', () => {
    expect(readStart('12:35')).toBe(at(12, 35));
    expect(readStart('1:02:10')).toBe(at(62, 10));
    expect(readStart('75:10')).toBe(at(75, 10));
    expect(readStart(' 0:00 ')).toBe(0);
    expect(readStart(90)).toBe(90_000);
  });

  it('refuses anything else', () => {
    for (const bad of ['0:61', '1:75:00', 'soon', '', null, undefined, -5, Number.NaN, '12', {}]) {
      expect(readStart(bad)).toBeNull();
    }
  });
});

describe('cutTitle', () => {
  it('trims and collapses spaces', () => {
    expect(cutTitle('  Gratitude   Tower\non Market  ')).toBe('Gratitude Tower on Market');
    expect(cutTitle(42)).toBe('');
  });

  it('cuts a long title at a word, with an ellipsis, within the cap', () => {
    const long = 'The very long story of how the Gratitude Tower came to stand on Market Street near the Ferry Building';
    const cut = cutTitle(long);
    expect(cut.length).toBeLessThanOrEqual(TITLE_MAX);
    expect(cut.endsWith('…')).toBe(true);
    expect(long.startsWith(cut.slice(0, -1))).toBe(true);
    expect(cut.slice(0, -1).endsWith(' ')).toBe(false);
  });
});

describe('chapterMessages', () => {
  it('gives the instructions, the episode facts, the hosts, and the transcript in labelled blocks', () => {
    const [system, user] = chapterMessages({
      episodeId: EP, blocks, durationMs: TWO_HOURS, guests: ['Raina Mast', 'Vanessa Hutchinson-Szekely'], guestStartMs: at(17, 2),
    });
    expect(system.role).toBe('system');
    expect(system.content.startsWith(CHAPTERS_SYSTEM_START)).toBe(true);
    expect(system.content).toContain('12 to 18 chapters');
    expect(system.content).toContain('October 1, 2026');
    expect(system.content).toContain('2:00:00');
    expect(system.content).toContain('Raina Mast, Vanessa Hutchinson-Szekely');
    expect(system.content).toContain('The interview starts at 17:02');
    expect(system.content).toContain('The Early Bird');
    expect(user.content).toContain('[0:00] Line 0. Line 1. Line 2.');
    expect(user.content).toContain('[1:59:30] ');
  });

  it('marks the transcript in 30-minute parts, and asks for chapters in every part with talk, in sentence case', () => {
    const [system, user] = chapterMessages({ episodeId: EP, blocks, durationMs: TWO_HOURS });
    expect(user.content).toContain('=== Part 1 of 4: 0:00–30:00 ===\n[0:00] ');
    expect(user.content).toContain('=== Part 2 of 4: 30:00–1:00:00 ===\n[30:00] ');
    expect(user.content).toContain('=== Part 4 of 4: 1:30:00–2:00:00 ===\n[1:30:00] ');
    expect(system.content).toContain('every part that has talk');
    expect(system.content).toContain('sentence case');
    // No example titles: GPT copied "Gratitude Tower on Market Street" into a 2014 show
    expect(system.content).not.toMatch(/Gratitude|Market Street|Muni|Kat and Cyrus/);
    expect(system.content).toContain('Every name and place in a title is said in the transcript');
    expect(system.content).toContain('Never number the parts of one conversation');
    const [, short] = chapterMessages({ episodeId: EP, blocks: transcriptBlocks(show(50)), durationMs: 50 * 60_000 });
    expect(short.content).toContain('=== Part 2 of 2: 30:00–50:00 ===');
  });

  it('leaves out the guests and the interview when there are none', () => {
    const [system] = chapterMessages({ episodeId: EP, blocks, durationMs: TWO_HOURS });
    expect(system.content).not.toContain('Guests');
    expect(system.content).not.toContain('interview starts');
  });
});

describe('cleanChapters', () => {
  const opts = { blocks, durationMs: TWO_HOURS };

  it('snaps each time to the nearest block start, and sorts', () => {
    const out = cleanChapters([{ start: '30:00', title: 'B' }, { start: '0:00', title: 'A' }, { start: '12:40', title: 'C' }, { start: '12:50', title: 'D' }], opts);
    // 12:40 is nearer 12:30 than 13:00; 12:50 snaps to 13:00, only 30 s after C, so the 2-minute rule drops it
    expect(out.map(c => c.start_ms)).toEqual([0, at(12, 30), at(30)]);
    expect(out.map(c => c.title)).toEqual(['A', 'C', 'B']);
  });

  it('starts the first chapter at 0:00', () => {
    expect(cleanChapters([{ start: '3:00', title: 'Hello' }, { start: '20:00', title: 'Later' }], opts)[0]).toEqual({ start_ms: 0, title: 'Hello' });
  });

  it('drops unreadable times, times at or past the end, and empty titles', () => {
    const out = cleanChapters([
      { start: '0:00', title: 'Start' }, { start: 'soon', title: 'No time' }, { start: '2:00:00', title: 'At the end' },
      { start: '2:30:00', title: 'Past it' }, { start: '40:00', title: '   ' }, null, 'x', { start: '50:00', title: 'Kept' },
    ], opts);
    expect(out.map(c => c.title)).toEqual(['Start', 'Kept']);
  });

  it('drops a chapter that starts in the show\'s last 2 minutes', () => {
    const out = cleanChapters([{ start: '0:00', title: 'Hello' }, { start: '1:50:00', title: 'Goodbye' }, { start: '1:59:28', title: 'End of the show' }], opts);
    expect(out.map(c => c.title)).toEqual(['Hello', 'Goodbye']);
  });

  it('keeps the earlier of two chapters less than 2 minutes apart', () => {
    const out = cleanChapters([{ start: '0:00', title: 'A' }, { start: '10:00', title: 'B' }, { start: '11:30', title: 'C' }, { start: '12:00', title: 'D' }], opts);
    expect(out.map(c => c.title)).toEqual(['A', 'B', 'D']);
  });

  it('moves the chapter nearest the interview onto it exactly, and the interview wins over a neighbour before it', () => {
    const out = cleanChapters(
      [{ start: '0:00', title: 'Hello' }, { start: '15:30', title: 'Calendar' }, { start: '17:00', title: 'Raina and Vanessa' }, { start: '30:00', title: 'Later' }],
      { ...opts, guestStartMs: at(17, 2) },
    );
    expect(out).toEqual([
      { start_ms: 0, title: 'Hello' },
      { start_ms: at(17, 2), title: 'Raina and Vanessa' },
      { start_ms: at(30), title: 'Later' },
    ]);
  });

  it('leaves the chapters alone when none is within 2 minutes of the interview, and never moves the first', () => {
    const list = [{ start: '0:00', title: 'Hello' }, { start: '10:00', title: 'News' }, { start: '25:00', title: 'Later' }];
    expect(cleanChapters(list, { ...opts, guestStartMs: at(17, 2) }).map(c => c.start_ms)).toEqual([0, at(10), at(25)]);
    expect(cleanChapters(list, { ...opts, guestStartMs: at(1) }).map(c => c.start_ms)).toEqual([0, at(10), at(25)]);
  });

  it('gives nothing for a reply that is not a list', () => {
    expect(cleanChapters(undefined, opts)).toEqual([]);
    expect(cleanChapters({ start: '0:00' }, opts)).toEqual([]);
  });
});

describe('longestTalk', () => {
  it('finds the chapter holding the most talk: its 30-second blocks, to the next chapter or the end', () => {
    const chapters = [{ start_ms: 0, title: 'A' }, { start_ms: at(10), title: 'B' }, { start_ms: at(60), title: 'C' }];
    expect(longestTalk(chapters, blocks, TWO_HOURS)).toEqual({ start_ms: at(60), title: 'C', talkMs: at(60) });
    // Music (no lines) doesn't count as talk
    const quiet = transcriptBlocks(show(120).filter(l => l.start_ms < at(70)));
    expect(longestTalk(chapters, quiet, TWO_HOURS)).toEqual({ start_ms: at(10), title: 'B', talkMs: at(50) });
  });
});

describe('composeChapters', () => {
  const every = (n, stepMin) => Array.from({ length: n }, (_, i) => ({ start: clock(at(i * stepMin)), title: `Part ${i + 1} of the show` }));
  const chat = (chapters, { finish = 'stop', content } = {}) => () => Response.json({
    choices: [{ message: { content: content ?? JSON.stringify({ chapters }) }, finish_reason: finish }],
    usage: { prompt_tokens: 27_000, completion_tokens: 500 },
  });
  function stub(...replies) {
    const calls = [];
    const fn = vi.fn(async (url, init) => {
      calls.push({ url: String(url), init, body: JSON.parse(init.body) });
      return replies[Math.min(calls.length - 1, replies.length - 1)]();
    });
    fn.calls = calls;
    return fn;
  }
  const input = { episodeId: EP, segments: show(120), durationMs: TWO_HOURS, guests: ['Heather Knight'], guestStartMs: null };

  it('skips GPT for a thin transcript', async () => {
    const fetchImpl = stub(chat(every(12, 10)));
    expect(await composeChapters({ ...input, segments: show(20) }, 'sk-test', { fetchImpl }))
      .toEqual({ chapters: null, attempts: 0, promptTokens: 0, replyTokens: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('asks GPT-4o-mini once for a good answer, with a time limit', async () => {
    const fetchImpl = stub(chat(every(12, 10)));
    const out = await composeChapters(input, 'sk-test', { fetchImpl });
    expect(out.chapters).toHaveLength(12);
    expect(out.chapters[1]).toEqual({ start_ms: at(10), title: 'Part 2 of the show' });
    expect(out).toMatchObject({ attempts: 1, promptTokens: 27_000, replyTokens: 500 });
    const [call] = fetchImpl.calls;
    expect(call.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(call.init.headers.Authorization).toBe('Bearer sk-test');
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    expect(call.body).toMatchObject({ model: 'gpt-4o-mini', temperature: 0.3, max_tokens: 1200, response_format: { type: 'json_object' } });
    expect(call.body.messages[0].content.startsWith(CHAPTERS_SYSTEM_START)).toBe(true);
  });

  it('asks again when the first answer has too few chapters, is cut off, or is not JSON', async () => {
    for (const first of [chat(every(5, 10)), chat(every(12, 10), { finish: 'length' }), chat(null, { content: '{"chapters": [' })]) {
      const fetchImpl = stub(first, chat(every(12, 10)));
      const out = await composeChapters(input, 'sk-test', { fetchImpl });
      expect(out).toMatchObject({ attempts: 2, promptTokens: 54_000, replyTokens: 1_000 });
      expect(out.chapters).toHaveLength(12);
    }
  });

  it('when an answer has too few or too many usable chapters, the second request quotes it and says how many', async () => {
    const few = stub(chat(every(9, 10)), chat(every(12, 10)));
    expect((await composeChapters(input, 'sk-test', { fetchImpl: few })).chapters).toHaveLength(12);
    const [, , quoted, asked] = few.calls[1].body.messages;
    expect(quoted).toEqual({ role: 'assistant', content: JSON.stringify({ chapters: every(9, 10) }) });
    expect(asked.role).toBe('user');
    expect(asked.content).toContain('That gives 9 usable chapters');
    expect(asked.content).toContain('12 to 18');
    const many = stub(chat(every(25, 4)), chat(every(12, 10)));
    await composeChapters(input, 'sk-test', { fetchImpl: many });
    expect(many.calls[1].body.messages[3].content).toContain('That gives 25 chapters, more than 20');
  });

  it('never keeps fewer than nine chapters: eight twice is no list (the owner\'s floor)', async () => {
    const err = await composeChapters(input, 'sk-test', { fetchImpl: stub(chat(every(8, 10)), chat(every(8, 12))) }).catch(e => e);
    expect(err.permanent).toBe(true);
    expect(err.message).toBe('No chapters: 8 usable chapters, not 9–20 (asked twice)');
  });

  it('keeps a show\'s nine chapters when asking again gives no more: ten is a target, not a floor', async () => {
    const fetchImpl = stub(chat(every(9, 10)), chat(every(9, 12)));
    const out = await composeChapters(input, 'sk-test', { fetchImpl });
    expect(out.attempts).toBe(2);
    expect(out.chapters).toHaveLength(9);
    expect(fetchImpl.calls[1].body.messages[3].content).toContain('That gives 9 usable chapters');
  });

  it('prefers an answer with ten or more chapters to one with fewer, even if its chapters run longer', async () => {
    const fetchImpl = stub(chat(every(9, 12)), chat([...every(10, 5), { start: '1:00:00', title: 'Long stretch' }]));
    expect((await composeChapters(input, 'sk-test', { fetchImpl })).chapters).toHaveLength(11);
  });

  it('asks again when titles number the parts of one conversation, and keeps the answer that doesn\'t', async () => {
    const numbered = () => [...every(9, 10), ...[1, 2, 3].map(i => ({ start: clock(at(90 + i * 6)), title: `Interview with Erin Fong - Part ${i}` }))];
    const fetchImpl = stub(chat(numbered()), chat(every(12, 10)));
    const out = await composeChapters(input, 'sk-test', { fetchImpl });
    expect(out.chapters.some(c => c.title.includes('Erin Fong'))).toBe(false);
    expect(fetchImpl.calls[1].body.messages[3].content).toContain('"Interview with Erin Fong - Part 1", "Interview with Erin Fong - Part 2"');
    expect(fetchImpl.calls[1].body.messages[3].content).toContain('number the parts of one conversation');
    // Numbered again: the first answer is kept rather than nothing
    const again = stub(chat(numbered()), chat(numbered()));
    expect((await composeChapters(input, 'sk-test', { fetchImpl: again })).chapters).toHaveLength(12);
  });

  it('gives up for good after two bad answers, saying why and what they cost', async () => {
    const fetchImpl = stub(chat(every(8, 10)), chat(every(25, 4)));
    const err = await composeChapters(input, 'sk-test', { fetchImpl }).catch(e => e);
    expect(err.permanent).toBe(true);
    expect(err.message).toBe('No chapters: 25 usable chapters, not 9–20 (asked twice)');
    expect(err.usage).toEqual({ promptTokens: 54_000, replyTokens: 1_000 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('leaves an HTTP failure to the caller: a 503 can be retried, a 401 cannot', async () => {
    const busy = await composeChapters(input, 'sk-test', { fetchImpl: stub(() => new Response('overloaded', { status: 503 })) }).catch(e => e);
    expect(busy.status).toBe(503);
    expect(busy.permanent).toBeUndefined();
    expect(busy.usage).toEqual({ promptTokens: 0, replyTokens: 0 });
    const denied = await composeChapters(input, 'sk-test', { fetchImpl: stub(() => new Response('bad key', { status: 401 })) }).catch(e => e);
    expect(denied.permanent).toBe(true);
  });

  // 13 chapters: every 5 minutes for the first hour, then one for the whole second hour
  const lumped = () => [...every(12, 5), { start: '1:00:00', title: 'One long stretch' }];
  const spread = () => every(12, 10);

  it('asks again when one chapter holds 20+ minutes of talk, quoting its answer and naming the stretch', async () => {
    const fetchImpl = stub(chat(lumped()), chat(spread()));
    const out = await composeChapters(input, 'sk-test', { fetchImpl });
    expect(out.attempts).toBe(2);
    expect(out.chapters).toHaveLength(12);
    expect(out.chapters.at(-1).start_ms).toBe(at(110));
    const second = fetchImpl.calls[1].body.messages;
    expect(second).toHaveLength(4);
    expect(second[2]).toEqual({ role: 'assistant', content: JSON.stringify({ chapters: lumped() }) });
    expect(second[3].role).toBe('user');
    expect(second[3].content).toContain('"One long stretch" (1:00:00) holds 60 minutes of talk');
  });

  it('keeps the first answer when the second divides the show no better, or is unusable', async () => {
    for (const second of [chat(lumped()), chat(every(3, 10))]) {
      const fetchImpl = stub(chat(lumped()), second);
      const out = await composeChapters(input, 'sk-test', { fetchImpl });
      expect(out.attempts).toBe(2);
      expect(out.chapters.at(-1)).toEqual({ start_ms: at(60), title: 'One long stretch' });
    }
  });
});

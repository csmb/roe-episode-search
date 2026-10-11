import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  placeMatchVariants,
  findPlacePassages,
  buildQuotePrompt,
  parseQuoteResponse,
  seedPlaceQuotes,
} from '../src/place-mentions.js';

describe('placeMatchVariants', () => {
  it('lowercases and includes the base name', () => {
    expect(placeMatchVariants('Dolores Park')).toContain('dolores park');
  });
  it('splits intersections on &', () => {
    const v = placeMatchVariants('16th Street & Valencia Street');
    expect(v.some(x => x.includes('16th'))).toBe(true);
    expect(v.some(x => x.includes('valencia'))).toBe(true);
  });
  it('drops variants shorter than 3 chars', () => {
    expect(placeMatchVariants('Q').length).toBe(0);
  });
  it('does not mangle "St." name prefixes into junk variants', () => {
    const v = placeMatchVariants('St. Francis Fountain');
    expect(v).toContain('st. francis fountain');
    expect(v.every(x => !x.startsWith('.'))).toBe(true);
  });
});

describe('findPlacePassages', () => {
  const segs = [
    { start_ms: 0, text: 'intro music' },
    { start_ms: 1000, text: 'we went to Dolores Park yesterday' },
    { start_ms: 2000, text: 'it was sunny and packed' },
    { start_ms: 3000, text: 'unrelated chatter' },
    { start_ms: 4000, text: 'totally different topic' },
    { start_ms: 5000, text: 'back to Dolores Park again' },
    { start_ms: 6000, text: 'loved the vibe' },
  ];
  it('returns empty when the place is absent', () => {
    expect(findPlacePassages(segs, 'Ferry Building')).toEqual([]);
  });
  it('returns a context window with start_ms of the first segment in the window', () => {
    const p = findPlacePassages(segs, 'Dolores Park');
    expect(p.length).toBeGreaterThan(0);
    expect(p[0].start_ms).toBe(0); // hit at idx 1, CONTEXT_BEFORE=2 -> clamps to idx 0
    expect(p[0].text).toContain('Dolores Park');
  });
  it('finds no passage for a place the lines only seem to name', () => {
    const lines = [
      { start_ms: 0, text: 'I love San Francisco, and I love the Golden Gate Bridge' },
      { start_ms: 1000, text: 'we shopped at TNT Supermarket' },
      { start_ms: 2000, text: 'It\'s just stuff taken out of context or maybe not.' },
    ];
    expect(findPlacePassages(lines, 'Golden Gate Park')).toEqual([]);
    expect(findPlacePassages(lines, 'Market Street')).toEqual([]);
  });
  it('merges overlapping windows', () => {
    const close = [
      { start_ms: 0, text: 'Dolores Park is great' },
      { start_ms: 1000, text: 'and also' },
      { start_ms: 2000, text: 'Dolores Park again' },
    ];
    expect(findPlacePassages(close, 'Dolores Park')).toHaveLength(1);
  });
});

describe('parseQuoteResponse', () => {
  it('returns the quote, without code fences', () => {
    expect(parseQuoteResponse('```json\n{"quote":"great spot"}\n```')).toBe('great spot');
  });
  it('gives an empty quote when the reply has none', () => {
    expect(parseQuoteResponse('{}')).toBe('');
  });
  it('throws on a reply that is not JSON', () => {
    expect(() => parseQuoteResponse('great spot')).toThrow();
  });
});

describe('buildQuotePrompt', () => {
  it('embeds the place name, numbers the passages and asks for a quote only', () => {
    const { system, user } = buildQuotePrompt('Tartine', [{ text: 'a' }, { text: 'b' }]);
    expect(system).toContain('Tartine');
    expect(system).toContain('"quote"');
    expect(system).not.toMatch(/score|sentiment|positive|negative/i);
    expect(user).toContain('[1] a');
    expect(user).toContain('[2] b');
  });
});

describe('seedPlaceQuotes', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  function makeDb(mentions) {
    const runs = [];
    return {
      runs,
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async run() { runs.push({ sql, args }); },
              async all() {
                if (sql.includes('FROM place_mentions pm') && sql.includes('episode_id = ?')) {
                  return { results: mentions.filter(m => m.episode_id === args[0]) };
                }
                return { results: [] };
              },
            };
          },
        };
      },
    };
  }
  const quoteReply = quote => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ quote }) } }] }) });
  const tartine = { place_id: 7, episode_id: 'ep_2019-01-01_0', name: 'Tartine' };
  const update = db => db.runs.find(r => r.sql.includes('UPDATE place_mentions'));

  it('no-ops without an API key', async () => {
    const db = makeDb([tartine]);
    await seedPlaceQuotes(db, 'ep_2019-01-01_0', [], null);
    expect(db.runs).toHaveLength(0);
  });

  it('writes the quote and the start of its passage, and nothing about sentiment', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValueOnce(quoteReply('we love Tartine so much'));
    // The place has years of history: the old code then also wrote a narrative (a second GPT call)
    const db = makeDb([
      tartine,
      { place_id: 7, episode_id: 'ep_2020-01-01_0', name: 'Tartine' },
      { place_id: 7, episode_id: 'ep_2021-01-01_0', name: 'Tartine' },
    ]);
    const segs = [
      { start_ms: 0, text: 'intro' },
      { start_ms: 1000, text: 'we love Tartine so much' },
      { start_ms: 2000, text: 'best bread' },
    ];
    await seedPlaceQuotes(db, 'ep_2019-01-01_0', segs, 'sk-test');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(fetchSpy.mock.calls[0][1].body).messages[0].content;
    expect(sent).not.toMatch(/score|sentiment/i);
    expect(db.runs).toHaveLength(1);
    expect(update(db).sql).not.toContain('sentiment');
    expect(update(db).args).toEqual(['we love Tartine so much', 0, expect.any(String), 7, 'ep_2019-01-01_0']);
  });

  it('marks a mention done with no quote when no line names the place', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch');
    const db = makeDb([tartine]);
    await seedPlaceQuotes(db, 'ep_2019-01-01_0', [{ start_ms: 0, text: 'no place here' }], 'sk-test');

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(update(db).args).toEqual([null, null, expect.any(String), 7, 'ep_2019-01-01_0']);
  });

  it('stops starting GPT calls once out of time, leaving the rest for a later run', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch');
    const warn = vi.fn();
    const db = makeDb([tartine]);
    await seedPlaceQuotes(db, 'ep_2019-01-01_0', [{ start_ms: 0, text: 'we love Tartine' }], 'sk-test', { deadline: Date.now() - 1, warn });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.runs).toHaveLength(0);   // analyzed_at stays NULL
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 place mention'));
  });

  it('leaves a mention for a later run when GPT fails twice', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 500, text: async () => 'busy' });
    const db = makeDb([tartine]);
    await seedPlaceQuotes(db, 'ep_2019-01-01_0', [{ start_ms: 0, text: 'we love Tartine' }], 'sk-test');
    expect(db.runs).toHaveLength(0);
  });

  it('waits and tries again when OpenAI says slow down, instead of losing the quote', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('slow down', { status: 429 }))
      .mockResolvedValueOnce(quoteReply('we love Tartine'));
    const db = makeDb([tartine]);
    const p = seedPlaceQuotes(db, 'ep_2019-01-01_0', [{ start_ms: 0, text: 'we love Tartine' }], 'sk-test');
    await vi.runAllTimersAsync();
    await p;
    vi.useRealTimers();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(update(db).args).toContain('we love Tartine');
  });
});

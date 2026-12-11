import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EpisodePipeline, MAX_ATTEMPTS, RETRY_DELAYS_MS, STALE_MS } from '../src/pipeline.js';
import { SETTLE_MS } from '../src/parts.js';
import { readXing } from '../src/mp3-frames.js';
import { FakeStorage, makeD1, makeR2, makeAI, makeVectorize, whisperAudio, fakeFetch, id3Tag, concat, FRAME_SEC } from './helpers/fakes.js';

const KEY = 'Roll Over Easy 2026-10-01.mp3';
const ID = 'roll-over-easy_2026-10-01_07-30-00';
const AUDIO_URL = 'https://audio.example/Roll%20Over%20Easy%202026-10-01.mp3';
// Chunks are cut at the first frame at or past six minutes of audio.
const CHUNK_FRAMES = Math.ceil(360 / (576 / 22050));
const CHUNK_SEC = CHUNK_FRAMES * (576 / 22050);
const CHUNK_BYTES = CHUNK_FRAMES * 26;
const T0 = Date.UTC(2026, 9, 1, 17, 0);
const T1 = T0 + SETTLE_MS; // when a run started by an upload at T0 gets going

// Speech everywhere, naming the guest and a place so the summary and places steps keep them
const speech = sec => (sec === 605 ? 'Heather Knight joins us this morning.'
  : sec === 1205 ? 'Then we walked over to Dolores Park.'
  : `Line at ${Math.round(sec)} seconds.`);

function setup({ seconds = 50 * 60, files = null, fetch: fetchOpts = {}, ai: aiOpts = {}, env: envOver = {} } = {}) {
  const storage = new FakeStorage();
  const env = {
    DB: makeD1(),
    AUDIO_BUCKET: makeR2(files ?? { [KEY]: whisperAudio(seconds) }),
    AI: makeAI({ speech, ...aiOpts }),
    VECTORIZE: makeVectorize(),
    OPENAI_API_KEY: 'sk-test',
    R2_PUBLIC_URL: 'https://audio.example',
    ...envOver,
  };
  const fetch = fakeFetch(fetchOpts);
  vi.stubGlobal('fetch', fetch);
  const t = { storage, env, fetch, pipeline: new EpisodePipeline({ storage }, env) };
  t.process = async (opts = {}) => {
    const res = await t.pipeline.fetch(new Request('http://internal/process', { method: 'POST', body: JSON.stringify({ key: KEY, ...opts }) }));
    return { status: res.status, body: await res.json() };
  };
  t.status = async () => (await t.pipeline.fetch(new Request('http://internal/status'))).json();
  t.whisperCalls = () => env.AI.calls;
  // The end of the ten-minute wait after the last upload
  t.settle = async () => {
    const due = t.storage.alarm;
    t.storage.alarm = null;
    if (due > Date.now()) vi.setSystemTime(due);
    await t.pipeline.alarm();
  };
  // An upload, then the wait: the run is under way
  t.start = async (opts = {}) => {
    const res = await t.process(opts);
    await t.settle();
    return res;
  };
  return t;
}

/** Fire alarms the way Cloudflare would, jumping the clock to each one. */
async function drain(t, max = 60) {
  let n = 0;
  while (t.storage.alarm != null && n < max) {
    const due = t.storage.alarm;
    t.storage.alarm = null;
    if (due > Date.now()) vi.setSystemTime(due);
    await t.pipeline.alarm();
    n++;
  }
  return n;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a whole run', () => {
  it('transcribes one chunk per alarm, then publishes the episode complete in one write', async () => {
    const t = setup({ fetch: { places: () => ['Dolores Park'] } });
    expect((await t.process()).body).toEqual({ status: 'waiting', episodeId: ID, until: new Date(T1).toISOString() });
    expect(t.storage.alarm).toBe(T1);
    expect((await t.status()).waitingUntil).toBe(new Date(T1).toISOString());

    // Ten minutes on, one file: it runs as it is
    await t.settle();
    expect(await t.status()).toMatchObject({ status: 'processing', step: 'transcribe', file: KEY, parts: [{ part: 1, key: KEY }] });

    // The first three alarms are the three chunks, one Whisper call each
    for (let i = 1; i <= 3; i++) {
      t.storage.alarm = null;
      await t.pipeline.alarm();
      expect(t.whisperCalls()).toHaveLength(i);
      expect((await t.status()).progress.chunks).toBe(i);
      expect(t.env.DB.rows('SELECT id FROM episodes')).toEqual([]);
    }
    await t.storage.setAlarm(Date.now());
    await drain(t);

    const status = await t.status();
    expect(status.status).toBe('completed');
    expect(status.warnings).toBeUndefined();
    expect(t.storage.alarm).toBeNull();

    const [ep] = t.env.DB.rows('SELECT * FROM episodes');
    expect(ep).toMatchObject({ id: ID, title: 'Stairway Streets!', summary: 'A foggy morning on the stairs.', audio_file: AUDIO_URL, published_at: '2026-10-01' });
    expect(ep.duration_ms).toBeGreaterThan(49 * 60_000);
    const lines = t.env.DB.rows('SELECT COUNT(*) AS n FROM transcript_segments')[0].n;
    expect(lines).toBe(300);
    expect(t.env.DB.rows('SELECT COUNT(*) AS n FROM transcript_fts')[0].n).toBe(300);
    expect(t.env.DB.rows('SELECT guest_name FROM episode_guests')).toEqual([{ guest_name: 'Heather Knight' }]);
    expect(t.env.DB.rows('SELECT COUNT(*) AS n FROM place_mentions')[0].n).toBe(1);
    expect(t.env.VECTORIZE.upserted.length).toBeGreaterThan(0);

    // Chapters, after the interview time and before the places, with the guests D1 has
    const chapters = JSON.parse(ep.chapters);
    expect(chapters).toHaveLength(12);
    expect(chapters[0]).toEqual({ start_ms: 0, title: 'Part 1 of the show' });
    const kinds = t.fetch.calls.filter(c => c.request).map(c => c.kind);
    expect(kinds.indexOf('chapters')).toBeGreaterThan(kinds.indexOf('summary'));
    expect(kinds.indexOf('chapters')).toBeLessThan(kinds.indexOf('places'));
    expect(t.fetch.calls.find(c => c.kind === 'chapters').request.messages[0].content).toContain('Heather Knight');

    // Every outside request had a time limit
    expect(t.fetch.calls.filter(c => !c.hasTimeout)).toEqual([]);
    // All the transcription scratch space is gone; /status keeps its summary
    expect([...t.storage.data.keys()].sort()).toEqual(['completedAt', 'episodeId', 'key', 'parts', 'startedAt', 'status']);
  });

  it('never shows the episode before its summary exists', async () => {
    const t = setup({ fetch: { summaryReply: () => new Response('overloaded', { status: 503 }) } });
    await t.process();
    await drain(t);
    const status = await t.status();
    expect(status).toMatchObject({ status: 'failed', step: 'summary' });
    expect(status.error).toContain('OpenAI API error 503');
    expect(t.fetch.calls.filter(c => c.kind === 'summary')).toHaveLength(MAX_ATTEMPTS);
    expect(t.env.DB.rows('SELECT id FROM episodes')).toEqual([]);
  });

  it('retries a cut-off summary instead of publishing half of it', async () => {
    let n = 0;
    const t = setup({
      fetch: {
        summaryReply: () => (++n === 1
          ? Response.json({ choices: [{ message: { content: '{"title": "Half' }, finish_reason: 'length' }] })
          : Response.json({ choices: [{ message: { content: JSON.stringify({ title: 'Whole!', summary: 'All of it.', guests: [] }) }, finish_reason: 'stop' }] })),
      },
    });
    await t.process();
    await drain(t);
    expect(t.env.DB.rows('SELECT title, summary FROM episodes')).toEqual([{ title: 'Whole!', summary: 'All of it.' }]);
  });

  it('carries on past a soft step that keeps failing, and says so', async () => {
    const t = setup();
    t.env.VECTORIZE.upsert = async () => { throw new Error('Vectorize is down'); };
    await t.process();
    await drain(t);
    const status = await t.status();
    expect(status.status).toBe('completed');
    expect(status.warnings).toEqual([expect.objectContaining({ step: 'embeddings', message: expect.stringContaining('Vectorize is down') })]);
    expect(t.env.DB.rows('SELECT COUNT(*) AS n FROM episodes')[0].n).toBe(1);
  });

  it('refuses an empty transcript without writing anything, and a resume sends nothing again', async () => {
    const t = setup({ ai: { speech: () => null } });
    await t.process();
    await drain(t);
    expect(await t.status()).toMatchObject({ status: 'failed', step: 'transcribe', error: expect.stringContaining('empty') });
    expect(t.env.DB.rows('SELECT id FROM episodes')).toEqual([]);

    const sent = t.whisperCalls().length;
    expect((await t.process()).body).toMatchObject({ status: 'resumed' });
    await drain(t);
    expect(t.whisperCalls()).toHaveLength(sent);
    expect((await t.status()).status).toBe('failed');
  });

  it('notes chapters it could not make as a warning, asking GPT twice, not eight times', async () => {
    const few = () => Response.json({ choices: [{ message: { content: JSON.stringify({ chapters: [{ start: '0:00', title: 'Only one' }] }) }, finish_reason: 'stop' }] });
    const t = setup({ fetch: { chaptersReply: few } });
    await t.process();
    await drain(t);
    const status = await t.status();
    expect(status.status).toBe('completed');
    expect(status.warnings).toEqual([expect.objectContaining({ step: 'chapters', message: 'Skipped: No chapters: 1 usable chapters, not 9–20 (asked twice)' })]);
    expect(t.fetch.calls.filter(c => c.kind === 'chapters')).toHaveLength(2);
    expect(t.env.DB.rows('SELECT chapters FROM episodes')).toEqual([{ chapters: null }]);
    expect(t.env.DB.rows('SELECT detail FROM ingest_log')[0].detail).toContain('Chapters skipped (No chapters');
  });

  it('writes no chapters over a transcript replaced while they were made, and says so', async () => {
    let t;
    t = setup({
      fetch: {
        chaptersReply: call => {
          // A re-seed (process-episode, a merge) lands while GPT is answering
          t.env.DB.sqlite.prepare('DELETE FROM transcript_segments WHERE id = (SELECT MAX(id) FROM transcript_segments)').run();
          const times = [...call.request.messages[1].content.matchAll(/^\[([\d:]+)\]/gm)].map(m => m[1]).filter((_, i) => i % 8 === 0).slice(0, 12);
          return Response.json({ choices: [{ message: { content: JSON.stringify({ chapters: times.map((start, i) => ({ start, title: `Part ${i + 1}` })) }) }, finish_reason: 'stop' }] });
        },
      },
    });
    await t.process();
    await drain(t);
    expect(t.env.DB.rows('SELECT chapters FROM episodes')).toEqual([{ chapters: null }]);
    expect((await t.status()).warnings).toEqual([expect.objectContaining({ step: 'chapters', message: 'Not written: the transcript changed while they were being made' })]);
  });

  it('gives a thin show no chapters and asks GPT nothing for them', async () => {
    const t = setup({ seconds: 30 * 60 }); // 180 lines: under the 200 a summary or chapters need
    await t.process();
    await drain(t);
    expect((await t.status()).status).toBe('completed');
    expect(t.fetch.calls.filter(c => c.kind === 'chapters')).toEqual([]);
    expect(t.env.DB.rows('SELECT chapters FROM episodes')).toEqual([{ chapters: null }]);
  });
});

describe('telling the owner how a run ended', () => {
  const NOTIFY_URL = 'https://ntfy.example/roe-test';
  const outcomes = t => t.env.DB.rows('SELECT key, outcome, detail FROM ingest_log ORDER BY id');
  const notices = t => t.fetch.calls.filter(c => c.kind === 'notify');

  it('logs a clean run as published, and sends the notice when NOTIFY_URL is set', async () => {
    const t = setup({ env: { NOTIFY_URL } });
    await t.process();
    await drain(t);
    expect(outcomes(t)).toEqual([{ key: KEY, outcome: 'published', detail: expect.stringContaining('“Stairway Streets!”') }]);
    expect(outcomes(t)[0].detail).toContain('300 lines');
    expect(notices(t)).toEqual([expect.objectContaining({ url: NOTIFY_URL, title: 'On the site: Roll Over Easy 2026-10-01', body: expect.stringContaining('Stairway Streets!') })]);
  });

  it('sends nothing without NOTIFY_URL', async () => {
    const t = setup();
    await t.process();
    await drain(t);
    expect(outcomes(t).map(r => r.outcome)).toEqual(['published']);
    expect(notices(t)).toEqual([]);
  });

  it('says what went wrong in a published run: a skipped step, or a transcript that stops early', async () => {
    const t = setup({ env: { NOTIFY_URL } });
    t.env.VECTORIZE.upsert = async () => { throw new Error('Vectorize is down'); };
    await t.process();
    await drain(t);
    expect(outcomes(t)).toEqual([{ key: KEY, outcome: 'published with problems', detail: expect.stringContaining('Search index skipped (') }]);
    expect(notices(t)[0].title).toBe('On the site, with problems: Roll Over Easy 2026-10-01');

    const short = setup({ ai: { speech: sec => (sec < 40 * 60 ? `Line at ${Math.round(sec)} seconds.` : null) } });
    await short.process();
    await drain(short);
    const [row] = outcomes(short);
    expect(row.outcome).toBe('published with problems');
    // The last line, at 39:55, runs to 40:05
    expect(row.detail).toMatch(/^No transcript for 40:05–50:00\. The transcript stops at 40\.1 min of the 50\.0 min recording \(80%\)\. “Stairway Streets!” is on the site/);
  });

  it('logs a failed run with its reason', async () => {
    const t = setup({ env: { NOTIFY_URL }, ai: { speech: () => null } });
    await t.process();
    await drain(t);
    expect(outcomes(t)).toEqual([{ key: KEY, outcome: 'failed', detail: expect.stringContaining('came back empty') }]);
    expect(notices(t)[0].title).toBe('Failed: Roll Over Easy 2026-10-01');
  });

  it('logs a run that waits for the owner, with the reason', async () => {
    const P1 = 'Roll Over Easy 2026-10-01 1.mp3';
    const P3 = 'Roll Over Easy 2026-10-01 3.mp3';
    // Two different recordings (identical ones would be a copy, left out)
    const t = setup({ env: { NOTIFY_URL }, files: { [P1]: whisperAudio(10 * 60), [P3]: whisperAudio(10 * 60, { firstFrame: Math.round(20 * 60 / FRAME_SEC) }) } });
    await t.process({ key: P1 });
    await t.process({ key: P3 });
    await drain(t);
    expect(outcomes(t)).toEqual([{ key: P3, outcome: 'waiting', detail: expect.stringContaining('Waiting for part 2') }]);
    expect(notices(t)[0].title).toBe('Waiting for you: Roll Over Easy 2026-10-01');
  });

  it('never lets a failed report undo a finished run', async () => {
    const t = setup();
    t.storage.get = async () => { throw new Error('storage is down'); };
    await expect(t.pipeline.report('published', 'On the site.')).resolves.toBeUndefined();
  });

  it('escapes Slack’s markup in a notice, so a title can’t ping the channel', async () => {
    const t = setup({ env: { NOTIFY_URL: 'https://hooks.slack.com/services/T0/B0/x' } });
    const sent = [];
    vi.stubGlobal('fetch', async (url, init) => { sent.push(JSON.parse(init.body)); return new Response('ok'); });
    await t.pipeline.report('published', '“<!channel> Gratitude & <https://x.example|Tower>” is on the site.');
    expect(sent).toEqual([{ text: '*On the site: Roll Over Easy*\n“&lt;!channel&gt; Gratitude &amp; &lt;https://x.example|Tower&gt;” is on the site.' }]);
  });

  it('files a show already on the site when its wait ends as skipped, not waiting', async () => {
    const t = setup({ env: { NOTIFY_URL } });
    await t.process();
    t.env.DB.sqlite.exec(`INSERT INTO episodes (id, title) VALUES ('${ID}', 'Published meanwhile')`);
    await t.settle();
    expect(outcomes(t)).toEqual([{ key: KEY, outcome: 'skipped', detail: expect.stringContaining('already on the site') }]);
    expect(notices(t)[0].title).toBe('Not run: Roll Over Easy 2026-10-01');
  });
});

describe('cleaning the finished transcript', () => {
  it('drops a loop the per-chunk check misses, reports its stretch as a hole, and fixes misheard names', async () => {
    // Minutes 20-30: Whisper cycling through six lines, too many for the chunk's
    // "same as one of the last four lines" check, so no chunk sees a gap
    const cycle = ['Something to wear.', 'Take the sun.', 'From everything.', 'Oh yeah.', 'Every day.', 'Come on now.'];
    const inLoop = sec => sec >= 1200 && sec < 1800;
    const t = setup({
      ai: {
        speech: sec => (inLoop(sec) ? cycle[Math.round((sec - 5) / 10) % 6]
          : sec === 605 ? 'Our friend soldier joins us.' : `Line at ${Math.round(sec)} seconds.`),
      },
    });
    await t.start();
    await drain(t);
    expect((await t.status()).status).toBe('completed');
    const lines = t.env.DB.rows('SELECT start_ms, text FROM transcript_segments ORDER BY start_ms');
    for (const line of cycle) expect(lines.filter(l => l.text === line)).toHaveLength(1);
    expect(lines.some(l => l.text === 'Our friend Suldrew joins us.')).toBe(true);
    // The dropped stretch is a hole of 5+ minutes, shown on /status
    const [hole] = (await t.status()).holes;
    expect(hole.startMs).toBeLessThanOrEqual(1_265_000);
    expect(hole.endMs).toBeGreaterThanOrEqual(1_795_000);
  });
});

describe('when something goes wrong mid-transcription', () => {
  it('a crash mid-chunk costs only that chunk', async () => {
    let hang = true;
    const t = setup({
      ai: { whisper: call => (hang && call.startSec > CHUNK_SEC - 1 ? new Promise(() => {}) : null) },
    });
    await t.start();
    t.storage.alarm = null;
    await t.pipeline.alarm();              // chunk 1
    t.storage.alarm = null;
    t.pipeline.alarm();                    // chunk 2 hangs until the alarm is killed…
    await vi.waitFor(() => expect(t.whisperCalls()).toHaveLength(2));

    // …and Cloudflare re-runs it in a fresh instance
    hang = false;
    t.pipeline = new EpisodePipeline({ storage: t.storage }, t.env);
    await t.pipeline.alarm();
    await drain(t);

    expect((await t.status()).status).toBe('completed');
    const starts = t.whisperCalls().map(c => Math.round(c.startSec));
    expect(starts.filter(s => s === 0)).toHaveLength(1);   // chunk 1 was never sent again
    expect(t.env.DB.rows('SELECT COUNT(*) AS n FROM transcript_segments')[0].n).toBe(300);
  });

  it('retries a failed request a minute later, then carries on', async () => {
    let failures = 1;
    const t = setup({
      ai: { whisper: call => { if (call.startSec > CHUNK_SEC - 1 && failures-- > 0) throw new Error('3040: Capacity temporarily exceeded, please try again.'); return null; } },
    });
    await t.start();
    t.storage.alarm = null;
    await t.pipeline.alarm();              // chunk 1
    t.storage.alarm = null;
    await t.pipeline.alarm();              // chunk 2 fails
    expect(t.storage.alarm - Date.now()).toBe(RETRY_DELAYS_MS[0]);
    expect(await t.status()).toMatchObject({ status: 'processing', attempt: 1, lastError: expect.stringContaining('3040') });
    await drain(t);
    expect((await t.status()).status).toBe('completed');
  });

  it('gives up after four failures, then resumes from the same chunk when asked', async () => {
    let broken = true;
    const t = setup({
      ai: { whisper: call => { if (broken && call.startSec > CHUNK_SEC - 1) throw new Error('3040: Capacity temporarily exceeded, please try again.'); return null; } },
    });
    await t.start();
    await drain(t);
    expect(await t.status()).toMatchObject({ status: 'failed', step: 'transcribe', error: expect.stringContaining('3040: Capacity temporarily exceeded') });
    expect(t.whisperCalls().filter(c => c.startSec > CHUNK_SEC - 1)).toHaveLength(MAX_ATTEMPTS);
    expect(Date.now() - T1).toBe(RETRY_DELAYS_MS.reduce((a, b) => a + b, 0));

    broken = false;
    expect((await t.process()).body).toEqual({ status: 'resumed', episodeId: ID, step: 'transcribe' });
    await drain(t);
    expect((await t.status()).status).toBe('completed');
    expect(t.whisperCalls().filter(c => c.startSec === 0)).toHaveLength(1);
  });

  it('fails at once on an error a retry cannot fix', async () => {
    const t = setup({ ai: { whisper: () => { throw new Error('3006: Request is too large'); } } });
    await t.process();
    await drain(t);
    expect(await t.status()).toMatchObject({ status: 'failed', error: expect.stringContaining('3006') });
    expect(t.whisperCalls()).toHaveLength(1);
  });

  it('stops after four alarms that each got killed', async () => {
    const t = setup();
    await t.start();
    await t.storage.put({ attempt: MAX_ATTEMPTS, lastError: 'killed' });
    await t.pipeline.alarm();
    expect(await t.status()).toMatchObject({ status: 'failed', error: expect.stringContaining('Gave up after 4 attempts') });
    expect(t.whisperCalls()).toHaveLength(0);
  });

  it('starts the transcript over if the file is replaced mid-run', async () => {
    const t = setup();
    await t.start();
    t.storage.alarm = null;
    await t.pipeline.alarm();              // chunk 1 of the old file
    t.env.AUDIO_BUCKET.replace(KEY, whisperAudio(40 * 60), 'etag-2');
    await drain(t);
    expect(t.whisperCalls().filter(c => c.startSec === 0)).toHaveLength(2);
    expect(t.env.DB.rows('SELECT COUNT(*) AS n FROM transcript_segments')[0].n).toBe(240);
  });

  it('retries a hole across a chunk boundary using the previous chunk read again from R2', async () => {
    // Silence from 150 s before the chunk-1/2 boundary to 200 s after it: too
    // short on either side for that chunk's own check, 5+ minutes in total.
    const quiet = sec => sec > CHUNK_SEC - 150 && sec < CHUNK_SEC + 200;
    const t = setup({ ai: { speech: (sec, { retry }) => (quiet(sec) && !retry ? null : `Line at ${Math.round(sec)} seconds.`) } });
    await t.process();
    await drain(t);

    expect(t.env.AUDIO_BUCKET.reads).toContainEqual({ key: KEY, offset: 0, length: CHUNK_BYTES });
    const recovered = t.env.DB.rows('SELECT COUNT(*) AS n FROM transcript_segments WHERE start_ms BETWEEN ? AND ?',
      Math.round((CHUNK_SEC - 150) * 1000), Math.round((CHUNK_SEC + 200) * 1000))[0].n;
    expect(recovered).toBeGreaterThan(30);
    expect((await t.status()).holes).toBeUndefined();
  });

  it('stops sending retry clips once the alarm has used its time budget', async () => {
    // Five silent minutes inside chunk 2; the first retry clip uses up the budget
    const quiet = sec => sec >= 400 && sec < 700;
    const t = setup({
      seconds: 52 * 60,   // so the last chunk is longer than a retry clip
      ai: {
        speech: (sec, { retry }) => (quiet(sec) && !retry ? null : `Line at ${Math.round(sec)} seconds.`),
        whisper: call => { if (call.retry) vi.setSystemTime(Date.now() + 11 * 60_000); return null; },
      },
    });
    await t.process();
    await drain(t);
    expect((await t.status()).status).toBe('completed');
    expect(t.whisperCalls().filter(c => c.retry)).toHaveLength(1);   // the second clip was never sent
    // The first clip covered 405-585 s; the rest of the hole stays empty
    const late = t.env.DB.rows('SELECT COUNT(*) AS n FROM transcript_segments WHERE start_ms >= 590000 AND start_ms < 700000')[0].n;
    expect(late).toBe(0);
  });
});

describe('POST /process', () => {
  it('ignores a repeated upload while the run is alive', async () => {
    const t = setup();
    await t.start();
    expect((await t.process()).body).toEqual({ status: 'already_processing', episodeId: ID });
    expect((await t.process({ restart: true })).body).toEqual({ status: 'already_processing', episodeId: ID });
    expect((await t.status()).warnings).toBeUndefined();
  });

  it('waits ten minutes after the last upload, and decides at once with force', async () => {
    const t = setup();
    await t.process();
    vi.setSystemTime(T0 + 4 * 60_000);
    await t.process();   // R2 can send the same event twice
    expect(t.storage.alarm).toBe(T0 + 4 * 60_000 + SETTLE_MS);
    expect((await t.process({ force: true })).body).toMatchObject({ status: 'waiting', until: new Date(Date.now()).toISOString() });
    await t.settle();
    expect((await t.status()).status).toBe('processing');
  });

  it('wakes a live run with force, and resumes one silent for an hour', async () => {
    const t = setup();
    await t.start();
    await t.storage.setAlarm(Date.now() + RETRY_DELAYS_MS[2]);
    expect((await t.process({ force: true })).body).toMatchObject({ status: 'resumed' });
    expect(t.storage.alarm).toBe(Date.now());

    vi.setSystemTime(Date.now() + STALE_MS);
    expect((await t.process()).body).toMatchObject({ status: 'resumed', step: 'transcribe' });
  });

  it('starts over on a new file for a failed, unpublished run, and refuses once published', async () => {
    const t = setup({ ai: { whisper: () => { throw new Error('5004: Invalid data type for base64 input: object'); } } });
    await t.start();
    await drain(t);
    expect((await t.status()).status).toBe('failed');

    t.env.AUDIO_BUCKET.replace(KEY, whisperAudio(30 * 60), 'etag-2');
    expect((await t.process()).body).toMatchObject({ status: 'waiting', episodeId: ID });

    await t.storage.put('status', 'failed');
    t.env.DB.sqlite.prepare('INSERT INTO episodes (id, title) VALUES (?, ?)').run(ID, 'Published');
    t.env.AUDIO_BUCKET.replace(KEY, whisperAudio(30 * 60), 'etag-3');
    const res = await t.process();
    expect(res.status).toBe(409);
    expect(res.body.status).toBe('different_file');
  });

  it('says already_exists for a published episode, and restart only works before that', async () => {
    const t = setup();
    t.env.DB.sqlite.prepare('INSERT INTO episodes (id, title) VALUES (?, ?)').run(ID, 'Published');
    expect((await t.process()).body).toEqual({ status: 'already_exists', episodeId: ID });
    expect((await t.process({ restart: true })).status).toBe(409);

    t.env.DB.sqlite.prepare('DELETE FROM episodes').run();
    expect((await t.process({ restart: true })).body).toEqual({ status: 'waiting', episodeId: ID, until: new Date(T0).toISOString() });
  });

  it('re-runs a completed episode that was deleted from D1', async () => {
    const t = setup();
    await t.start();
    await drain(t);
    t.env.DB.sqlite.exec('DELETE FROM episode_guests; DELETE FROM place_mentions; DELETE FROM transcript_segments; DELETE FROM episodes;');
    expect((await t.process()).body).toMatchObject({ status: 'waiting', episodeId: ID });
  });

  it('answers 404 for a file that is not in R2 and 400 for a name it cannot read', async () => {
    const t = setup();
    t.env.AUDIO_BUCKET.objects.delete(KEY);
    expect((await t.process()).status).toBe(404);
    const res = await t.pipeline.fetch(new Request('http://internal/process', { method: 'POST', body: JSON.stringify({ key: 'mystery.mp3' }) }));
    expect(res.status).toBe(400);
  });
});

describe('a show uploaded in parts', () => {
  const P1 = 'Roll Over Easy 2026-10-01 1.mp3';
  const P2 = 'Roll Over Easy 2026-10-01 2.mp3';
  const P3 = 'Roll Over Easy 2026-10-01 3.mp3';
  const JOINED = 'joined/Roll Over Easy 2026-10-01.mp3';
  const frames = sec => Math.round(sec / FRAME_SEC);
  // Recorded like the real ones: an ID3 tag first, and an ID3v1 tag at the end of the last
  const audio = (fromSec, sec) => whisperAudio(sec, { firstFrame: frames(fromSec) });
  const v1Tag = () => concat(new TextEncoder().encode('TAG'), new Uint8Array(125));

  it('joins the parts into one show: one transcript, one audio file', async () => {
    const t = setup({ files: { [P1]: concat(id3Tag(), audio(0, 30 * 60)), [P2]: concat(audio(30 * 60, 25 * 60), v1Tag()) } });
    await t.process({ key: P1 });
    vi.setSystemTime(T0 + 2 * 60_000);
    expect((await t.process({ key: P2 })).body).toMatchObject({ status: 'waiting' });
    expect(t.storage.alarm).toBe(T0 + 2 * 60_000 + SETTLE_MS);

    await t.settle();
    const planned = await t.status();
    expect(planned).toMatchObject({ status: 'processing', step: 'join', file: JOINED, parts: [{ part: 1, key: P1 }, { part: 2, key: P2 }] });
    // Estimated from size and bitrate, as these parts have no Xing header
    expect(planned.parts.map(p => Math.round(p.sec / 60))).toEqual([30, 25]);
    await drain(t);
    expect(await t.status()).toMatchObject({ status: 'completed', file: JOINED });

    // Every Whisper chunk came from the joined file, and the show runs on across the join
    const joined = t.env.AUDIO_BUCKET.objects.get(JOINED).bytes;
    expect(readXing(joined)).toMatchObject({ tag: 'Info', frames: frames(30 * 60) + frames(25 * 60), bytes: joined.length });
    const starts = t.whisperCalls().map(c => Math.round(c.startSec));
    expect(starts).toEqual([0, 360, 720, 1080, 1440, 1800, 2160, 2520, 2880, 3240]);

    const [ep] = t.env.DB.rows('SELECT audio_file, duration_ms FROM episodes');
    expect(ep.audio_file).toBe('https://audio.example/joined/Roll%20Over%20Easy%202026-10-01.mp3');
    expect(Math.round(ep.duration_ms / 60_000)).toBe(55);
    expect(t.env.DB.rows('SELECT COUNT(*) AS n FROM transcript_segments')[0].n).toBe(330);
    expect(t.env.DB.rows("SELECT COUNT(*) AS n FROM transcript_segments WHERE text = 'Line at 3295 seconds.'")[0].n).toBe(1);
    // The parts stay in R2
    expect(t.env.AUDIO_BUCKET.objects.has(P1) && t.env.AUDIO_BUCKET.objects.has(P2)).toBe(true);
  });

  it('waits for a missing part without spending anything, and goes ahead without it when forced', async () => {
    const t = setup({ files: { [P1]: audio(0, 10 * 60), [P3]: audio(10 * 60, 10 * 60) } });
    await t.process({ key: P1 });
    await t.process({ key: P3 });
    await drain(t);
    expect(await t.status()).toMatchObject({ status: 'waiting', missing: [2], problem: expect.stringContaining('Waiting for part 2') });
    expect((await t.status()).waitingUntil).toBeUndefined();
    expect(t.storage.alarm).toBeNull();
    expect(t.fetch.calls).toEqual([]);
    expect(t.env.DB.rows('SELECT id FROM episodes')).toEqual([]);

    // Part 2 came late: a new upload decides again
    t.env.AUDIO_BUCKET.put(P2, audio(10 * 60, 5 * 60));
    // …but say it was never going to come: force goes ahead with parts 1 and 3
    t.env.AUDIO_BUCKET.objects.delete(P2);
    expect((await t.process({ key: P3, force: true })).body).toMatchObject({ status: 'waiting' });
    await drain(t);
    expect(await t.status()).toMatchObject({ status: 'completed', parts: [{ part: 1 }, { part: 3 }] });
    expect(t.env.DB.rows('SELECT COUNT(*) AS n FROM transcript_segments')[0].n).toBe(120);
  });

  it('leaves out a part that is a copy of another, and runs the one file', async () => {
    const bytes = audio(0, 20 * 60);
    const t = setup({ files: { [KEY]: bytes, [P2]: bytes.slice() } });
    await t.process({ key: KEY });
    await t.process({ key: P2 });
    await drain(t);
    const status = await t.status();
    expect(status).toMatchObject({ status: 'completed', file: KEY, ignored: [{ key: P2, reason: `the same file as ${KEY}` }] });
    expect(t.env.AUDIO_BUCKET.uploads).toEqual([]);
    expect(t.env.DB.rows('SELECT COUNT(*) AS n FROM transcript_segments')[0].n).toBe(120);
  });

  it('holds two different files for one part, and parts adding up to more than one show', async () => {
    const t = setup({ files: { [KEY]: audio(0, 10 * 60), [P1]: audio(0, 12 * 60) } });
    await t.process({ key: KEY });
    await t.process({ key: P1 });
    await drain(t);
    expect((await t.status()).problem).toContain(`Two different files are part 1: "${P1}" and "${KEY}"`);
    expect(t.fetch.calls).toEqual([]);

    const long = setup({ files: { [P1]: audio(0, 2 * 3600), [P2]: audio(2 * 3600, 2 * 3600) } });
    await long.process({ key: P1 });
    await long.process({ key: P2 });
    await drain(long);
    expect((await long.status()).problem).toContain('The parts add up to 4.0 hours');
    expect(long.fetch.calls).toEqual([]);
    await long.process({ key: P2, force: true });
    await long.settle();
    expect(await long.status()).toMatchObject({ status: 'processing', step: 'join' });
  });

  it('notes a part that arrives after the run started, and leaves the run alone', async () => {
    const t = setup({ seconds: 20 * 60 });
    await t.start();
    t.env.AUDIO_BUCKET.put(P2, audio(20 * 60, 5 * 60));
    expect((await t.process({ key: P2 })).body).toEqual({ status: 'already_processing', episodeId: ID });
    await drain(t);
    const status = await t.status();
    expect(status).toMatchObject({ status: 'completed', file: KEY });
    expect(status.warnings).toEqual([expect.objectContaining({ step: 'upload', message: expect.stringContaining(`${P2} came after this run started`) })]);
    expect(t.env.DB.rows('SELECT COUNT(*) AS n FROM transcript_segments')[0].n).toBe(120);
  });

  it('refuses a "(1)" copy and a joined file as uploads', async () => {
    const t = setup();
    const post = key => t.pipeline.fetch(new Request('http://internal/process', { method: 'POST', body: JSON.stringify({ key }) }));
    const copy = await post('Roll Over Easy 2026-10-01 (1).mp3');
    expect(copy.status).toBe(422);
    expect(await copy.json()).toMatchObject({ status: 'refused', error: expect.stringContaining('copy') });
    expect((await post(JOINED)).status).toBe(400);
    expect(t.storage.alarm).toBeNull();
  });
});

describe('runs started by the old code', () => {
  it('finishes a run parked at set-audio-url and gives the episode its audio link', async () => {
    const t = setup();
    t.env.DB.sqlite.prepare('INSERT INTO episodes (id, title, summary) VALUES (?, ?, ?)').run(ID, 'Old run', 'Done except audio.');
    await t.storage.put({ status: 'processing', step: 'set-audio-url', key: KEY, episodeId: ID, updatedAt: Date.now() });
    await t.storage.setAlarm(Date.now());
    await drain(t);
    expect((await t.status()).status).toBe('completed');
    expect(t.env.DB.rows('SELECT audio_file FROM episodes')).toEqual([{ audio_file: AUDIO_URL }]);
  });

  it('makes the missing summary for a run that stopped at embeddings, over its half-written row', async () => {
    const t = setup();
    // The old order seeded first: row titled with the raw ID, no summary, no audio
    t.env.DB.sqlite.prepare('INSERT INTO episodes (id, title, duration_ms) VALUES (?, ?, ?)').run(ID, ID, 1000);
    t.env.DB.sqlite.prepare('INSERT INTO transcript_segments (episode_id, start_ms, end_ms, text) VALUES (?, 0, 1000, ?)').run(ID, 'Old line.');
    const segments = Array.from({ length: 300 }, (_, i) => ({ start_ms: i * 10_000, end_ms: i * 10_000 + 9000, text: i === 60 ? 'Heather Knight joins us this morning.' : `Line ${i}.` }));
    await t.storage.put({ status: 'processing', step: 'embeddings', key: KEY, episodeId: ID, updatedAt: Date.now(), 'segments:0': segments, segmentChunks: 1, durationMs: 3_000_000 });
    await t.storage.setAlarm(Date.now());
    await drain(t);
    expect((await t.status()).status).toBe('completed');
    expect(t.env.DB.rows('SELECT title, summary, audio_file FROM episodes')).toEqual([{ title: 'Stairway Streets!', summary: 'A foggy morning on the stairs.', audio_file: AUDIO_URL }]);
    expect(t.env.DB.rows('SELECT COUNT(*) AS n FROM transcript_segments')[0].n).toBe(300);
  });
});

describe('storing segments', () => {
  it('keeps every stored value under the 128 KiB limit, however long the lines', async () => {
    const t = setup();
    const long = Array.from({ length: 6000 }, (_, i) => ({ start_ms: i * 1000, end_ms: i * 1000 + 900, text: `${i} ` + 'x'.repeat(400) }));
    await t.pipeline.storeSegments(long);   // FakeStorage throws on an oversized value
    expect(await t.pipeline.loadSegments()).toEqual(long);

    await t.pipeline.storeSegments(long.slice(0, 10));
    expect(await t.pipeline.loadSegments()).toHaveLength(10);
    expect([...t.storage.data.keys()].filter(k => k.startsWith('segments:'))).toEqual(['segments:0']);
  });
});

describe('embeddings', () => {
  it('fails for good, not four times, when a binding is missing', async () => {
    const { generateEmbeddings } = await import('../src/embeddings.js');
    await expect(generateEmbeddings(undefined, makeVectorize(), 'ep', [], 0)).rejects.toMatchObject({ permanent: true });
  });
});

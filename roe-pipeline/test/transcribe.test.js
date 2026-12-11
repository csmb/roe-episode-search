import { describe, it, expect, vi, afterEach } from 'vitest';
import { transcribeChunk, toBase64, WHISPER_MODEL } from '../src/transcribe.js';
import { SF_VOCAB_PROMPT } from '../src/whisper-prompt.js';
import { isPermanent } from '../src/limits.js';

afterEach(() => { vi.useRealTimers(); });

// A Workers AI binding answering every Whisper request with these segments (Workers AI's shape)
function fakeAI(segments, duration = 600) {
  return { run: vi.fn(async () => ({ transcription_info: { duration }, segments })) };
}
const failingAI = message => ({ run: vi.fn(async () => { throw new Error(message); }) });
const words = (list, from, step) => list.map((word, i) => ({ word: ` ${word}`, start: from + i * step, end: from + (i + 1) * step }));

describe('transcribeChunk', () => {
  it('sends English, the spelling hints and base64 audio to whisper-large-v3-turbo', async () => {
    const ai = fakeAI([]);
    await transcribeChunk(new Uint8Array([1, 2, 3]), ai, 0);
    expect(WHISPER_MODEL).toBe('@cf/openai/whisper-large-v3-turbo');
    expect(ai.run).toHaveBeenCalledTimes(1);
    expect(ai.run).toHaveBeenCalledWith(WHISPER_MODEL, { audio: 'AQID', task: 'transcribe', language: 'en', initial_prompt: SF_VOCAB_PROMPT });
  });

  it('offsets times and drops wrong-language, prompt-echo and subtitle-credit lines', async () => {
    const ai = fakeAI([
      { start: 0, end: 4, text: ' Good morning, San Francisco!' },
      { start: 4, end: 8, text: 'ශ්‍රී ලංකාවේ අද උදෑසන' },
      { start: 8, end: 12, text: 'Tartine, Humphry Slocombe, Bi-Rite, Hamburger Haven, the Ferry Building,' },
      { start: 12, end: 15, text: 'We love Tartine and Bi-Rite.' },
      { start: 15, end: 17, text: " Sous-titrage ST' 501" },
    ]);
    const { segments, duration } = await transcribeChunk(new Uint8Array([1]), ai, 900);
    expect(duration).toBe(600);
    expect(segments).toEqual([
      { start_ms: 900000, end_ms: 904000, text: 'Good morning, San Francisco!' },
      { start_ms: 912000, end_ms: 915000, text: 'We love Tartine and Bi-Rite.' },
    ]);
  });

  it('drops a looping lyric and segments Whisper itself flags as looping', async () => {
    const ai = fakeAI([
      { start: 0, end: 4, text: 'Good morning!' },
      { start: 4, end: 8, text: "It's perfect for me." },
      { start: 8, end: 12, text: 'Sitting on the dock of the bay.' },
      { start: 12, end: 16, text: "It's perfect for me." },
      { start: 16, end: 20, text: "It's perfect for me." },
      { start: 20, end: 24, text: 'the the the the the the the the', compression_ratio: 3.1 },
      { start: 24, end: 28, text: 'Back to the show.' },
    ]);
    const { segments } = await transcribeChunk(new Uint8Array([1]), ai, 0);
    expect(segments.map(s => s.text)).toEqual(['Good morning!', "It's perfect for me.", 'Sitting on the dock of the bay.', 'Back to the show.']);
  });

  it("drops what Whisper invents over silence or music: its own no-speech sign, and a bare https:// address (2026-10-01's 72:00)", async () => {
    const ai = fakeAI([
      { start: 0, end: 4, text: 'Good morning!', no_speech_prob: 0.01, avg_logprob: -0.2 },
      { start: 4, end: 34, text: 'https://www.youtube.com.com', no_speech_prob: 0.2, avg_logprob: -0.5 },
      { start: 34, end: 44, text: 'Thank you for watching.', no_speech_prob: 0.82, avg_logprob: -1.3 },
      { start: 44, end: 48, text: 'Hmm, quiet in here.', no_speech_prob: 0.7, avg_logprob: -0.4 }, // sure of its words: kept
      { start: 48, end: 52, text: 'Go to Yelp.com.', no_speech_prob: 0.1, avg_logprob: -0.3 },
      { start: 52, end: 56, text: "It's www.rollovereasy.org.", no_speech_prob: 0.1, avg_logprob: -0.3 },
    ]);
    const { segments } = await transcribeChunk(new Uint8Array([1]), ai, 0);
    expect(segments.map(s => s.text)).toEqual(['Good morning!', 'Hmm, quiet in here.', 'Go to Yelp.com.', "It's www.rollovereasy.org."]);
  });

  it('splits a run-on segment at its word times (2026-11-19 had 30-second lines)', async () => {
    const list = Array.from({ length: 24 }, (_, i) => `w${i + 1}${i === 11 ? '.' : i % 5 === 4 ? ',' : ''}`);
    const ai = fakeAI([{ start: 0, end: 24, text: ` ${list.join(' ')}`, words: words(list, 0, 1) }]);
    const { segments } = await transcribeChunk(new Uint8Array([1]), ai, 100);
    expect(segments.length).toBeGreaterThan(2);
    expect(segments[0].start_ms).toBe(100000);
    for (const s of segments) expect(s.end_ms - s.start_ms).toBeLessThanOrEqual(10_000);
    expect(segments.map(s => s.text).join(' ')).toBe(list.join(' '));
  });

  it('checks for a repeated lyric on the whole segment, before splitting', async () => {
    const list = ['Yeah.', 'Okay.', 'Yeah.'];
    // 18 s in all, so it splits into three pieces of 6 s
    const ai = fakeAI([{ start: 0, end: 18, text: ' Yeah. Okay. Yeah.', words: words(list, 0, 6) }]);
    const { segments } = await transcribeChunk(new Uint8Array([1]), ai, 0);
    expect(segments).toEqual([
      { start_ms: 0, end_ms: 6000, text: 'Yeah.' },
      { start_ms: 6000, end_ms: 12000, text: 'Okay.' },
      { start_ms: 12000, end_ms: 18000, text: 'Yeah.' },
    ]);
  });

  it('puts a time limit on every request: 5 minutes for a chunk, 90 s for a retry clip', async () => {
    vi.useFakeTimers();
    const ai = { run: vi.fn(() => new Promise(() => {})) };
    const chunk = transcribeChunk(new Uint8Array([1]), ai, 0);
    const chunkFails = expect(chunk).rejects.toThrow(/timed out after 300 s/);
    await vi.advanceTimersByTimeAsync(300_000);
    await chunkFails;
    const clip = transcribeChunk(new Uint8Array([1]), ai, 0, { timeoutMs: 90_000 });
    const clipFails = expect(clip).rejects.toThrow(/timed out after 90 s/);
    await vi.advanceTimersByTimeAsync(90_000);
    await clipFails;
    const timedOut = transcribeChunk(new Uint8Array([1]), ai, 0, { timeoutMs: 10 }).catch(e => e);
    await vi.advanceTimersByTimeAsync(10);
    expect(isPermanent(await timedOut)).toBe(false);
  });

  it('marks errors about the audio or the model as permanent, others as worth retrying', async () => {
    for (const message of ['3006: Request is too large', '5004: Invalid data type for base64 input: object',
      '5028: @cf/openai/whisper-large-v3-turbo was deprecated on 2027-06-01. See the model catalog for alternatives.']) {
      const err = await transcribeChunk(new Uint8Array([1]), failingAI(message), 0).catch(e => e);
      expect(err).toMatchObject({ permanent: true });
      expect(err.message).toContain(message);
    }
    const busy = await transcribeChunk(new Uint8Array([1]), failingAI('3040: Capacity temporarily exceeded, please try again.'), 0).catch(e => e);
    expect(busy.message).toContain('3040');
    expect(isPermanent(busy)).toBe(false);
  });

  it("cuts any Workers AI error to 500 characters, so it fits the run's stored state and the owner's notice", async () => {
    const err = await transcribeChunk(new Uint8Array([1]), failingAI(`3040: Capacity temporarily exceeded. ${'x'.repeat(200_000)}`), 0).catch(e => e);
    expect(err.message.length).toBeLessThanOrEqual(520);
    expect(err.message).toContain('3040');
    expect(isPermanent(err)).toBe(false);
  });

  it('keeps a long segment whole when its word times are missing or malformed', async () => {
    const ai = fakeAI([
      { start: 0, end: 24, text: ' One two three four.', words: [{ word: ' One', start: 0 }, { word: ' two', start: 6, end: 12 }, { word: ' three', start: 12, end: 18 }, { word: ' four.', start: 18, end: 24 }] },
      { start: 24, end: 48, text: ' Five six.', words: [{ word: 5, start: 24, end: 36 }, { word: ' six.', start: 36, end: 48 }] },
    ]);
    const { segments } = await transcribeChunk(new Uint8Array([1]), ai, 0);
    expect(segments).toEqual([
      { start_ms: 0, end_ms: 24000, text: 'One two three four.' },
      { start_ms: 24000, end_ms: 48000, text: 'Five six.' },
    ]);
  });

  it('drops a segment that loops inside itself before splitting it (its pieces would each look fine)', async () => {
    const list = Array(4).fill('and I said no no no').join(' ').split(' ');
    const ai = fakeAI([
      { start: 0, end: 16, text: ` ${list.join(' ')}`, words: words(list, 0, 16 / list.length) },
      { start: 16, end: 18, text: ' Back to the show.' },
    ]);
    const { segments } = await transcribeChunk(new Uint8Array([1]), ai, 0);
    expect(segments.map(s => s.text)).toEqual(['Back to the show.']);
  });

  it('throws, worth retrying, when the answer has no duration', async () => {
    const ai = { run: vi.fn(async () => ({ segments: [{ start: 0, end: 4, text: 'Good morning!' }] })) };
    const err = await transcribeChunk(new Uint8Array([1]), ai, 0).catch(e => e);
    expect(err.message).toMatch(/no duration/);
    expect(isPermanent(err)).toBe(false);
  });
});

describe('toBase64', () => {
  it('matches Buffer for 100 KB of random bytes', () => {
    const bytes = new Uint8Array(100_000);
    for (let i = 0; i < bytes.length; i += 65_536) crypto.getRandomValues(bytes.subarray(i, i + 65_536));
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    expect(toBase64(new Uint8Array([1, 2, 3]))).toBe('AQID');
  });

  it('never builds the whole chunk as one string (a 320 kbps chunk is 14 MB; the Worker has 128 MB)', () => {
    const btoa = vi.spyOn(globalThis, 'btoa');
    try {
      toBase64(new Uint8Array(200_000));
      expect(Math.max(...btoa.mock.calls.map(([text]) => text.length))).toBeLessThanOrEqual(0x8000);
    } finally {
      btoa.mockRestore();
    }
  });
});

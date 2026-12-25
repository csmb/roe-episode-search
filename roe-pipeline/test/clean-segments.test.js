import { describe, it, expect } from 'vitest';
import { applyWordCorrections, cleanSegments, dropRepeatedLines, findLoops, isBareWebAddress, isMostlyNonLatin, isPromptEcho, isSubtitleCredit } from '../src/clean-segments.js';

describe('cleanSegments', () => {
  it('removes zero-duration segments', () => {
    const segments = [
      { start_ms: 0, end_ms: 5000, text: 'Hello' },
      { start_ms: 5000, end_ms: 5000, text: 'Ghost' },
      { start_ms: 5000, end_ms: 10000, text: 'World' },
    ];
    const result = cleanSegments(segments);
    expect(result).toHaveLength(2);
    expect(result.map(s => s.text)).toEqual(['Hello', 'World']);
  });

  it('removes consecutive duplicates', () => {
    const segments = [
      { start_ms: 0, end_ms: 5000, text: 'Hello' },
      { start_ms: 5000, end_ms: 10000, text: 'Hello' },
      { start_ms: 10000, end_ms: 15000, text: 'World' },
    ];
    const result = cleanSegments(segments);
    expect(result).toHaveLength(2);
    expect(result.map(s => s.text)).toEqual(['Hello', 'World']);
  });

  it('removes segments with internal phrase looping', () => {
    // "I think that" repeated 4+ times
    const looped = Array(5).fill('I think that').join(' ');
    const segments = [
      { start_ms: 0, end_ms: 5000, text: 'Normal text here' },
      { start_ms: 5000, end_ms: 10000, text: looped },
      { start_ms: 10000, end_ms: 15000, text: 'More normal text' },
    ];
    const result = cleanSegments(segments);
    expect(result).toHaveLength(2);
    expect(result.map(s => s.text)).toEqual(['Normal text here', 'More normal text']);
  });

  it('removes hallucinated short phrases exceeding threshold', () => {
    // Create 100 segments, 15 of which are "coffee."
    const segments = [];
    for (let i = 0; i < 85; i++) {
      segments.push({ start_ms: i * 1000, end_ms: (i + 1) * 1000, text: `Segment ${i}` });
    }
    for (let i = 85; i < 100; i++) {
      segments.push({ start_ms: i * 1000, end_ms: (i + 1) * 1000, text: 'coffee.' });
    }
    const result = cleanSegments(segments);
    expect(result.every(s => s.text !== 'coffee.')).toBe(true);
  });

  it('preserves non-consecutive duplicates below threshold', () => {
    const segments = [
      { start_ms: 0, end_ms: 5000, text: 'Hello' },
      { start_ms: 5000, end_ms: 10000, text: 'World' },
      { start_ms: 10000, end_ms: 15000, text: 'Hello' },
    ];
    const result = cleanSegments(segments);
    expect(result).toHaveLength(3);
  });

  it('returns empty array for empty input', () => {
    expect(cleanSegments([])).toEqual([]);
  });
});

describe('isMostlyNonLatin', () => {
  it('flags text in another script', () => {
    expect(isMostlyNonLatin('ශ්‍රී ලංකාවේ අද උදෑසන')).toBe(true);
    expect(isMostlyNonLatin('早上好，旧金山')).toBe(true);
  });

  it('keeps English, accented Latin and short or letterless lines', () => {
    expect(isMostlyNonLatin('Good morning, San Francisco!')).toBe(false);
    expect(isMostlyNonLatin('Café au lait at the Ferry Building')).toBe(false);
    expect(isMostlyNonLatin('ok')).toBe(false);
    expect(isMostlyNonLatin('♪ ♪')).toBe(false);
  });
});

describe('isPromptEcho', () => {
  it('flags a line that is mostly the spelling-hint list', () => {
    expect(isPromptEcho('Tartine, Humphry Slocombe, Bi-Rite, Hamburger Haven, the Ferry Building,')).toBe(true);
  });

  it('keeps ordinary speech that names a few of the same places', () => {
    expect(isPromptEcho('We walked past Tartine and Bi-Rite on the way to Dolores Park.')).toBe(false);
    expect(isPromptEcho('Coffee, eggs, toast, and a little jam.')).toBe(false);
  });

  it('flags a line that is nothing but an http(s):// address, which no one says aloud', () => {
    expect(isBareWebAddress('https://www.youtube.com.com')).toBe(true);
    expect(isBareWebAddress(' https://www.youtube.com.com. ')).toBe(true);
    expect(isBareWebAddress('http://example.com/watch?v=abc')).toBe(true);
  });

  it('keeps addresses people do say, and speech around an address (lines from D1)', () => {
    for (const text of ['Yelp.com.', 'www.rollovereasy.org.', 'www.sfbrewersguild.com', 'So go to dftsf.com.',
      "i think it's a capital i curl dash capital i w https backslash backslash www.whitehouse.gov", 'tell you about HTTP', '']) {
      expect(isBareWebAddress(text)).toBe(false);
    }
  });
});

describe('isSubtitleCredit', () => {
  it('catches the credits Whisper invents over music', () => {
    for (const t of ["Sous-titrage ST' 501", "Sous-titres réalisés par la communauté d'Amara.org",
      'Subtitles by the Amara.org community', 'Untertitel im Auftrag des ZDF, 2017']) expect(isSubtitleCredit(t)).toBe(true);
  });

  it('keeps real talk about subtitles', () => {
    for (const t of ["So I've got subtitles for that.", 'Do you watch with subtitles on?']) expect(isSubtitleCredit(t)).toBe(false);
  });
});

describe('cleanSegments wrong-language, prompt-echo and web-address lines', () => {
  it('drops them and keeps the rest', () => {
    const result = cleanSegments([
      { start_ms: 0, end_ms: 4000, text: 'Good morning, San Francisco!' },
      { start_ms: 4000, end_ms: 8000, text: 'ශ්‍රී ලංකාවේ අද උදෑසන' },
      { start_ms: 8000, end_ms: 12000, text: 'Muni, BART, Caltrain, the N-Judah, SoMa, the Tenderloin,' },
      { start_ms: 12000, end_ms: 16000, text: 'Café au lait at the Ferry Building.' },
      { start_ms: 16000, end_ms: 46000, text: 'https://www.youtube.com.com' },
    ]);
    expect(result.map(s => s.text)).toEqual(['Good morning, San Francisco!', 'Café au lait at the Ferry Building.']);
  });

  it("drops a subtitle credit (2026-11-19 at 0:30, Workers AI)", () => {
    const result = cleanSegments([
      { start_ms: 0, end_ms: 2000, text: "Sous-titrage ST' 501" },
      { start_ms: 2000, end_ms: 4000, text: 'Good morning!' },
    ]);
    expect(result.map(s => s.text)).toEqual(['Good morning!']);
  });
});

describe('dropRepeatedLines', () => {
  const line = (i, text) => ({ start_ms: i * 1000, end_ms: i * 1000 + 900, text });

  it('drops every copy of a long line repeated more than 20 times', () => {
    const lyric = 'Sitting on the dock of the bay, watching';
    const segs = [line(0, 'Good morning, San Francisco!')];
    for (let i = 1; i <= 21; i++) segs.push(line(i * 2, lyric), line(i * 2 + 1, `Something new number ${i}`));
    const kept = dropRepeatedLines(segs);
    expect(kept.some(s => s.text === lyric)).toBe(false);
    expect(kept).toHaveLength(22);
  });

  it('keeps short lines and lines repeated 20 times or fewer, as the old D1 rule did', () => {
    const segs = [];
    for (let i = 0; i < 30; i++) segs.push(line(i * 2, 'Thank you so much.'));   // 18 characters
    for (let i = 0; i < 20; i++) segs.push(line(100 + i, 'We will be right back after this.'));
    expect(dropRepeatedLines(segs)).toHaveLength(50);
  });
});

describe('findLoops', () => {
  // Lines every `step` seconds from `startSec`, taking their text from `text(i)`
  const lines = (count, text, { startSec = 0, step = 3 } = {}) => Array.from({ length: count }, (_, i) => ({
    start_ms: (startSec + i * step) * 1000, end_ms: (startSec + i * step + step - 0.5) * 1000, text: text(i),
  }));
  const talk = (count, opts) => lines(count, i => `Talk line number ${i} about the fog.`, opts);

  it('drops a loop of two lines taking turns, keeping the first copy of each', () => {
    const loop = lines(300, i => (i % 2 ? 'Something to wear.' : "I'm going to take the sun from everything."), { startSec: 600 });
    const { segments, loops } = findLoops([...talk(200), ...loop, ...talk(50, { startSec: 1600 })]);
    expect(loops).toEqual([expect.objectContaining({ removed: 298, top: expect.any(String) })]);
    expect(loops[0].startMs).toBeLessThanOrEqual(600_000);
    expect(loops[0].endMs).toBeGreaterThanOrEqual(1_496_000);
    expect(segments.filter(s => s.text === 'Something to wear.')).toHaveLength(1);
    expect(segments).toHaveLength(252);
  });

  it('leaves natural talk alone: a "yeah" every half minute for two hours', () => {
    const show = lines(2400, i => (i % 10 === 0 ? 'Yeah.' : `Line ${i} of a real conversation.`));
    expect(findLoops(show).loops).toEqual([]);
  });

  it('leaves a short dense exchange or a chorus alone', () => {
    // As on 10/24/2019: 38 quick repeats (a loop needs 50)
    const game = lines(40, i => (i % 2 ? 'Yep.' : 'Nope.'), { startSec: 900, step: 2 });
    const chorus = lines(40, i => ['Clap your hands now.', 'Stomp your feet.', 'Here we go.', 'One more time.'][i % 4], { startSec: 1200 });
    const { segments, loops } = findLoops([...talk(200), ...game, ...chorus]);
    expect(loops).toEqual([]);
    expect(segments).toHaveLength(280);
  });

  it('does not join two dense passages across a silence into one loop', () => {
    const a = lines(34, i => (i % 2 ? 'Yep.' : 'Nope.'), { startSec: 600, step: 2 });
    const b = lines(34, i => (i % 2 ? 'Clap.' : 'Stomp.'), { startSec: 900, step: 2 });
    expect(findLoops([...talk(100), ...a, ...b]).loops).toEqual([]);
  });

  it('dates the loop from the first copy of the looping line', () => {
    const loop = lines(120, () => 'Good vibrations.', { startSec: 1440 });
    const { loops } = findLoops([...talk(480), ...loop]);
    expect(loops).toEqual([{ startMs: 1_440_000, endMs: 1_799_500, removed: 119, top: 'Good vibrations.' }]);
  });
});

describe('applyWordCorrections', () => {
  it('spells Suldrew and Bay to Breakers the way the show does (lines from the 2014-2026 transcripts)', () => {
    expect(applyWordCorrections('Hey, Soul Drew.')).toBe('Hey, Suldrew.');
    expect(applyWordCorrections('Do we give Sol Drew his flowers yet')).toBe('Do we give Suldrew his flowers yet');
    expect(applyWordCorrections('Still hello to Soldru.')).toBe('Still hello to Suldrew.');
    expect(applyWordCorrections("Soldrew's daily drawing")).toBe("Suldrew's daily drawing");
    expect(applyWordCorrections('Good morning, Soldier.')).toBe('Good morning, Suldrew.');
    expect(applyWordCorrections('the excitement around Beta Breakers')).toBe('the excitement around Bay to Breakers');
    expect(applyWordCorrections('Oh, a Beta Breaker shirt, too.')).toBe('Oh, a Bay to Breakers shirt, too.');
    expect(applyWordCorrections('the only beta-breakers one we have')).toBe('the only Bay to Breakers one we have');
    expect(applyWordCorrections('chalico phoenix thank you both so very much boom')).toBe('Shalico phoenix thank you both so very much boom');
    expect(applyWordCorrections('so i you know chaleco walked')).toBe('so i you know Shalico walked');
  });

  it('leaves real words and already-right spellings alone, and changes nothing a second time', () => {
    for (const text of ["It sold Drew's hints last night", '193 soldiers, women and children', 'Suldrew at Bay to Breakers', 'the soldering iron',
      "i've not been to toy soldier", 'the Toy Soldier espresso machine', 'after Soldier Boy', 'are those soldier boys',
      'Shout out to Shalico and Phoenix.']) {
      expect(applyWordCorrections(text)).toBe(text);
    }
    // The real word after foot, buffalo, unknown and tin (2020-06-04's James Baldwin clip had "a foot soldier" ×4)
    for (const text of ['will ever become a foot soldier with us?', 'Buffalo Soldier, dreadlock Rasta', 'the Tomb of the Unknown Soldier',
      'a tin soldier', 'a foot  soldier']) {
      expect(applyWordCorrections(text)).toBe(text);
    }
    const once = applyWordCorrections('Soul Drew ran Beta Breakers');
    expect(once).toBe('Suldrew ran Bay to Breakers');
    expect(applyWordCorrections(once)).toBe(once);
  });

  it('spells B. Hutch, the artist Lisa sends in, the way the show does (lines from the 2020-2026 transcripts)', () => {
    expect(applyWordCorrections('b hutch conjuring a hotel chelsea balcony')).toBe('B. Hutch conjuring a hotel chelsea balcony');
    expect(applyWordCorrections('So hello goes out to Lisa and B Hutch.')).toBe('So hello goes out to Lisa and B. Hutch.');
    expect(applyWordCorrections("B-Hutch's birthday")).toBe("B. Hutch's birthday");
    expect(applyWordCorrections('a B.Hutch painting')).toBe('a B. Hutch painting');
    expect(applyWordCorrections('Bee Hutch artwork')).toBe('B. Hutch artwork');
    expect(applyWordCorrections('Be hutch paints peace')).toBe('B. Hutch paints peace');
    expect(applyWordCorrections('some Beehutch, some Behutch')).toBe('some B. Hutch, some B. Hutch');
    expect(applyWordCorrections("luxuriating in Bea Hutch's final,")).toBe("luxuriating in B. Hutch's final,");
    expect(applyWordCorrections("Details from Brie Hutch's What We Saw")).toBe("Details from B. Hutch's What We Saw");
  });

  it('leaves B. Hutch, other Hutches and the furniture alone', () => {
    for (const text of ['Lisa and B. Hutch', 'Ella Hill Hutch, Unity Center.', 'we have a hutch that takes up', 'Bobby Hutcherson',
      "B Hutch and Abby Hutch's mom", 'Be hutched. I like it.', 'Club hutch', 'a bxhutch']) {
      const once = applyWordCorrections(text);
      expect(once).toBe(text.replace(/^B Hutch/, 'B. Hutch'));
      expect(applyWordCorrections(once)).toBe(once);
    }
  });

  it('spells the show Roll Over Easy, two words (lines from the 2014-2026 transcripts)', () => {
    expect(applyWordCorrections('Merry birthday, Rollover Easy.')).toBe('Merry birthday, Roll Over Easy.');
    expect(applyWordCorrections("you're listening to rollover easy on bff.fm")).toBe("you're listening to Roll Over Easy on bff.fm");
    expect(applyWordCorrections('Adrian Spinelli, Rollover Easy contributor')).toBe('Adrian Spinelli, Roll Over Easy contributor');
    expect(applyWordCorrections("Rollover Easy's shirt")).toBe("Roll Over Easy's shirt");
    expect(applyWordCorrections('rollover easy at Hamburger Haven')).toBe('Roll Over Easy at Hamburger Haven');
    expect(applyWordCorrections('Rollover Easy. Organic coffee')).toBe('Roll Over Easy. Organic coffee');
    expect(applyWordCorrections('another week to buy a rollover-easy mug.')).toBe('another week to buy a Roll Over Easy mug.');
    expect(applyWordCorrections('rollover-easy-specific thing.')).toBe('Roll Over Easy-specific thing.');
    expect(applyWordCorrections('Happy 13th birthday, Rollover Easy!')).toBe('Happy 13th birthday, Roll Over Easy!');
    expect(applyWordCorrections("Roll-over Easy's birthday")).toBe("Roll Over Easy's birthday");
  });

  it('leaves the web address, the email, other rollovers and Roll Over Easy alone', () => {
    for (const text of ['www.rollovereasy.org.', 'you hit rollovereasy.org', 'Tweet in at RollOverEasy.', 'We never got rollovereasy.com.',
      'write rollovereasy@gmail.com', 'i guess it is rollover easy.org is one', 'but now rollover easy dot org yeah',
      'or rollover easy at gmail.com i think', 'rollover easy @gmail', 'an IRA rollover', 'And this is Roll Over Easy on BFF.fm.',
      'the archive at bff.fm slash shows slash rollover easy', 'iTunes.com slash Steve Jobs backslash Rollover Easy.', 'bff.fm/rollover easy',
      "that's the only way to search posts hashtag rollover easy oh", '#rollover easy',
      // the Mastodon handle, rollovereasy@sfba.social (2023-2024)
      'And Mastodon, we are Rollover Easy at sfba.social.', 'We are Rollover Easy at SFBA Social.', "We're rollover easy at S-F-E-A dot social.",
      "it and again we're rollover easy at mastodon.social on twitter", 'bff.fm/shows/rollover-easy', 'rollover-easy.org', 'roll-over easy.org',
      'a rollover on the freeway', 'roll over, easy now']) {
      expect(applyWordCorrections(text)).toBe(text);
    }
  });
});

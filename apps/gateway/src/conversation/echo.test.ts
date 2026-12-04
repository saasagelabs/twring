import { describe, expect, it } from 'vitest';

import {
  ECHO_LOOKAHEAD_MS,
  ECHO_LOOKBACK_MS,
  audibleText,
  echoPrefixLength,
  echoWindow,
  echoWords,
  isEcho,
  judgeCommit,
  judgeTail,
  newWords,
} from './echo';

const window = echoWindow(['It’s sunny in Paris today, around twenty degrees.']);

describe('echo normalisation', () => {
  it('splits lowercase letter/number runs, Unicode-aware, contractions expanded', () => {
    expect(echoWords("It's 20°C in Zürich, isn’t it?")).toEqual([
      'it',
      'is',
      'twenty',
      'c',
      'in',
      'zürich',
      'is',
      'not',
      'it',
    ]);
  });

  it('numbers 0–99 become words; larger ones stay digits', () => {
    expect(echoWords('0 4 13 20 21 99 100')).toEqual([
      'zero',
      'four',
      'thirteen',
      'twenty',
      'twenty',
      'one',
      'ninety',
      'nine',
      '100',
    ]);
    expect(echoWords('4pm')).toEqual(['four', 'pm']);
  });

  it('ok/okay, a.m./p.m., percent, hyphens and contractions match either way', () => {
    const same = (a: string, b: string) => expect(echoWords(a)).toEqual(echoWords(b));
    same('OK', 'okay');
    same('at 3 p.m.', 'at three pm');
    same('9 a.m.', 'nine am');
    same('20%', 'twenty percent');
    same('e-mail', 'email');
    same('follow-up', 'follow up');
    same('twenty-one', 'twenty one');
    same("don't", 'do not');
    same('I’m', 'i am');
    same("you're", 'you are');
    same("can't", 'can not');
    same('cannot', 'can not');
    same("won't", 'will not');
  });
});

describe('echo judging', () => {
  it('an empty or wordless tail is echo', () => {
    expect(isEcho('', window)).toBe(true);
    expect(isEcho(' ... ', window)).toBe(true);
  });

  it('a tail is echo only when every word is in the window', () => {
    expect(isEcho('Paris', window)).toBe(true);
    expect(isEcho('its sunny', window)).toBe(false); // "its" is not "it is"
    expect(isEcho('it is sunny', window)).toBe(true);
    expect(isEcho('stop', window)).toBe(false);
    expect(isEcho('sunny stop', window)).toBe(false);
    expect(isEcho('in Paris today wait', window)).toBe(false);
  });

  it('three or more words also need 60% of their pairs in the window', () => {
    expect(isEcho('sunny in Paris today', window)).toBe(true);
    expect(isEcho('today Paris sunny', window)).toBe(false); // same words, not the agent's order
    expect(judgeTail(['sunny', 'in', 'paris'], window)).toEqual({
      echo: true,
      words: 3,
      overlap: 1,
    });
  });

  it('pairs never span two separate stretches of speech', () => {
    const two = echoWindow(['Hello there', 'friend of mine']);
    expect(isEcho('there friend of', two)).toBe(false); // 1/2 pairs
    expect(isEcho('friend of mine', two)).toBe(true);
  });

  it('only words new since the previous partial are judged', () => {
    expect(newWords(undefined, ['a', 'b'])).toEqual(['a', 'b']);
    expect(newWords(['a'], ['a', 'b', 'c'])).toEqual(['b', 'c']);
    expect(newWords(['a', 'b'], ['a', 'b'])).toEqual([]);
    expect(newWords(['a', 'x'], ['a', 'b'])).toEqual(['a', 'b']); // revised: judged whole
    expect(newWords(['a', 'b'], ['a'])).toEqual(['a']);
  });

  it('a commit is echo only if the leading run in the agent’s order covers all of it', () => {
    expect(echoPrefixLength(echoWords('sunny in Paris'), window)).toBe(3);
    expect(echoPrefixLength(echoWords('sunny Paris today'), window)).toBe(3); // STT dropped "in"
    expect(echoPrefixLength(echoWords('sunny in Paris stop'), window)).toBe(3);
    expect(echoPrefixLength(echoWords('stop sunny in Paris'), window)).toBe(0);
    expect(echoPrefixLength(echoWords('twenty degrees sunny'), window)).toBe(2); // not in order
  });
});

describe('audible window', () => {
  // One-letter words: expanding to word boundaries adds at most one character at each end.
  const text = 'x.'.repeat(500);
  const near = (actual: number, expected: number) => {
    expect(actual).toBeGreaterThanOrEqual(expected);
    expect(actual).toBeLessThanOrEqual(expected + 2);
  };
  it('at the default rate: 4 s back, 1 s ahead, widened by 15% of the position', () => {
    // 14 chars/s: at 10 s, position 140, back 56, ahead 14, slack 21 → chars 63 to 175.
    near(audibleText(text, 10_000).length, 175 - 63);
    near(audibleText(text, 0).length, (ECHO_LOOKAHEAD_MS / 1000) * 14);
    expect(ECHO_LOOKBACK_MS).toBe(4000);
  });

  it('uses the real rate once the total audio length is known', () => {
    // 1000 chars over 10 s: at 5 s, position 500, back 400, ahead 100, slack 75 → 25 to 675.
    near(audibleText(text, 5000, 10_000).length, 675 - 25);
  });

  it('expands to whole words and never passes the end', () => {
    expect(audibleText('Hello wonderful world', 0)).toBe('Hello wonderful');
    expect(audibleText('Hi there.', 60_000)).toBe('Hi there.');
    expect(audibleText('', 1000)).toBe('');
  });
});

// Verifier attack pass, updated to the audible-window rule (ADR-015). These pin behaviour so the
// trade-offs are visible; a test here failing after a change means that trade-off moved.
describe('echo rejection limits (verifier)', () => {
  const INTERRUPTIONS = [
    'stop',
    'wait',
    'no',
    'yes',
    'okay',
    'ok',
    'hold on',
    'hang on',
    'wait wait',
    'no no',
    'stop please',
    'excuse me',
    'sorry',
    'actually',
    'hey',
    'one sec',
    'never mind',
    'thats enough',
    'hello',
    'what',
    'go back',
    'repeat that',
    'no stop',
    'wait what',
    'stop stop',
  ];
  const swallowed = (text: string, playedMs: number) => {
    const w = echoWindow([audibleText(text, playedMs)]);
    return INTERRUPTIONS.filter((i) => isEcho(i, w));
  };
  const story =
    'Once upon a time there was a little fox who lived at the edge of the forest. Every morning ' +
    'she would wait by the river and watch the boats go by. One day an old man stopped his boat ' +
    'and said, hey, do you want to come with me? No, said the fox, I can’t leave my home. But the ' +
    'man said okay, then I will come back tomorrow, and if you say yes, we will go together. So ' +
    'the next day the fox was ready. She said yes, and they sailed down the river, past towns ' +
    'and hills, until they reached the sea. Hold on, said the man, look at that. Right in front ' +
    'of them, a whale jumped out of the water. Wow, said the fox. That was the best day of her ' +
    'life, and she never forgot it. Now, what else would you like to hear? I could tell you ' +
    'another story, or stop here if you are tired.';

  it('a short factual answer swallows none of 25 common short interruptions', () => {
    expect(
      swallowed(
        'Sure. It’s sunny in Paris today, around twenty degrees, with a light breeze.',
        2000,
      ),
    ).toEqual([]);
  });

  it('a long answer swallows only interruptions that are words audible right now', () => {
    // Was: over half of them, anywhere in the story. Now only the window around playout counts.
    expect(swallowed(story, 1000)).toEqual([]);
    expect(swallowed(story, 12_000)).toEqual(['wait', 'wait wait', 'hey']); // "…wait by the river…hey…"
    expect(swallowed(story, 16_000)).toEqual(['no', 'no no', 'hey']);
  });

  it('a caller repeating the words the agent is saying right now is echo', () => {
    const w = echoWindow(['Would you like the red one or the blue one?']);
    expect(isEcho('blue', w)).toBe(true);
    expect(isEcho('the blue one', w)).toBe(true);
    // Was echo (2/3 pairs). Now "please" is not the agent's word: real.
    expect(isEcho('the blue one please', w)).toBe(false);
    const time = echoWindow(['Shall I book it for tomorrow at 4 pm?']);
    expect(isEcho('tomorrow at four p.m.', time)).toBe(true); // a read-back while it plays
  });

  it('a caller word appended to an echo run is heard', () => {
    const w = echoWindow(['Option one is the red one. Option two is the blue one.']);
    // Was echo until the caller said "stop" four times. Now the new word is judged on its own.
    expect(isEcho('option one is stop', w)).toBe(false);
    expect(
      judgeTail(newWords(echoWords('option one is'), echoWords('option one is stop')), w),
    ).toMatchObject({ echo: false, words: 1 });
    expect(echoPrefixLength(echoWords('option one is the red one stop'), w)).toBe(6); // of 7
  });

  it('echo misheard by one word: a false barge-in under four words (known limit), echo from four', () => {
    const w = echoWindow(['It’s sunny in Paris today, around twenty degrees.']);
    expect(isEcho('it is sonny', w)).toBe(false);
    expect(isEcho('sunny in parish', w)).toBe(false);
    // Issue 80: one misheard word in four or more is still echo.
    expect(isEcho('it is sunny in parish today around twenty', w)).toBe(true);
  });

  it('TTS text and STT text formats are normalised: numbers, OK/okay, contractions', () => {
    const digits = echoWindow(['It will be around 20 degrees at 3 pm.']);
    expect(isEcho('around twenty degrees', digits)).toBe(true);
    expect(isEcho('at three p.m.', digits)).toBe(true);
    expect(isEcho('around 20 degrees', echoWindow(['It will be around twenty degrees.']))).toBe(
      true,
    );
    expect(isEcho('okay', echoWindow(['OK, done.']))).toBe(true);
    expect(isEcho('it is sunny', echoWindow(['It’s sunny.']))).toBe(true);
    expect(isEcho('email', echoWindow(['I sent the e-mail.']))).toBe(true);
  });

  it('smart quotes, hyphens and case are normalised', () => {
    const w = echoWindow(['Don’t worry, the follow-up is booked.']);
    expect(isEcho("don't", w)).toBe(true);
    expect(isEcho('follow up', w)).toBe(true);
    expect(isEcho('FOLLOW-UP', w)).toBe(true);
  });
});

// Final pass on normalisation and window width (ADR-015 v2). "BUG:" asserts intended behaviour
// and fails today; "RISK:" pins current behaviour.
describe('echo normalisation and window width, final pass (verifier)', () => {
  it('BUG: a digit range is spoken "N to M", not joined into one number', () => {
    expect(echoWords('3-5 days')).toEqual(['three', 'to', 'five', 'days']); // today: thirty five
    expect(echoWords('5-10 minutes')).toEqual(['five', 'to', 'ten', 'minutes']); // today: "510"
  });

  it('RISK: spoken forms the normaliser does not map (echo transcribed this way cuts the answer)', () => {
    const inWindow = (agent: string, stt: string) => isEcho(stt, echoWindow([agent]));
    expect(inWindow('It costs 150 dollars.', 'it costs one hundred fifty dollars')).toBe(false);
    expect(inWindow('It is 3.5 miles away.', 'it is three point five miles away')).toBe(false);
    expect(inWindow('That is $5.', 'that is five dollars')).toBe(false);
    expect(inWindow('On the 1st of May.', 'on the first of may')).toBe(false);
    // ":00" becomes a phantom "zero" that breaks the agent's word pairs ("ten zero tomorrow").
    expect(inWindow('At 10:00 tomorrow.', 'at 10 tomorrow')).toBe(false);
    expect(inWindow('In 2026.', 'in twenty twenty six')).toBe(false);
    expect(inWindow("It's ready.", 'its ready')).toBe(false);
    expect(inWindow('Its lid is open.', "it's lid is open")).toBe(false);
    // Symmetric forms are fine.
    expect(inWindow('We\u2019ll call at 4:30.', "we'll call at four thirty")).toBe(true);
    expect(inWindow('Caf\u00e9 at 5 p.m.', 'caf\u00e9 at 5 PM')).toBe(true);
  });

  // Was RISK (15% slack uncapped: ~23 s window late in a long answer).
  it('late in a long answer the slack is capped at ECHO_MAX_SLACK_MS; a finished one looks back only', () => {
    const text = 'x '.repeat(900); // 1800 chars, 120 s at 15 chars/s
    // Known rate, 60 s in: position 900, back 60 + 30, ahead 15 + 30 -> ~135 chars (~9 s).
    const middle = audibleText(text, 60_000, 120_000).length;
    expect(middle).toBeGreaterThan(130);
    expect(middle).toBeLessThan(140);
    // A finished generation: the last ECHO_LOOKBACK_MS at the known rate, no slack (~60 chars).
    const tail = audibleText(text, Number.POSITIVE_INFINITY, 120_000).length;
    expect(tail).toBeGreaterThan(58);
    expect(tail).toBeLessThan(63);
  });

  it('echoPrefixLength: STT dropping up to 2 agent words is echo; 3 is not; order is required', () => {
    const w = echoWindow(['one two three four five six seven']);
    expect(echoPrefixLength(echoWords('one four'), w)).toBe(2);
    expect(echoPrefixLength(echoWords('one five'), w)).toBe(1);
    expect(echoPrefixLength(echoWords('three two'), w)).toBe(1);
    expect(echoPrefixLength([], w)).toBe(0);
    expect(echoPrefixLength(echoWords('one'), echoWindow())).toBe(0);
  });
});

describe('echoWords with combining marks', () => {
  it('keeps Devanagari vowel signs and nasal marks inside a word', () => {
    expect(echoWords('हाँ जी')).toEqual(['हाँ', 'जी']);
    expect(echoWords('नहीं')).toEqual(['नहीं']);
    expect(echoWords('Sí, claro.')).toEqual(['sí', 'claro']);
  });
});

describe('echo matching for Japanese (no spaces between words)', () => {
  it('splits Japanese into characters and keeps Latin words whole', () => {
    expect(echoWords('昨夜のバックアップ、OK')).toEqual([
      '昨',
      '夜',
      'の',
      'バ',
      'ッ',
      'ク',
      'ア',
      'ッ',
      'プ',
      'okay',
    ]);
  });

  it("a partial of Twring's own Japanese line is echo; other speech is not", () => {
    const window = echoWindow(['確認しますね。']);
    expect(isEcho('確認し', window)).toBe(true);
    expect(isEcho('確認しますね', window)).toBe(true);
    expect(isEcho('明日の予定は', window)).toBe(false);
  });
});

describe('echo with a misheard word (issue 80)', () => {
  const said = echoWindow(['It is sunny in Paris today, around twenty degrees.']);

  it('a 6-word partial with one substituted word is echo', () => {
    expect(judgeTail(echoWords('sunny in parish today around twenty'), said).echo).toBe(true);
  });

  it('a 2-word tail with an unknown word is not echo', () => {
    expect(judgeTail(echoWords('paris stop'), said).echo).toBe(false);
    expect(judgeTail(echoWords('sunny parish'), said).echo).toBe(false);
  });

  it('a partial ending on a word the agent is not saying is not echo', () => {
    expect(judgeTail(echoWords('sunny in paris today stop'), said).echo).toBe(false);
  });

  it('commit coverage is high for one substitution plus one dropped word', () => {
    // "parish" for "paris", and STT dropped "around".
    const verdict = judgeCommit(echoWords('it is sunny in parish today twenty degrees'), said);
    expect(verdict.overlap).toBeGreaterThanOrEqual(0.85);
    expect(verdict.echo).toBe(true);
  });

  it('commit coverage is low for a caller sentence sharing a few agent words', () => {
    const verdict = judgeCommit(echoWords('is it going to be sunny in London tomorrow'), said);
    expect(verdict.overlap).toBeLessThan(0.5);
    expect(verdict.echo).toBe(false);
  });

  it('a commit ending on the caller’s own word, or under three words, is not echo', () => {
    expect(judgeCommit(echoWords('sunny in paris today around stop'), said).echo).toBe(false);
    expect(judgeCommit(echoWords('in paris'), said).echo).toBe(false);
  });
});

describe('judgeCommit edge cases (verifier)', () => {
  it('never calls an empty commit or an empty window echo', () => {
    expect(judgeCommit([], window)).toEqual({ echo: false, words: 0, overlap: 0 });
    expect(judgeCommit(echoWords('sunny in paris today'), echoWindow([])).echo).toBe(false);
    expect(judgeCommit(echoWords('sunny in paris today'), echoWindow([''])).echo).toBe(false);
  });

  it('does not match a commit whose first word is not the agent’s', () => {
    expect(judgeCommit(echoWords('yes sunny in paris today'), window).echo).toBe(false);
  });

  it('a caller correcting one word of a long read-back is not echo', () => {
    const said = echoWindow(['Your meeting is at three pm tomorrow.']);
    expect(judgeCommit(echoWords('your meeting is at four pm tomorrow'), said).echo).toBe(false);
  });

  it('stops at two unmatched words in a row (at most one between matched words)', () => {
    const said = echoWindow(['It is sunny in Paris today, around twenty degrees.']);
    expect(judgeCommit(echoWords('it is sunny in parish today'), said).echo).toBe(true);
    expect(judgeCommit(echoWords('it is sunny inn parish today'), said).echo).toBe(false);
    const long = echoWindow([
      'It is sunny in Paris today, around twenty degrees with a light breeze from the west.',
    ]);
    expect(
      judgeCommit(
        echoWords('it is sunny inn parish today around twenty degrees with a light'),
        long,
      ).echo,
    ).toBe(false);
  });

  it('does not let three misheard words in a row through', () => {
    const said = echoWindow(['one two three four five six seven eight nine ten']);
    expect(judgeCommit(echoWords('one two x y z three'), said).echo).toBe(false);
  });
});

describe('only near-miss words pass as misheard echo (issue 80)', () => {
  const cases: [string, string][] = [
    ['If you want, I can tell you more about it.', 'tell me more about it'],
    ['Should I send you the full details now?', 'send me the full details'],
    ['Your meeting is at three pm tomorrow', 'your meeting is at four pm tomorrow'],
    ['I have set a timer for fifteen minutes', 'a timer for fifty minutes'],
    ['Book the flight to Paris on Monday morning', 'to paris on tuesday morning'],
    ['Your meeting is at three pm tomorrow', 'your meeting is at three am tomorrow'],
    ['Book the flight to Paris on Monday morning', 'to paris on sunday morning'],
    [
      'Your appointment is on Tuesday at the clinic',
      'your appointment is on thursday at the clinic',
    ],
  ];

  it.each(cases)('agent "%s", caller "%s" is the caller', (agent, caller) => {
    expect(judgeCommit(echoWords(caller), echoWindow([agent])).echo).toBe(false);
    expect(judgeTail(echoWords(caller), echoWindow([agent])).echo).toBe(false);
  });

  it('misheard spellings of the agent word are still echo', () => {
    const said = echoWindow(['Book the flight to Paris on Monday morning.']);
    expect(judgeCommit(echoWords('the flight to parish on monday'), said).echo).toBe(true);
    const reminder = echoWindow(['This is a reminder about your meeting.']);
    expect(judgeCommit(echoWords('this is a remainder about your meeting'), reminder).echo).toBe(
      true,
    );
    expect(judgeTail(echoWords('this is a remainder about your meeting'), reminder).echo).toBe(
      true,
    );
  });

  it('a caller word inserted between the agent words is never tolerated', () => {
    const said = echoWindow(['Book the flight to Paris on Monday morning.']);
    expect(judgeCommit(echoWords('the flight to paris please on monday'), said).echo).toBe(false);
    expect(judgeTail(echoWords('the flight to paris please on monday'), said).echo).toBe(false);
  });

  it('a partial starting on the caller’s own word is not echo', () => {
    const said = echoWindow(['It is sunny in Paris today, around twenty degrees.']);
    expect(judgeTail(echoWords('wait it is sunny'), said).echo).toBe(false);
    expect(judgeTail(echoWords('no it is sunny in paris'), said).echo).toBe(false);
    const so = echoWindow(['So it is sunny in Paris today.']);
    expect(judgeTail(echoWords('no it is sunny in paris'), so).echo).toBe(false);
  });

  it('Japanese allows no misheard character', () => {
    const said = echoWindow(['明日の天気は晴れです']);
    expect(judgeCommit(echoWords('明日の天気は雨です'), said).echo).toBe(false);
    expect(judgeTail(echoWords('天気は雨です'), said).echo).toBe(false);
    expect(judgeCommit(echoWords('明日の天気は晴れです'), said).echo).toBe(true);
  });
});

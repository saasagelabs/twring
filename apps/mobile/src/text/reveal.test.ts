import { describe, expect, it } from 'vitest';

import { segmentText } from '../threads/presentation';
import {
  callReveal,
  CALL_LAG_MS,
  CALL_MAX_PER_MS,
  CHAT_LAG_MS,
  closeMarkdown,
  UNSEEN,
  letterColor,
  LETTER_FADE_MS,
  Reveal,
  stretches,
} from './reveal';

const TEXT = 'I checked the three flights for Friday and the early one is the cheapest by far.';

/** Runs at 60 frames a second; `arrive` gives the text that is there at a time. */
function run(reveal: Reveal, arrive: (ms: number) => string, ms: number) {
  const shown: number[] = [];
  for (let now = 0; now <= ms; now += 16) {
    reveal.to(arrive(now));
    shown.push(reveal.step(now).shown);
  }
  return shown;
}

describe('Reveal', () => {
  it('lets blocks out as an even flow, never backwards', () => {
    // 20 letters every 250 ms, as the server sends them.
    const shown = run(
      new Reveal(CHAT_LAG_MS),
      (ms) => TEXT.slice(0, 20 * (1 + Math.floor(ms / 250))),
      2000,
    );
    const steps = shown.slice(1).map((value, at) => value - (shown[at] ?? 0));
    expect(Math.min(...steps)).toBe(0);
    expect(Math.max(...steps)).toBeLessThanOrEqual(3);
    expect(shown.at(-1)).toBe(TEXT.length);
  });

  it('stays close behind, and rests once every letter has settled', () => {
    const reveal = new Reveal(CHAT_LAG_MS);
    run(reveal, () => TEXT, 1500 + LETTER_FADE_MS);
    expect(reveal.moving).toBe(false);
    expect(stretches(reveal.frame(3000), 0, TEXT.length)).toEqual([{ text: TEXT }]);
  });

  it('draws few stretches even when a whole page arrives at once', () => {
    const reveal = new Reveal(CHAT_LAG_MS);
    reveal.to(TEXT.repeat(60));
    let most = 0;
    for (let now = 0; now < 12_000; now += 16) most = Math.max(most, reveal.step(now).runs.length);
    expect(most).toBeLessThan(30);
    expect(reveal.moving).toBe(false);
  });

  it('holds the place of the rest of a started word', () => {
    const reveal = new Reveal(CHAT_LAG_MS);
    reveal.to('wonderful day');
    let frame = reveal.step(0);
    for (let now = 16; frame.shown < 3; now += 16) frame = reveal.step(now);
    expect(frame.held).toBe(9);
    // A piece for each letter, as they will be drawn: the word is as wide now as it will ever be.
    expect(stretches(frame, 0, 13).filter((part) => part.unseen)).toEqual(
      [...'wonderful'.slice(frame.shown)].map((text) => ({ text, unseen: true })),
    );
  });

  it.each(['வணக்கம் நண்பரே', 'नमस्ते दोस्त', '👩‍👩‍👧 ok'])('never cuts joined letters: %s', (text) => {
    const reveal = new Reveal(CHAT_LAG_MS);
    reveal.to(text);
    const ends = new Set<number>();
    for (let now = 0; now < 2000; now += 16) ends.add(reveal.step(now).shown);
    const first = text.indexOf(' ');
    expect([...ends].filter((end) => end > 0 && end < first)).toEqual([]);
    expect(reveal.moving).toBe(false);
  });

  it('keeps what is shown when the text changes later on, and starts again for a new answer', () => {
    const reveal = new Reveal(CHAT_LAG_MS);
    run(reveal, () => 'The first answer', 2000);
    reveal.to('The first question');
    expect(reveal.frame(2000).shown).toBe('The first '.length);
    reveal.to('Another');
    expect(reveal.frame(2000).shown).toBe(0);
  });

  it('on a call, brings the last words at reading pace when the whole reply comes at once', () => {
    const reply = TEXT.repeat(4);
    const said = TEXT.length * 2;
    const reveal = new Reveal(CALL_LAG_MS, CALL_MAX_PER_MS);
    run(reveal, () => reply.slice(0, said), 4000);
    expect(reveal.frame(4000).shown).toBe(said);
    let last = said;
    for (let now = 4016; now < 4300; now += 16) {
      reveal.to(reply);
      const { shown } = reveal.step(now);
      expect(shown - last).toBeLessThanOrEqual(1);
      last = shown;
    }
    expect(last).toBeGreaterThan(said);
  });

  it('does not write a long text again when its place in it was lost', () => {
    const reveal = new Reveal(CALL_LAG_MS, CALL_MAX_PER_MS);
    reveal.finish(`…${TEXT}`);
    const other = `…${TEXT.slice(30)}${TEXT}`;
    reveal.to(other);
    expect(reveal.frame()).toMatchObject({ shown: other.length, runs: [] });
  });

  it('shows everything at once with reduced motion', () => {
    const reveal = new Reveal(CHAT_LAG_MS);
    expect(reveal.finish(TEXT)).toMatchObject({ shown: TEXT.length, runs: [] });
    expect(reveal.moving).toBe(false);
  });
});

describe('callReveal', () => {
  /** When the last letter appears, in ms. */
  const written = (reveal: Reveal, text: string) => {
    reveal.to(text);
    for (let now = 0; now < 20_000; now += 16)
      if (reveal.step(now).shown === text.length) return now;
    return Infinity;
  };
  const GREETING = 'Hey Gowri, it’s Hermes. What’s up?';

  it('writes a line of Twring’s own at the speed of the voice', () => {
    // At the pace of an answer it popped in: most of it within a quarter of a second.
    const popped = run(callReveal('One moment.'), () => 'One moment.', 256);
    expect(popped.at(-1)).toBeGreaterThanOrEqual(9);
    const short = written(callReveal('One moment.', '', true), 'One moment.');
    expect(short).toBeGreaterThan(600);
    expect(short).toBeLessThan(900);
    const greeting = written(callReveal(GREETING, '', true), GREETING);
    expect(greeting).toBeGreaterThan(1900);
    expect(greeting).toBeLessThan(2500);
  });

  it('brings such a line letter by letter, a long one too', () => {
    const long = TEXT.repeat(2);
    const reveal = callReveal(long, '', true);
    expect(reveal.frame().shown).toBe(0);
    let last = 0;
    for (const shown of run(reveal, () => long, 3000)) {
      expect(shown - last).toBeLessThanOrEqual(1);
      last = shown;
    }
    expect(last / 3).toBeGreaterThan(14);
    expect(last / 3).toBeLessThanOrEqual(16.5);
  });

  it('leaves answers and the caller’s words as they were', () => {
    const said = 'Let me check.';
    const more = `${said} It is ten.`;
    const plain = new Reveal(CALL_LAG_MS, CALL_MAX_PER_MS);
    expect(run(callReveal(more), () => more, 2000)).toEqual(run(plain, () => more, 2000));
    const long = TEXT.repeat(2);
    expect(callReveal(long).frame()).toMatchObject({ shown: long.length, runs: [] });
    // An answer back after a line: what was seen of it is there from the first frame.
    const back = callReveal(more, said);
    expect(back.frame()).toMatchObject({ text: said, shown: said.length, runs: [] });
    back.to(more);
    expect(back.step(0).shown).toBeGreaterThanOrEqual(said.length);
  });
});

it('a letter starts unseen in Twring blue and ends as the text', () => {
  expect(letterColor(0, '#19D6F2', '#FFFFFF')).toBe('rgba(25, 214, 242, 0.010)');
  expect(letterColor(LETTER_FADE_MS, '#19D6F2', '#FFFFFF')).toBe('rgba(255, 255, 255, 1.000)');
});

it('never draws a letter in no colour: React Native would show it as the text around it', () => {
  // Fully clear black is 0, which it takes for "not set".
  expect(UNSEEN).not.toBe('transparent');
  for (const age of [-5, 0, 1])
    expect(letterColor(age, '#000000', '#FFFFFF')).not.toMatch(/, 0(\.0+)?\)$/);
});

describe('closeMarkdown', () => {
  const drawn = (text: string) =>
    segmentText(closeMarkdown(text))
      .map((part) => (part.kind === 'link' ? (part.label ?? part.value) : part.value))
      .join('');

  it.each([
    'Take the **09:40 flight** on Friday.',
    'See [the booking page](https://example.com/a) for it.\n\n- **one**\n- two',
    'Run this:\n```bash\nls -la\n```\nThen tell me.',
  ])('letters once shown never change: %s', (text) => {
    let before = '';
    for (let end = 1; end <= text.length; end += 1) {
      const now = drawn(text.slice(0, end));
      expect(now.startsWith(before.trimEnd())).toBe(true);
      before = now;
    }
    expect(before).toBe(drawn(text));
  });

  it('leaves finished text alone', () => {
    const text = 'Two * three, a list [1] and **bold**.';
    expect(closeMarkdown(text)).toBe(text);
  });
});

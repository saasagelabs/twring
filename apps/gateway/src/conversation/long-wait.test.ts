import { describe, expect, it } from 'vitest';

import { LINES, type LineLanguage } from './lines';
import {
  CUE_WHOLE_MAX_MS,
  GENERIC_PROGRESS_LINE_AFTER_MS,
  HEARD_GENERIC_GAPS_MS,
} from './presence';
import { setup, type Options } from './testing';

const ACK_AFTER_MS = 5_000;
const REQUEST = 'what is on my calendar';
const ANSWER = 'You have two meetings today. ';
const NEW: Options = { acknowledge: true, ackAfterMs: ACK_AFTER_MS, longWaitLines: true };

async function asked(options: Options = {}) {
  const t = setup({ ...NEW, ...options });
  await t.say(REQUEST);
  const from = t.now();
  const at = () => t.lines().map((line) => [line.kind, line.at - from] as const);
  const answers = () => t.spoken.filter((s) => s.text.includes('two meetings'));
  const cuts = () => t.events('presence_cue_cut');
  /** Second by second, so a line that waits for a quiet moment is found at the right time. */
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 1_000) await t.wait(Math.min(left, 1_000));
  };
  return { ...t, from, at, answers, cuts, pass };
}

describe('"One moment" at a fixed time (ADR-032, 2027-01-01)', () => {
  it('a quick answer gets none, also after slow ones', async () => {
    const t = await asked();
    await t.wait(4_900);
    await t.runs[0]!.text(ANSWER);
    await t.runs[0]!.done();
    await t.wait(3_000);
    expect(t.lines()).toEqual([]);
    for (const n of [1, 2]) {
      await t.say(`and ${REQUEST} tomorrow ${n}`);
      await t.wait(2_400);
      await t.runs[n]!.text(ANSWER);
      await t.runs[n]!.done();
      await t.wait(3_000);
    }
    expect(t.lines()).toEqual([]);
    expect(t.events('ack_skipped')).toEqual([]);
  });

  it('comes 5 s after the words, on every turn', async () => {
    const t = await asked();
    await t.wait(4_999);
    expect(t.lines()).toEqual([]);
    await t.wait(1);
    expect(t.at()).toEqual([['ack', 5_000]]);
  });

  it('an answer in the same moment, before the line is heard, drops it whole', async () => {
    const t = await asked();
    await t.wait(5_050);
    await t.runs[0]!.text(ANSWER);
    expect(t.answers()).toHaveLength(1);
    expect(t.cuts()).toMatchObject([{ kind: 'ack', played_ms: 0 }]);
  });

  it.each([
    ['all at once, and done', true],
    ['word by word', false],
  ])('an answer while it is heard waits for its end (%s)', async (_, whole) => {
    const t = await asked();
    await t.wait(5_200); // 100 ms of it heard, 1,400 ms to go
    await t.runs[0]!.text(ANSWER);
    if (whole) await t.runs[0]!.done();
    else await t.runs[0]!.text('Both are in the morning. ');
    await t.wait(1_300);
    expect(t.answers()).toEqual([]);
    await t.wait(100);
    expect(t.answers()).toHaveLength(1);
    expect(t.answers()[0]!.at - t.from).toBe(6_600);
    if (!whole) expect(t.spoken.map((s) => s.text).join('')).toContain('Both are in the morning');
    expect(t.cuts()).toEqual([]);
    await t.wait(3_000);
    expect(t.inside.turn === undefined).toBe(whole);
  });

  it('a line that never ends is cut after 2 s, and the answer plays', async () => {
    const t = await asked({ audioMs: 60_000 });
    await t.wait(5_200);
    await t.runs[0]!.text(ANSWER);
    await t.wait(CUE_WHOLE_MAX_MS - 1);
    expect(t.answers()).toEqual([]);
    await t.wait(1);
    expect(t.answers()).toHaveLength(1);
  });

  it('the caller talking over it, with the answer waiting, loses nothing', async () => {
    const t = await asked();
    await t.wait(5_200);
    await t.runs[0]!.text(ANSWER);
    await t.runs[0]!.done();
    t.conversation.userSpeechStarted();
    t.conversation.userPartial('hmm wait a');
    await t.wait(200);
    expect(t.inside.cue).toBeUndefined();
    t.conversation.userTurn('and what is the weather');
    await t.wait(10_000);
    expect(t.answers()).toHaveLength(1);
    expect(t.sent()).toHaveLength(2);
  });

  it('a stop request ends it and its turn', async () => {
    const t = await asked();
    await t.wait(5_200);
    await t.say('stop');
    await t.wait(120_000);
    expect(t.lines()).toHaveLength(1);
    expect(t.spoken.at(-1)?.text).toBe(LINES.en.stopped);
  });

  it('an agent that fails meanwhile: the line ends, then the failure is said', async () => {
    const t = await asked();
    await t.wait(5_200);
    await t.runs[0]!.fail();
    await t.wait(3_000);
    expect(t.cuts()).toEqual([]);
    expect(t.spoken.map((s) => s.text)).toEqual([LINES.en.ack[0], LINES.en.agentFailed]);
  });

  it('does not follow a line about the work', async () => {
    const t = await asked();
    await t.runs[0]!.tool('Reading files');
    await t.wait(4_000);
    await t.pass(10_000);
    expect(t.at()).toEqual([['label', 4_000]]);
  });

  it('a line that names the work is still cut, unless nearly over', async () => {
    const t = await asked();
    await t.runs[0]!.tool('Reading files');
    await t.wait(4_200);
    await t.runs[0]!.text(ANSWER);
    expect(t.answers()).toHaveLength(1);
  });

  it('without the setting the earlier rule holds', async () => {
    const t = await asked({ ackAfterMs: undefined });
    await t.wait(2_500);
    expect(t.at()).toEqual([['ack', 2_500]]);
    await t.wait(200);
    await t.runs[0]!.text(ANSWER);
    expect(t.answers()).toHaveLength(1);
  });
});

describe('a long wait is never all silence (ADR-028, 2027-01-01)', () => {
  const [first, second, last] = HEARD_GENERIC_GAPS_MS;
  // "One moment" at 5 s is heard until 6.6 s; 12 s of silence after it.
  const start = 6_600 + GENERIC_PROGRESS_LINE_AFTER_MS;
  const TEN_MINUTES = [
    ['ack', 5_000],
    ['generic', start],
    ['generic', start + first],
    ['generic', start + first + second],
    ['generic', start + first + second + last],
    ['generic', start + first + second + 2 * last],
  ];

  it('a 10 minute job: six lines, never over 3 minutes apart', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.wait(600_000);
    expect(t.at()).toEqual(TEN_MINUTES);
    await t.runs[0]!.text(ANSWER);
    await t.runs[0]!.done();
    await t.wait(3_000);
    expect(t.answers()).toHaveLength(1);
    expect(t.events('turn_silence')).toMatchObject([
      { silence_max_ms: last - 1_500, turn_ms: 601_600 },
    ]);
  });

  it('switched off, it is said once', async () => {
    const t = await asked({ longWaitLines: false });
    await t.runs[0]!.tool();
    await t.wait(600_000);
    expect(t.at()).toEqual(TEN_MINUTES.slice(0, 2));
  });

  it('new work is named in between, at most four times, and the wait goes on', async () => {
    const t = await asked();
    for (const label of [
      'Reading files',
      'Running tests',
      'Searching the web',
      'Writing notes',
      'Checking mail',
      'Opening a page',
    ]) {
      await t.runs[0]!.tool(label);
      await t.pass(20_000);
    }
    expect(t.lines().filter((l) => l.kind === 'label')).toHaveLength(4);
    await t.pass(400_000);
    const at = t.at().map(([, ms]) => ms);
    const gaps = at.slice(1).map((ms, i) => ms - at[i]!);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(last + 1_000);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(15_000);
  });

  it('words of the agent between two tools do not end it', async () => {
    const t = await asked();
    await t.runs[0]!.text('Let me look that up. ');
    await t.runs[0]!.tool();
    await t.pass(100_000);
    expect(t.lines().map((l) => l.kind)).toEqual(['generic', 'generic']);
  });

  it('an agent that only falls silent after its first words gets the lines too', async () => {
    const t = await asked();
    await t.wait(1_000);
    await t.runs[0]!.text('Let me look that up. ');
    await t.pass(600_000);
    expect(t.lines()).toHaveLength(5);
    await t.runs[0]!.text(ANSWER);
    await t.runs[0]!.done();
    await t.wait(3_000);
    expect(t.answers()).toHaveLength(1);
    expect(t.events('turn_silence')).toHaveLength(1);
  });

  it('a pause inside an answer loses and repeats nothing', async () => {
    const t = await asked();
    await t.runs[0]!.text('You have two meetings today, one at ');
    await t.wait(7_000);
    await t.runs[0]!.text('nine and one at ten. ');
    await t.runs[0]!.done();
    await t.wait(6_000);
    const said = t.spoken.map((s) => s.text).join('');
    expect(said).toBe('You have two meetings today, one at nine and one at ten. ');
  });

  it('text that only the screen shows is silence', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    for (let n = 0; n < 30; n += 1) {
      await t.runs[0]!.text('```\ncode\n```\n');
      await t.pass(10_000);
    }
    expect(t.lines().filter((l) => l.kind === 'generic').length).toBeGreaterThanOrEqual(3);
  });

  it('"about one minute left" keeps its distance from the other lines', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.wait(start + 1_650); // "Still working on it." ended 50 ms ago
    expect(t.conversation.sayNotice('minuteLeft')).toBe(false);
    await t.wait(2_000);
    expect(t.conversation.sayNotice('minuteLeft')).toBe(true);
    const at = t.now();
    await t.pass(50_000);
    expect(t.lines().at(-1)!.at - at).toBeGreaterThanOrEqual(GENERIC_PROGRESS_LINE_AFTER_MS);
  });

  it('a turn whose waiting words go out early is logged too', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.pass(100_000);
    await t.say('and what is the weather');
    await t.pass(20_000);
    await t.runs[0]!.text(ANSWER);
    await t.runs[0]!.done();
    await t.wait(1_000);
    expect(t.runs).toHaveLength(2);
    expect(t.events('turn_silence')).toHaveLength(1);
  });

  it('nothing is said while the phone is away, and one line when it is back', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    t.phone.present = false;
    await t.pass(300_000);
    expect(t.lines()).toEqual([]);
    t.phone.present = true;
    await t.pass(10_000);
    expect(t.lines().map((l) => l.kind)).toEqual(['generic']);
  });

  it('a loud room does not silence it', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    t.phone.loud = true;
    await t.pass(100_000);
    expect(t.lines().length).toBeGreaterThanOrEqual(3);
  });

  it('a permission question stops it; it goes on after the answer', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.wait(20_000);
    await t.runs[0]!.approval('a1');
    const before = t.lines().length;
    await t.pass(100_000);
    expect(t.lines()).toHaveLength(before);
    t.conversation.resolveApproval('a1', 'approve', 'tap');
    await t.pass(70_000);
    expect(t.lines().length).toBeGreaterThan(before);
  });

  it.each(['done', 'fail'] as const)('ends with the turn (%s)', async (how) => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.pass(30_000);
    const before = t.lines().length;
    await t.runs[0]![how]();
    await t.pass(400_000);
    expect(t.lines()).toHaveLength(before);
  });

  it('"one second" silences it', async () => {
    const t = await asked();
    await t.runs[0]!.text('Let me look that up. ');
    await t.runs[0]!.tool();
    await t.wait(500);
    await t.say('one second');
    await t.pass(300_000);
    expect(t.lines()).toEqual([]);
  });

  it('"hello?" gets a line early, then only the tone for 45 s', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.pass(10_000);
    await t.say('hello?');
    await t.wait(1_000);
    expect(t.lines().map((l) => l.kind)).toEqual(['ack', 'generic']);
    await t.pass(20_000);
    await t.say('hello?');
    await t.wait(1_000);
    expect(t.lines()).toHaveLength(2);
    await t.pass(25_000);
    await t.say('hello?');
    await t.wait(1_000);
    expect(t.lines()).toHaveLength(3);
  });

  it('words that wait behind the job are answered as before', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.pass(150_000); // three lines so far
    const said = t.now();
    await t.say('and what is the weather');
    await t.pass(60_000);
    const since = t.lines().filter((l) => l.at > said);
    expect(since.map((l) => l.kind)).toEqual(['heard', 'generic']);
    expect(since[1]!.at - since[0]!.at).toBeGreaterThanOrEqual(first);
    expect(since[1]!.at - since[0]!.at).toBeLessThan(first + 3_000);
  });

  it.each(Object.keys(LINES).filter((l) => l !== 'en') as LineLanguage[])(
    'in %s only the one line, never a label',
    async (language) => {
      const t = await asked({ language });
      await t.runs[0]!.tool('Reading files');
      await t.wait(600_000);
      expect(t.at()).toEqual(TEN_MINUTES);
      expect(
        new Set(
          t
            .lines()
            .slice(1)
            .map((l) => l.text),
        ),
      ).toEqual(new Set([LINES[language].progress]));
    },
  );

  it('a call that ends in the silence is logged with how long it was', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.wait(15_000);
    t.conversation.close();
    expect(t.events('ended_while_waiting')).toMatchObject([{ quiet_ms: 8_400, turn_ms: 15_000 }]);
  });

  it('a call that ends while the agent is heard, or after its answer, is not', async () => {
    const t = await asked();
    await t.runs[0]!.text(ANSWER);
    await t.wait(500);
    t.conversation.close();
    expect(t.events('ended_while_waiting')).toEqual([]);
  });
});

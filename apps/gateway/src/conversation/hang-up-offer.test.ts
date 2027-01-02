import { describe, expect, it } from 'vitest';

import { LINES } from './lines';
import {
  GENERIC_PROGRESS_LINE_AFTER_MS,
  HANG_UP_OFFER,
  HEARD_GENERIC_GAPS_MS,
  type WorkReach,
} from './presence';
import { setup, type Options } from './testing';

/** "You can hang up, and I'll ring you when it's done." (ADR-028, 2027-01-02) */

const ANSWER = 'You have two meetings today. ';
/** "One moment" is heard until 6.6 s; the first plain line 12 s later, the second 45 s after that. */
const FIRST = 6_600 + GENERIC_PROGRESS_LINE_AFTER_MS;
const SECOND = FIRST + HEARD_GENERIC_GAPS_MS[0];

async function asked(options: Options = {}, reach: WorkReach | undefined = 'ring') {
  const asks: number[] = [];
  const t = setup({
    acknowledge: true,
    ackAfterMs: 5_000,
    longWaitLines: true,
    workReach: () => {
      asks.push(t.now());
      return Promise.resolve(reach);
    },
    ...options,
  });
  await t.say('what is on my calendar');
  const from = t.now();
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 1_000) await t.wait(Math.min(left, 1_000));
  };
  const at = () => t.lines().map((line) => [line.kind, line.at - from]);
  const kinds = () => t.lines().map((line) => line.kind);
  return { ...t, from, asks, pass, at, kinds };
}
const PLAIN = ['ack', 'generic', 'generic', 'generic'];

describe('the offer to hang up', () => {
  it.each(['ring', 'message'] as const)(
    'takes the place of the second plain line (%s)',
    async (how) => {
      const t = await asked({}, how);
      await t.runs[0]!.tool();
      await t.pass(160_000);
      expect(t.at()).toEqual([
        ['ack', 5_000],
        ['generic', FIRST],
        ['offer', SECOND],
        ['generic', SECOND + HEARD_GENERIC_GAPS_MS[1]],
      ]);
      const text = HANG_UP_OFFER[how];
      expect(t.lines()[2]!.text).toBe(text);
      expect(t.asks.map((ms) => ms - t.from)).toEqual([SECOND - 3_000]);
      expect(t.statuses.filter((s) => s.type === 'agent_line').map((s) => s.text)).toContain(text);
      const logged = t.events('progress_line');
      expect(logged.map((e) => e.offer)).toEqual([undefined, how, undefined]);
      expect(JSON.stringify(t.logger.events)).not.toContain('hang up, and');
    },
  );

  it('is said once a call', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.pass(70_000);
    await t.runs[0]!.text(ANSWER);
    await t.runs[0]!.done();
    await t.pass(5_000);
    await t.say('and the day after tomorrow');
    await t.runs[1]!.tool();
    await t.pass(160_000);
    expect(t.kinds().filter((k) => k === 'offer')).toHaveLength(1);
    expect(t.kinds().filter((k) => k === 'generic')).toHaveLength(4);
  });

  it('switched off, nothing changes', async () => {
    const t = await asked({ workReach: undefined });
    await t.runs[0]!.tool();
    await t.pass(160_000);
    expect(t.kinds()).toEqual(PLAIN);
  });

  it('not when neither a ring nor a message could come', async () => {
    const t = setup({
      longWaitLines: true,
      acknowledge: true,
      ackAfterMs: 5_000,
      workReach: () => Promise.resolve(undefined),
    });
    await t.say('what is on my calendar');
    await t.runs[0]!.tool();
    await t.wait(160_000);
    expect(t.lines().map((l) => l.kind)).toEqual(PLAIN);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('store down'))],
    ['never answers', () => new Promise<undefined>(() => undefined)],
  ])('a look-up that %s: the plain line, on time', async (_, workReach) => {
    const t = await asked({ workReach });
    await t.runs[0]!.tool();
    await t.pass(SECOND + 1_000);
    expect(t.at().at(-1)).toEqual(['generic', SECOND]);
  });

  it('a look-up that answers after the line changes nothing', async () => {
    let answer: (how: WorkReach) => void = () => undefined;
    const t = await asked({ workReach: () => new Promise((resolve) => (answer = resolve)) });
    await t.runs[0]!.tool();
    await t.pass(SECOND + 1_000);
    answer('ring');
    await t.pass(300_000);
    expect(t.kinds()).not.toContain('offer');
  });

  it('an old answer is not used when the line had to wait', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.pass(SECOND - 1_000);
    t.phone.present = false;
    await t.pass(20_000);
    t.phone.present = true;
    await t.pass(2_000);
    expect(t.asks).toHaveLength(1);
    expect(t.kinds()).toEqual(['ack', 'generic', 'generic']);
  });

  it.each([
    ['no tool', undefined],
    ['only keep-alives', 'Working…'],
  ])('not for a turn with %s', async (_, label) => {
    const t = await asked();
    if (label !== undefined) await t.runs[0]!.activity(label);
    await t.pass(160_000);
    expect(t.asks).toEqual([]);
    expect(t.kinds()).toEqual(PLAIN);
  });

  it('not in another language', async () => {
    const t = await asked({ language: 'ta' });
    await t.runs[0]!.tool();
    await t.pass(160_000);
    expect(t.kinds()).toEqual(PLAIN);
  });

  it('not when the call changed language after the look-up', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.pass(SECOND - 1_000);
    t.conversation.setLanguage('ta');
    await t.pass(2_000);
    expect(t.lines().at(-1)).toMatchObject({ kind: 'generic', text: LINES.ta.progress });
  });

  it('not while a permission question is open', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.pass(SECOND - 1_000);
    await t.runs[0]!.approval('a1');
    await t.pass(60_000);
    expect(t.kinds()).toEqual(['ack', 'generic']);
  });

  it('not while words of the caller wait behind the work: a hang-up drops them', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.pass(SECOND - 2_000);
    await t.say('and what is the weather');
    await t.pass(200_000);
    expect(t.kinds()).not.toContain('offer');
  });

  it('the answer cuts it and starts at once', async () => {
    const t = await asked({ audioMs: 5_000 });
    await t.runs[0]!.tool();
    for (let n = 0; n < 90 && !t.kinds().includes('offer'); n += 1) await t.pass(1_000);
    await t.wait(1_000);
    await t.runs[0]!.text(ANSWER);
    expect(t.spoken.at(-1)!.text).toContain('two meetings');
    expect(t.events('presence_cue_cut')).toMatchObject([
      { kind: 'progress', reason: 'superseded' },
    ]);
  });

  it('the caller talking over it stops the line, not the work', async () => {
    const t = await asked({ audioMs: 5_000 });
    await t.runs[0]!.tool();
    for (let n = 0; n < 90 && !t.kinds().includes('offer'); n += 1) await t.pass(1_000);
    await t.wait(1_000);
    await t.say('thanks i will do that then');
    expect(t.events('presence_cue_cut')).toMatchObject([{ kind: 'progress', reason: 'barge_in' }]);
    expect(t.runs[0]!.signal.aborted).toBe(false);
  });

  it('a hang-up after it is counted, with whether the work still ran', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.pass(SECOND + 4_000);
    t.conversation.close('hangup');
    expect(t.events('hang_up_offer_taken')).toMatchObject([
      { offer: 'ring', by: 'hangup', working: true },
    ]);
  });

  it('another end, or no offer, is not counted', async () => {
    const t = await asked();
    await t.runs[0]!.tool();
    await t.pass(SECOND + 4_000);
    t.conversation.close();
    const early = await asked();
    await early.runs[0]!.tool();
    await early.pass(20_000);
    early.conversation.close('hangup');
    expect(t.events('hang_up_offer_taken')).toEqual([]);
    expect(early.events('hang_up_offer_taken')).toEqual([]);
  });
});

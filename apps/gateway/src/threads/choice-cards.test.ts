import { choiceAnswerRequestSchema, MAX_USER_MESSAGE_CHARS } from '@twring/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { frameForApp, messageForApp } from './approval-details';
import { APPROVAL_RING_DELAY_MS } from './approval-rings';
import { CHOICE_TURN_ROOM_MS } from './choice-cards';
import { A, choiceSetup, type ChoiceSetup } from './choice-testing';
import { ThreadServiceError } from './service';

const open: ChoiceSetup[] = [];
const setup = (options?: Parameters<typeof choiceSetup>[0]) => {
  const t = choiceSetup(options);
  open.push(t);
  return t;
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-29T09:00:00.000Z'));
});
afterEach(async () => {
  for (const t of open.splice(0)) await t.close();
  vi.useRealTimers();
});
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const MIN = 60_000;

async function asked(t: ChoiceSetup, fields: object = {}) {
  await t.send('plan my trip');
  await wait(0);
  const agent = t.adapters.at(-1)!;
  agent.push('run.started');
  agent.ask('q1', fields);
  await wait(0);
  return { agent, card: (await t.cards())[0]! };
}
const answer = (t: ChoiceSetup, id: string, body: object) =>
  t.service.answerChoice('u1', A, id, choiceAnswerRequestSchema.parse(body));
const conflict = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(ThreadServiceError);
  const { code, current } = error as ThreadServiceError;
  return { code, status: current?.kind === 'choice' ? current.status : undefined };
};

describe('a question with fixed answers', () => {
  it('is a card with a notification, and a tap goes to the agent once', async () => {
    const t = setup();
    const { agent, card } = await asked(t);
    expect(agent.turns[0]).toMatchObject({ appFeatures: ['choices'] });
    expect(card).toMatchObject({
      status: 'pending',
      question: 'Which city?',
      expires_at: new Date(Date.now() + 10 * MIN).toISOString(),
    });
    expect(t.pushes).toMatchObject([
      { type: 'cord.message', message_id: card.id, preview: 'Which city?' },
    ]);
    const [first, second] = await Promise.allSettled([
      answer(t, card.id, { option_ids: ['c2'] }),
      answer(t, card.id, { option_ids: ['c1'] }),
    ]);
    expect(first).toMatchObject({
      status: 'fulfilled',
      value: { status: 'answered', answer: { option_ids: ['c2'] } },
    });
    expect(second).toMatchObject({
      status: 'rejected',
      reason: { code: 'choice_conflict', current: { status: 'answered' } },
    });
    expect(agent.answers).toEqual([{ id: 'q1', answer: { option_ids: ['c2'] } }]);
    await wait(20 * MIN);
    expect(t.pushes).toHaveLength(1);
    expect(JSON.stringify(t.logger.events)).not.toMatch(/city|Chennai|Pune/);
  });

  it('refuses an answer the question does not take', async () => {
    const t = setup();
    const { agent, card } = await asked(t);
    for (const body of [
      { option_ids: ['c1', 'c2'] },
      { option_ids: ['nope'] },
      { option_ids: [], other: 'Goa' },
    ])
      await expect(answer(t, card.id, body)).rejects.toMatchObject({ code: 'choice_invalid' });
    expect(agent.answers).toEqual([]);
    expect((await t.cards())[0]!.status).toBe('pending');
  });

  it('takes several answers, or own words, when it says so', async () => {
    const t = setup();
    const { agent, card } = await asked(t, { multiple: true, other: true });
    await answer(t, card.id, { option_ids: ['c1', 'c2'] });
    agent.ask('q2', { other: true });
    await wait(0);
    const next = (await t.cards()).find((c) => c.choice_id === 'q2')!;
    await answer(t, next.id, { option_ids: [], other: ' Goa ' });
    expect(agent.answers.map((a) => a.answer)).toEqual([
      { option_ids: ['c1', 'c2'] },
      { option_ids: [], other: 'Goa' },
    ]);
  });

  it('ends after its own time: the agent is told, a late tap sends nothing', async () => {
    const t = setup();
    const { agent, card } = await asked(t, { expires_in_s: 200 });
    await wait(199_000);
    expect((await t.cards())[0]!.status).toBe('pending');
    await wait(1_000);
    expect((await t.cards())[0]!.status).toBe('expired');
    expect(agent.cancelled).toEqual(['q1']);
    expect(await conflict(answer(t, card.id, { option_ids: ['c1'] }))).toEqual({
      code: 'choice_conflict',
      status: 'expired',
    });
    expect(agent.answers).toEqual([]);
  });

  it('waits past the usual silence, and leaves the agent time before the turn ends', async () => {
    const t = setup();
    const { agent, card } = await asked(t, { expires_in_s: 1800 });
    expect(Date.parse(card.expires_at)).toBe(Date.now() + 30 * MIN - CHOICE_TURN_ROOM_MS);
    await wait(28 * MIN);
    expect((await t.cards())[0]!.status).toBe('pending');
    await wait(MIN);
    expect(agent.cancelled).toEqual(['q1']);
    agent.push('text.delta', { message_id: 'm', delta: 'I went on without.' });
    agent.push('done', { status: 'completed' });
    await wait(0);
    expect((await t.messages()).at(-1)).toMatchObject({ text: 'I went on without.' });
  });

  it('after the answer the usual silence counts again, from that moment', async () => {
    const t = setup();
    const { card } = await asked(t, { expires_in_s: 1500 });
    await wait(5 * MIN);
    await answer(t, card.id, { option_ids: ['c1'] });
    await wait(2 * MIN - 1_000);
    const own = async () => (await t.messages()).find((m) => m.kind === 'user_text');
    expect(await own()).toMatchObject({ status: 'working' });
    await wait(1_000);
    expect(await own()).toMatchObject({ status: 'failed' });
  });

  it.each([
    ['stopped', 'cancelled'],
    ['finished', 'expired'],
    ['dropped', 'expired'],
  ] as const)('the turn is %s: the card is %s and nothing is sent', async (how, status) => {
    const t = setup();
    const { agent, card } = await asked(t);
    const own = (await t.messages()).find((m) => m.kind === 'user_text')!;
    if (how === 'stopped') await t.service.stop('u1', own.id);
    else if (how === 'dropped') agent.drop();
    else agent.push('done', { status: 'completed' });
    await wait(0);
    expect((await t.cards())[0]!.status).toBe(status);
    expect(await conflict(answer(t, card.id, { option_ids: ['c1'] }))).toEqual({
      code: 'choice_conflict',
      status,
    });
    expect(agent.answers).toEqual([]);
    await wait(10 * MIN);
    expect(t.pushes.filter((p) => p.type === 'cord.ring')).toEqual([]);
  });

  it('a new question ends the one before', async () => {
    const t = setup();
    const { agent } = await asked(t);
    agent.ask('q2');
    await wait(0);
    expect((await t.cards()).map((c) => c.status)).toEqual(['expired', 'pending']);
    expect(agent.cancelled).toEqual(['q1']);
  });

  it('a restart ends it', async () => {
    const t = setup();
    await asked(t);
    t.service.stop();
    const again = t.build();
    await again.service.start();
    expect((await t.cards())[0]!.status).toBe('expired');
    again.service.stop();
    again.ring.close();
  });

  it('answered somewhere else: the card does not know with what', async () => {
    const t = setup();
    const { agent } = await asked(t);
    agent.push('choice.resolved', { choice_id: 'q1', outcome: 'answered' });
    await wait(0);
    const [card] = await t.cards();
    expect(card).toMatchObject({ status: 'answered' });
    expect(messageForApp(card!, new Set())).toMatchObject({
      text: 'Which city?\n\n1. Chennai\n2. Pune\n\nAnswered.',
    });
  });

  it('the agent stops waiting by itself, or says an answer was too late', async () => {
    const t = setup();
    const { agent, card } = await asked(t);
    agent.push('choice.resolved', { choice_id: 'q1', outcome: 'cancelled' });
    await wait(0);
    expect((await t.cards())[0]!.status).toBe('cancelled');
    expect(await conflict(answer(t, card.id, { option_ids: ['c1'] }))).toMatchObject({
      status: 'cancelled',
    });
    agent.ask('q2');
    await wait(0);
    const next = (await t.cards())[1]!;
    await answer(t, next.id, { option_ids: ['c1'] });
    agent.push('choice.resolved', { choice_id: 'q2', outcome: 'expired' });
    await wait(0);
    const late = (await t.cards())[1]!;
    expect(late.status).toBe('expired');
    expect(late.answer).toBeUndefined();
  });

  it('rings once after two minutes, and not for a settled one', async () => {
    const t = setup();
    const { card } = await asked(t);
    await wait(APPROVAL_RING_DELAY_MS);
    const rings = () => t.pushes.filter((p) => p.type === 'cord.ring');
    expect(rings()).toMatchObject([{ reason: 'Which city?' }]);
    // Answered while it rings: it stops on every phone.
    await answer(t, card.id, { option_ids: ['c1'] });
    await wait(0);
    expect(t.pushes.at(-1)).toMatchObject({ type: 'cord.ring_cancel' });
    await wait(9 * MIN);
    expect(rings()).toHaveLength(1);
  });

  it('removing the card tells the agent to go on', async () => {
    const t = setup();
    const { agent, card } = await asked(t);
    await t.service.deleteMessage('u1', A, card.id);
    expect(agent.cancelled).toEqual(['q1']);
    await expect(answer(t, card.id, { option_ids: ['c1'] })).rejects.toMatchObject({
      code: 'choice_not_found',
    });
  });

  it.each([
    ['the switch is off', { choices: false }],
    ['the computer never said it asks', { computer: [] }],
  ])('%s: no card, and the agent goes on', async (_name, options) => {
    const t = setup(options);
    const { agent } = await asked(t);
    expect(agent.turns[0]!.appFeatures).toBeUndefined();
    expect(await t.cards()).toEqual([]);
    expect(agent.cancelled).toEqual(['q1']);
  });

  it('an app from before questions: no card is asked for, and an old one reads as text', async () => {
    const t = setup();
    const { card } = await asked(t);
    const old = messageForApp(card, new Set());
    expect(old).toMatchObject({ kind: 'agent_text', id: card.id, cut: false, partial: false });
    expect(old).toMatchObject({ text: expect.stringContaining('1. Chennai\n2. Pune') as string });
    expect(frameForApp({ type: 'message.upserted', message: card }, new Set(['choices']))).toEqual({
      type: 'message.upserted',
      message: card,
    });
    t.store.setAppFeatures('u1', []);
    const settled = await answer(t, card.id, { option_ids: ['c2'] });
    expect(messageForApp(settled, new Set())).toMatchObject({
      text: expect.stringContaining('You answered: Pune') as string,
    });
  });
});

describe('writing while a question waits', () => {
  const own = async (t: ChoiceSetup) =>
    (await t.messages()).filter((m) => m.kind === 'user_text').at(-1)!;

  it.each([
    ['2', { option_ids: ['c2'] }],
    ['chennai', { option_ids: ['c1'] }],
    ['somewhere warm', { option_ids: [], other: 'somewhere warm' }],
  ])('"%s" is the answer', async (text, expected) => {
    const t = setup();
    const { agent } = await asked(t, { other: true });
    t.frames.length = 0;
    await t.send(text);
    await wait(0);
    expect(agent.answers).toEqual([{ id: 'q1', answer: expected }]);
    expect((await t.cards())[0]).toMatchObject({ status: 'answered', answer: expected });
    expect(await own(t)).toMatchObject({ text, status: 'answered' });
    // Stop on the phone still names the running turn.
    expect(t.frames.at(-1)).toMatchObject({ type: 'turn.progress' });
    agent.push('done', { status: 'completed' });
    await wait(6_000);
    expect(t.adapters).toHaveLength(1);
  });

  it('a long reply in own words is the answer; the card itself takes 500 characters', async () => {
    const t = setup();
    const { agent } = await asked(t, { other: true });
    const long = 'x'.repeat(MAX_USER_MESSAGE_CHARS);
    await t.send(long);
    expect(agent.answers).toEqual([{ id: 'q1', answer: { option_ids: [], other: long } }]);
    expect((await t.cards())[0]).toMatchObject({ status: 'answered', answer: { other: long } });
    const own = (length: number) => ({ option_ids: [], other: 'x'.repeat(length) });
    expect(choiceAnswerRequestSchema.safeParse(own(500)).success).toBe(true);
    expect(choiceAnswerRequestSchema.safeParse(own(501)).success).toBe(false);
  });

  it('words written during one question never answer the next one', async () => {
    const t = setup();
    const { agent } = await asked(t);
    // The message before this one is still being stored.
    const { sendLocks } = t.service as unknown as { sendLocks: Map<string, Promise<void>> };
    let go!: () => void;
    sendLocks.set(`u1\u0000${A}`, new Promise((resolve) => (go = resolve)));
    const sent = t.send('Morning');
    agent.ask('q2', {
      options: [
        { id: 'm', label: 'Morning' },
        { id: 'e', label: 'Evening' },
      ],
    });
    await wait(0);
    go();
    await sent;
    expect(agent.answers).toEqual([]);
    expect((await t.cards()).map((c) => c.status)).toEqual(['expired', 'pending']);
    expect(await own(t)).toMatchObject({ text: 'Morning', status: 'queued' });
  });

  it('a retried send answers once', async () => {
    const t = setup();
    const { agent } = await asked(t);
    const clientId = '11111111-1111-4111-8111-111111111111';
    await t.service.send('u1', A, { clientId, text: '1' });
    const again = await t.service.send('u1', A, { clientId, text: '1' });
    expect(again.created).toBe(false);
    expect(agent.answers).toHaveLength(1);
  });

  it.each([
    ['words the question does not take', 'forget it, book a train', {}],
    ['a command', '/new', { other: true }],
  ])('%s: the question is withdrawn and the message follows', async (_name, text, fields) => {
    const t = setup();
    const { agent } = await asked(t, fields);
    await t.send(text);
    expect((await t.cards())[0]!.status).toBe('cancelled');
    expect(agent.cancelled).toEqual(['q1']);
    expect(agent.answers).toEqual([]);
    expect(await own(t)).toMatchObject({ status: 'queued' });
    agent.push('done', { status: 'completed' });
    await wait(6_000);
    expect(t.adapters.at(-1)!.turns[0]!.text).toBe(text);
  });

  it('a command for the running turn leaves the question', async () => {
    const t = setup();
    const { agent } = await asked(t, { other: true });
    await t.send('/stop');
    await wait(0);
    expect((await t.cards())[0]!.status).toBe('pending');
    expect(agent.answers).toEqual([]);
    expect(t.adapters).toHaveLength(2);
  });

  it.each([
    ['2', 'answered'],
    ['pune', 'answered'],
    ['somewhere warm', 'queued'],
  ])('a tap was first: "%s" is then %s', async (text, status) => {
    const t = setup();
    const { agent, card } = await asked(t, { other: true });
    const [tap, typed] = await Promise.all([
      answer(t, card.id, { option_ids: ['c1'] }),
      t.send(text),
    ]);
    expect(tap).toMatchObject({ status: 'answered', answer: { option_ids: ['c1'] } });
    expect(agent.answers).toHaveLength(1);
    expect(typed.message).toMatchObject({ status });
    agent.push('done', { status: 'completed' });
    await wait(6_000);
    expect(t.adapters.slice(1).map((a) => a.turns[0]!.text)).toEqual(
      status === 'queued' ? [text] : [],
    );
  });
});

describe('commands for the / menu', () => {
  it('come from the computer, and stop in a private chat or when switched off', async () => {
    const list = [{ name: 'help', description: 'Show help' }];
    const t = setup();
    t.state.commands = list;
    expect(await t.service.commands('u1', A)).toEqual(list);
    await t.store.setPrivate('u1', A);
    expect(await t.service.commands('u1', A)).toEqual([]);
    const off = setup({ choices: false });
    off.state.commands = list;
    expect(await off.service.commands('u1', A)).toEqual([]);
  });
});

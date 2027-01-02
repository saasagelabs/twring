import type { ChoiceAnswer } from '@twring/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { A, choiceSetup, type AskingAgent, type ChoiceSetup } from './choice-testing';

/** `CHOICE_RUNS=400` tries more lives. */
const RUNS = Number(process.env.CHOICE_RUNS ?? 80);
const STEPS = 60;

/** A small seeded generator, so a failing run can be run again. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let t: ChoiceSetup | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-29T09:00:00.000Z'));
});
afterEach(async () => {
  await t?.close();
  t = undefined;
  vi.useRealTimers();
});

const totals = { asked: 0, answered: 0, refused: 0, rings: 0 };

it.each(Array.from({ length: RUNS }, (_, seed) => seed + 1))('random life %i', async (seed) => {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const s = (t = choiceSetup());
  await s.service.start();
  /** Every answer that reached the agent, by question. */
  const reached = new Map<string, number>();
  const problems: string[] = [];
  /** Questions a phone has already been told are over. */
  const over = new Set<string>();
  s.state.heard = (id) => {
    reached.set(id, (reached.get(id) ?? 0) + 1);
    if (reached.get(id)! > 1) problems.push(`${id} answered twice`);
    if (over.has(id)) problems.push(`${id} answered after it was over`);
  };
  let seenFrames = 0;
  let seenPushes = 0;
  const watch = () => {
    for (const frame of s.frames.slice(seenFrames))
      if (frame.type === 'message.upserted' && frame.message.kind === 'choice') {
        const { choice_id, status } = frame.message;
        if (status === 'pending' && over.has(choice_id)) problems.push(`${choice_id} came back`);
        if (status !== 'pending') over.add(choice_id);
      }
    seenFrames = s.frames.length;
  };
  const checkRings = async () => {
    const byId = new Map((await s.cards()).map((card) => [card.id, card]));
    for (const push of s.pushes.slice(seenPushes))
      if (push.type === 'cord.ring') {
        totals.rings++;
        const invite = (await s.ring.listPending('u1')).find((i) => i.id === push.invite_id);
        const card = invite?.message_id === undefined ? undefined : byId.get(invite.message_id);
        if (card && card.status !== 'pending') problems.push(`${card.choice_id} rang when over`);
      }
    seenPushes = s.pushes.length;
  };
  let question = 0;
  let asker: AskingAgent | undefined;
  const live = () => s.sent.at(-1)?.adapter;
  const tap = async () => {
    const cards = await s.cards();
    if (cards.length === 0) return;
    const card = next() < 0.8 ? cards.at(-1)! : pick(cards);
    const answer: ChoiceAnswer =
      next() < 0.8 ? { option_ids: [pick(['c1', 'c2'])] } : { option_ids: [], other: 'Goa' };
    await s.service.answerChoice('u1', A, card.id, answer).catch((error: { code?: string }) => {
      totals.refused++;
      if (!error.code?.startsWith('choice_')) problems.push(error.code ?? 'unknown error');
    });
  };
  /** A phone's send; the chat holds only a few waiting messages. */
  const write = (text: string) =>
    s.send(text).catch((error: { code?: string }) => {
      if (error.code !== 'queue_full') throw error;
    });
  const steps: Record<string, () => unknown> = {
    send: () => write('go'),
    ask: () => {
      const agent = live();
      if (!agent?.up) return;
      totals.asked++;
      asker = agent;
      agent.ask(`q${++question}`, {
        other: next() < 0.7,
        ...(next() < 0.6 && { expires_in_s: pick([10, 60, 300, 1800]) }),
      });
    },
    // The same question sent again in its own turn is not a new one.
    repeat: () => live()?.up && live() === asker && asker!.ask(`q${question}`),
    tap,
    twoTaps: () => Promise.all([tap(), tap()]),
    typed: () => write(pick(['1', 'pune', 'something else', '/status', 'x'.repeat(600), '/new'])),
    tapAndType: () => Promise.all([tap(), write('2')]),
    resolved: () =>
      live()?.up &&
      live()!.push('choice.resolved', {
        choice_id: `q${question}`,
        outcome: pick(['answered', 'cancelled', 'expired']),
      }),
    finish: () => live()?.up && live()!.push('done', { status: 'completed' }),
    drop: () => live()?.up && live()!.drop(),
    stop: async () => {
      const turn = (await s.messages()).find(
        (m) => m.kind === 'user_text' && (m.status === 'working' || m.status === 'sent'),
      );
      if (turn) await s.service.stop('u1', turn.id);
    },
    stopAndTap: () => Promise.all([steps.stop!(), tap()]),
    remove: async () => {
      const card = (await s.cards()).at(-1);
      if (card && next() < 0.3) {
        await s.service.deleteMessage('u1', A, card.id);
        watch();
        over.add(card.choice_id);
      }
    },
    focus: () => (s.state.focused = !s.state.focused),
    restart: async () => {
      if (next() > 0.3) return;
      // The process dies: its adapters go, its memory goes, the store stays.
      const old = { service: s.service, ring: s.ring };
      old.service.stop();
      old.ring.close();
      for (const agent of s.adapters) if (agent.up) agent.drop();
      await vi.advanceTimersByTimeAsync(0);
      Object.assign(s, s.build());
      await s.service.start();
    },
    short: () => vi.advanceTimersByTimeAsync(Math.floor(next() * 30_000)),
    long: () => vi.advanceTimersByTimeAsync(Math.floor(next() * 240_000)),
  };
  const names = [...Object.keys(steps), 'ask', 'ask', 'ask', 'tap', 'send', 'send', 'short'];
  for (let i = 0; i < STEPS; i++) {
    await steps[pick(names)]!();
    // Some steps meet the next one half done.
    if (next() < 0.7) await vi.advanceTimersByTimeAsync(0);
    watch();
    await checkRings();
    expect(problems, `seed ${seed}, step ${i}`).toEqual([]);
  }
  // Everything runs out: every turn ends, and no question is left waiting.
  await vi.advanceTimersByTimeAsync(40 * 60_000);
  for (const agent of s.adapters) if (agent.up) agent.drop();
  await vi.advanceTimersByTimeAsync(6_000);
  watch();
  expect(problems, `seed ${seed}`).toEqual([]);
  for (const card of await s.cards()) {
    expect(card.status, `seed ${seed} ${card.choice_id}`).not.toBe('pending');
    if (card.status === 'answered' && card.answer) {
      totals.answered++;
      expect(reached.get(card.choice_id)).toBe(1);
    }
  }
  if (seed === RUNS) {
    expect(totals.answered).toBeGreaterThan(RUNS);
    expect(totals.rings).toBeGreaterThan(RUNS / 20);
  }
});

import type { AgentEvent, UserTurn } from '@twring/contracts';
import { afterEach, expect, it } from 'vitest';

import { startFakeNativeServer, type FakeNativeServer } from './fake-native-server';
import { NativeWsAdapter } from './native-adapter';

const ctx = { callId: 'call_1', sessionId: 'sess_1' };
const turn: UserTurn = {
  ...ctx,
  turnId: 't1',
  role: 'user',
  text: 'plan',
  surface: 'text',
  appFeatures: ['choices'],
  startedAt: '2026-12-29T09:00:00.000Z',
  committedAt: '2026-12-29T09:00:00.000Z',
};
const question = {
  type: 'choice.required',
  choice_id: 'q1',
  question: 'Which?',
  options: [
    { id: 'a', label: 'A' },
    { id: 'b', label: 'B' },
  ],
};

let server: FakeNativeServer | undefined;
let adapter: NativeWsAdapter | undefined;
afterEach(async () => {
  await adapter?.close();
  await server?.close();
});

/** Runs one turn in which the agent sends `frames`, then finishes when `until` is true. */
async function run(frames: object[], onEvent: (event: AgentEvent) => Promise<void> | void) {
  server = await startFakeNativeServer({
    script: async (message, agent) => {
      let n = 0;
      const send = (frame: object) =>
        agent.send({ event_id: `e${n++}`, turn_id: message.turn_id, ...frame });
      for (const frame of frames) send(frame);
      await new Promise((resolve) => setTimeout(resolve, 60));
      send({ type: 'done', status: 'completed' });
    },
  });
  adapter = new NativeWsAdapter({ url: server.url });
  await adapter.connect(ctx, new AbortController().signal);
  const seen: string[] = [];
  for await (const event of adapter.sendTurn(turn, new AbortController().signal)) {
    seen.push(event.type);
    await onEvent(event);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  return seen;
}
const received = () => server!.received.filter((message) => message.type.startsWith('choice.'));

it('sends an answer only while its turn runs', async () => {
  const results: boolean[] = [];
  const seen = await run([question], async (event) => {
    if (event.type !== 'choice.required') return;
    results.push(await adapter!.answerChoice('other', 'q1', { option_ids: ['a'] }));
    results.push(await adapter!.answerChoice('t1', 'q1', { option_ids: ['a'] }));
  });
  results.push(await adapter!.answerChoice('t1', 'q1', { option_ids: ['b'] }));
  expect(seen).toEqual(['choice.required', 'done']);
  expect(results).toEqual([false, true, false]);
  expect(received()).toEqual([
    { type: 'choice.answer', turn_id: 't1', choice_id: 'q1', option_ids: ['a'] },
  ]);
});

it('a malformed question is refused, and the turn goes on', async () => {
  const seen = await run(
    [
      { ...question, options: [] },
      { type: 'choice.resolved', choice_id: 'q1', outcome: 'whatever' },
      { ...question, choice_id: 7 },
    ],
    () => undefined,
  );
  expect(seen).toEqual(['done']);
  expect(received()).toEqual([{ type: 'choice.cancel', turn_id: 't1', choice_id: 'q1' }]);
});

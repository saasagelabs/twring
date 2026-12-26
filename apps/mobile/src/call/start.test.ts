import type { CreateCallResponse } from '@twring/contracts';
import { beforeEach, expect, it, vi } from 'vitest';

const t = vi.hoisted(() => ({
  log: [] as string[],
  controller: undefined as { start: ReturnType<typeof vi.fn> } | undefined,
  open: vi.fn(),
}));
vi.mock('@/platform/voice-preview', () => ({ voicePreview: { stop: () => undefined } }));
vi.mock('./session', () => ({ callController: () => t.controller }));
vi.mock('./call-screen', () => ({ openCallScreen: t.open }));

import { startCall } from './start';

const session = { call_id: 'call_1' } as unknown as CreateCallResponse;
const start = vi.fn(() => {
  t.log.push('start');
  return Promise.resolve();
});

beforeEach(() => {
  vi.clearAllMocks();
  t.log = [];
  t.controller = { start };
  t.open.mockImplementation(() => t.log.push('open'));
});

it('starts the call, then opens the call screen on top', () => {
  startCall({ agentId: 'agt_1', name: 'Indo' });
  expect(start).toHaveBeenCalledWith({ agent_id: 'agt_1' }, 'Indo', undefined);
  expect(t.open.mock.calls).toEqual([['open']]);
  // The screen leaves when it comes to the front with no call: the call must have started by then.
  expect(t.log).toEqual(['start', 'open']);
});

it('an answered ring gives its place to the call screen', () => {
  startCall({ agentId: 'agt_1', name: 'Indo' }, session);
  expect(start).toHaveBeenCalledWith({ agent_id: 'agt_1' }, 'Indo', session);
  expect(t.open.mock.calls).toEqual([['replace']]);
});

it('a ring answered on the system screen opens nothing yet', () => {
  startCall({ agentId: 'agt_1' }, session, { open: false });
  expect(start).toHaveBeenCalledOnce();
  expect(t.open).not.toHaveBeenCalled();
});

it('opens nothing when calls are not set up', () => {
  t.controller = undefined;
  startCall();
  expect(t.open).not.toHaveBeenCalled();
});

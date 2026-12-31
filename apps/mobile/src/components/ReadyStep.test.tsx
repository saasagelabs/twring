import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { describe, expect, it, vi } from 'vitest';

const forgetPick = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactModule>()),
  useEffect: (effect: () => void) => effect(),
}));

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s },
  View: 'View',
  Text: 'Text',
}));
vi.mock('expo-router', () => ({ router: { replace: vi.fn() } }));
vi.mock('@/theme/tokens', () => ({
  space: {},
  radius: {},
  glow: {},
  type: {},
  usePalette: () => ({}),
}));
vi.mock('../agents/connect-pick', () => ({ connectPick: { forget: forgetPick } }));
vi.mock('../components/AgentLogo', () => ({ AgentLogo: 'AgentLogo' }));
vi.mock('../components/Avatar', () => ({ Avatar: 'Avatar' }));
vi.mock('../components/NoticeLine', () => ({ NoticeLine: 'NoticeLine' }));
vi.mock('../components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('../components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('../components/StepHeader', () => ({ StepHeader: 'StepHeader' }));
vi.mock('../components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('../agents/connect-flow', () => ({ useConnectFlow: () => ({ firstRun: false }) }));
vi.mock('../auth', () => ({ useAuth: () => ({ status: 'signed_out' }) }));
vi.mock('../call/start', () => ({ startCall: vi.fn() }));
vi.mock('../onboarding/first-run', () => ({
  clearDemoFromFirstRun: vi.fn(),
  FIRST_RUN_TOTAL: 3,
}));
vi.mock('../onboarding/state', () => ({
  firstRunUser: () => undefined,
  rememberOnboardingSeen: vi.fn(),
}));
vi.mock('../ring/use-test-ring', () => ({
  useTestRing: () => ({ state: { kind: 'idle' }, start: vi.fn() }),
}));
vi.mock('@/api', () => ({
  twringApi: () => undefined,
  ApiError: class extends Error {},
  apiErrorCopy: () => ({ message: '', retryable: false }),
}));

import { testRingNotice } from '../ring/test-ring';
import { FIRST_QUESTION, readyActions, ReadyStep } from './ReadyStep';

describe('Ready', () => {
  it('calls an agent first, and tests the ring for an AI app', () => {
    expect(readyActions({ callable: true })).toEqual({ primary: 'call', quiet: ['test', 'done'] });
    expect(readyActions({ callable: false })).toEqual({ primary: 'test', quiet: ['done'] });
  });
  it('says what the test ring is doing', () => {
    expect(testRingNotice({ kind: 'idle' })).toBeUndefined();
    expect(testRingNotice({ kind: 'sending' })).toBeUndefined();
    expect(testRingNotice({ kind: 'sent', hint: false })).toEqual({
      text: 'Ringing in 5 seconds. You can lock your phone.',
      tone: 'info',
    });
    expect(testRingNotice({ kind: 'sent', hint: true })).toEqual({
      text: 'No ring? Check Settings > Calls.',
      tone: 'info',
    });
    expect(
      testRingNotice({ kind: 'failed', copy: { message: 'Nope.', retryable: false } }),
    ).toEqual({ text: 'Nope.', tone: 'warning' });
  });
});

describe('what Ready shows', () => {
  const kinds = (node: ReactNode): string[] =>
    Children.toArray(node).flatMap((child) => {
      if (!isValidElement(child)) return [];
      const { type, props } = child as ReactElement<{ children?: ReactNode }>;
      return [
        String(type),
        ...(typeof props.children === 'string' ? [props.children] : []),
        ...kinds(props.children),
      ];
    });
  const agent = { id: 'a1', name: 'Claude Code' };

  it("the agent's logo when known, else its letter, and something to ask it", () => {
    const known = kinds(ReadyStep({ agent, logo: 1 }));
    expect(known).toContain('AgentLogo');
    expect(known).not.toContain('Avatar');
    expect(known).toEqual(
      expect.arrayContaining(['Claude Code is connected', 'Call it and ask:', FIRST_QUESTION]),
    );
    expect(kinds(ReadyStep({ agent }))).toContain('Avatar');
  });

  it('nothing to ask an AI app, and nothing left to finish either way', () => {
    forgetPick.mockClear();
    const app = kinds(ReadyStep({ appName: 'Claude' }));
    expect(app).not.toContain(FIRST_QUESTION);
    expect(app).toContain('It can now ring and message you.');
    expect(forgetPick).toHaveBeenCalledTimes(1);
  });
});

import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s },
  View: 'View',
  Text: 'Text',
}));
vi.mock('expo-router', () => ({ router: { replace: vi.fn() } }));
vi.mock('@/theme/tokens', () => ({
  space: {},
  radius: {},
  type: {},
  usePalette: () => ({}),
}));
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
vi.mock('../ring/use-test-ring', () => ({ useTestRing: vi.fn() }));
vi.mock('@/api', () => ({
  twringApi: () => undefined,
  ApiError: class extends Error {},
  apiErrorCopy: () => ({ message: '', retryable: false }),
}));

import { testRingNotice } from '../ring/test-ring';
import { readyActions } from './ReadyStep';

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

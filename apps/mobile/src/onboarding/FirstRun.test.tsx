import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useState: (initial: unknown) => [initial, vi.fn()],
    useEffect: () => undefined,
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s },
  View: 'View',
  Text: 'Text',
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('expo-router', () => ({
  router: { replace: vi.fn() },
  useLocalSearchParams: vi.fn(() => ({})),
}));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({ textPrimary: 'p', textSecondary: 's', textTertiary: 't' }),
}));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('@/components/Brand', () => ({ TwringLockup: 'TwringLockup' }));
vi.mock('@/components/SignatureLine', () => ({ SignatureLine: 'SignatureLine' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('@/components/StepHeader', () => ({ StepHeader: 'StepHeader' }));
vi.mock('@/components/ReadinessChecklist', () => ({ ReadinessChecklist: 'ReadinessChecklist' }));
vi.mock('@/ring/use-readiness', () => ({ useReadiness: () => ({ rows: [], fix: vi.fn() }) }));
vi.mock('@/demo/demo-line-wiring', () => ({}));
vi.mock('@/api', () => ({ twringApi: () => undefined }));
vi.mock('@/demo/demo-line', () => ({
  demoLine: { load: vi.fn() },
  useDemoWelcomeOn: () => true,
}));
vi.mock('@/call/start', () => ({ startCall: vi.fn() }));
vi.mock('@/auth', () => ({ useAuth: () => ({ status: 'signed_in', userId: 'u1' }) }));
vi.mock('./state', () => ({
  firstRunUser: () => 'u1',
  rememberOnboardingSeen: vi.fn(),
}));

import { useLocalSearchParams } from 'expo-router';

import { FirstRun, RingStepPage, WelcomePage } from './FirstRun';

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const all = (node: ReactNode): El[] =>
  Children.toArray(node).flatMap((c) =>
    isValidElement(c) ? [c as El, ...all((c as El).props.children)] : [],
  );
const tree = (el: ReactElement) => {
  const root = el as El;
  return [root, ...all(root.props.children), ...all(root.props.footer as ReactNode)];
};

it('Welcome has one primary action, a quiet demo and a way out', () => {
  const onConnect = vi.fn();
  const onDemo = vi.fn();
  const onLater = vi.fn();
  const nodes = tree(WelcomePage({ onConnect, onDemo, onLater, demoOn: true }));
  const primary = nodes.filter((n) => n.type === 'PrimaryButton');
  expect(primary.map((n) => n.props.label)).toEqual(['Connect my agent']);
  const quiet = nodes.filter((n) => n.type === 'TextButton').map((n) => n.props.label);
  expect(quiet).toEqual(['Talk to the Twring guide', 'Not now']);
  expect(nodes.some((n) => n.props.children === 'Ask it anything about Twring.')).toBe(true);
});

it('Welcome hides the demo choice when the demo line is off', () => {
  const nodes = tree(
    WelcomePage({ onConnect: vi.fn(), onDemo: vi.fn(), onLater: vi.fn(), demoOn: false }),
  );
  expect(nodes.filter((n) => n.type === 'TextButton').map((n) => n.props.label)).toEqual([
    'Not now',
  ]);
  expect(nodes.filter((n) => n.type === 'PrimaryButton').map((n) => n.props.label)).toEqual([
    'Connect my agent',
  ]);
  expect(nodes.some((n) => n.props.children === 'Ask it anything about Twring.')).toBe(false);
});

it('Step 1 shows step 1 of 3, the checklist, and Continue that always works', () => {
  const onContinue = vi.fn();
  const nodes = tree(RingStepPage({ rows: [], onFix: vi.fn(), onBack: vi.fn(), onContinue }));
  expect(nodes.find((n) => n.type === 'StepHeader')?.props).toMatchObject({ step: 1, total: 3 });
  expect(nodes.some((n) => n.type === 'ReadinessChecklist')).toBe(true);
  const button = nodes.find((n) => n.type === 'PrimaryButton');
  expect(button?.props).toMatchObject({ label: 'Continue' });
  expect(button?.props.disabled).toBeUndefined();
});

it('opens at Step 1 when the route says step=ring (Back from the connect screens)', () => {
  vi.mocked(useLocalSearchParams).mockReturnValueOnce({ step: 'ring' });
  const page = FirstRun() as ReactElement;
  expect(page.type).toBe(RingStepPage);
});

it('opens at Welcome without the step param', () => {
  vi.mocked(useLocalSearchParams).mockReturnValueOnce({});
  const page = FirstRun() as ReactElement;
  expect(page.type).toBe(WelcomePage);
});

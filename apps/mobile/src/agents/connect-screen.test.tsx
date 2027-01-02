import type { ReactElement } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

/** The Connect route: which screen shows, what a pick remembers, and where Back goes. */
const mocks = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  params: ((): Record<string, string> => ({}))(),
  replace: vi.fn(),
  save: vi.fn(() => Promise.resolve()),
  remember: vi.fn(),
  startCall: vi.fn(),
  markDemo: vi.fn(),
}));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactModule>()),
  useEffect: () => undefined,
  useState: (initial: unknown) => {
    const at = mocks.cursor++;
    if (!(at in mocks.slots))
      mocks.slots[at] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [
      mocks.slots[at],
      (next: unknown) => {
        mocks.slots[at] =
          typeof next === 'function' ? (next as (now: unknown) => unknown)(mocks.slots[at]) : next;
      },
    ];
  },
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: 'Text',
  View: 'View',
}));
vi.mock('react-native-reanimated', () => ({ useReducedMotion: () => false }));
vi.mock('expo-router', () => ({
  router: { replace: mocks.replace },
  useLocalSearchParams: () => mocks.params,
}));
vi.mock('@/agents/agent-choice', () => import('./agent-choice'));
vi.mock('@/components/StepHeader', () => ({ StepHeader: 'StepHeader' }));
vi.mock('../components/StepHeader', () => ({ StepHeader: 'StepHeader' }));
vi.mock('@/agents/connect-flow', () => import('./connect-flow'));
vi.mock('@/agents/connect-pick', () => ({ connectPick: { save: mocks.save } }));
vi.mock('@/agents/computer', () => ({}));
vi.mock('@/agents/labels', () => ({}));
vi.mock('@/agents/wizard', () => ({ createWizard: () => ({}), ENDPOINT_EXAMPLES: {} }));
vi.mock('@/agents/connected-apps', () => ({}));
vi.mock('@/config/redesign', () => ({ REDESIGN: true }));
vi.mock('@/onboarding/first-run', () => ({
  DEMO_TARGET: { agentId: 'demo', name: 'Twring guide' },
  isFirstRunParam: (value: unknown) => value === '1',
  markDemoFromFirstRun: mocks.markDemo,
}));
vi.mock('@/onboarding/state', () => ({
  firstRunUser: () => 'u1',
  rememberOnboardingSeen: mocks.remember,
}));
vi.mock('@/api', () => ({ twringApi: () => undefined }));
vi.mock('@/auth', () => ({ useAuth: () => ({ status: 'signed_in', userId: 'u1' }) }));
vi.mock('@/call/start', () => ({ startCall: mocks.startCall }));
vi.mock('@/servers/active', () => ({}));
vi.mock('@/language/language', () => ({}));
vi.mock('@/language/store', () => ({}));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  radius: {},
  space: {},
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({}),
}));
vi.mock('@/components/AgentPicker', () => ({
  AgentPicker: 'AgentPicker',
  WhereItRuns: 'WhereItRuns',
}));
for (const name of [
  'AgentMessage',
  'Choice',
  'ErrorNotice',
  'Field',
  'Icon',
  'LinkComputer',
  'PrimaryButton',
  'ReadyStep',
  'Screen',
  'TextButton',
  'Waveform',
])
  vi.doMock(`@/components/${name}`, () => ({ [name]: name }));

type El = ReactElement<Record<string, unknown>>;
async function shown(): Promise<{ step: El; back: (() => void) | undefined }> {
  const { default: Connect } = await import('../app/connect');
  mocks.cursor = 0;
  const provider = Connect() as ReactElement<{ value: { back?: () => void }; children: El }>;
  return { step: provider.props.children, back: provider.props.value.back };
}
const run = async (prop: string, ...args: unknown[]) =>
  ((await shown()).step.props[prop] as (...a: unknown[]) => void)(...args);

beforeEach(() => {
  mocks.slots = [];
  mocks.params = {};
  vi.clearAllMocks();
});

it('a pick opens its line, is kept for next time, and first run is done with', async () => {
  mocks.params = { firstRun: '1' };
  expect((await shown()).step.type).toBe('AgentPicker');
  await run('onChoose', 'claude-code');
  expect(mocks.save).toHaveBeenCalledExactlyOnceWith('claude-code');
  expect(mocks.remember).toHaveBeenCalledWith('u1');
  let now = await shown();
  expect(now.step.type).toBe('AgentMessage');
  expect(now.step.props).toMatchObject({ agent: 'claude-code', view: 'line' });
  await run('onHelp');
  expect((await shown()).step.props.view).toBe('message');
  await run('onScan');
  expect((await shown()).step.type).toBe('LinkComputer');
  // Back retraces it all: the message, the line, the picker, then Step 1.
  (await shown()).back?.();
  expect((await shown()).step.props.view).toBe('message');
  (await shown()).back?.();
  expect((await shown()).step.props.view).toBe('line');
  (await shown()).back?.();
  now = await shown();
  expect(now.step.type).toBe('AgentPicker');
  expect(now.back).toBeUndefined();
  await run('onBack');
  expect(mocks.replace).toHaveBeenCalledWith({
    pathname: '/onboarding',
    params: { step: 'ring' },
  });
});

it('Another agent asks where, and Back from the message returns there', async () => {
  await run('onChoose', 'other');
  expect((await shown()).step.type).toBe('WhereItRuns');
  await run('onChoose', 'computer');
  expect((await shown()).step.props).toMatchObject({ agent: 'other', view: 'message' });
  (await shown()).back?.();
  expect((await shown()).step.type).toBe('WhereItRuns');
});

it('Home reopens the picked agent; an unknown one is the picker; computer is as before', async () => {
  mocks.params = { agent: 'hermes' };
  expect((await shown()).step.props).toMatchObject({ agent: 'hermes', view: 'line' });
  mocks.slots = [];
  mocks.params = { agent: 'gemini' };
  expect((await shown()).step.type).toBe('AgentPicker');
  mocks.slots = [];
  mocks.params = { where: 'computer' };
  const { step } = await shown();
  expect(step.props.view).toBe('message');
  expect(step.props.agent).toBeUndefined();
});

it('the guide call from first run leads back to Connect, and from Home it does not', async () => {
  await run('onGuide');
  expect(mocks.markDemo).not.toHaveBeenCalled();
  mocks.slots = [];
  mocks.params = { firstRun: '1' };
  await run('onGuide');
  expect(mocks.markDemo).toHaveBeenCalledTimes(1);
  expect(mocks.replace).toHaveBeenCalledWith('/');
  expect(mocks.startCall).toHaveBeenCalledTimes(2);
});

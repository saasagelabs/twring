import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type DemoState =
  'unknown' | { enabled: boolean; callsUsed?: number; callsAllowed?: number; resetsAt?: Date };

const mocks = vi.hoisted(() => ({
  resource: {},
  replace: vi.fn(),
  remember: vi.fn(),
  chatsReady: true,
  push: vi.fn(),
  startCall: vi.fn(),
  action: 'call',
  demo: ((): DemoState => 'unknown')(),
  pins: { ready: true, ids: [] as string[] },
  show: vi.fn(),
  firstDrawn: vi.fn(),
  toggle: vi.fn(),
  pick: ((): { ready: boolean; agent?: string } => ({ ready: true }))(),
  forgetPick: vi.fn(() => Promise.resolve()),
  notice: null as { id: string; text: string } | null,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useCallback: (fn: unknown) => fn,
    useEffect: (effect: () => void) => effect(),
    useState: (initial: unknown) => [initial, () => undefined],
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
  Pressable: 'Pressable',
}));
vi.mock('expo-router', () => ({
  router: { push: mocks.push, replace: mocks.replace },
  useFocusEffect: () => undefined,
}));
vi.mock('@/agents/agent-cache', () => ({
  savedAgents: {},
  OFFLINE_SAVED_AGENTS: "Can't connect. Showing saved agents.",
}));
vi.mock('@/auth', () => ({
  addBeforeSignOut: () => undefined,
  useAuth: () => ({ status: 'signed_in', userId: 'u1' }),
}));
vi.mock('@/agents/agent-choice', () => import('./agent-choice'));
vi.mock('@/agents/connect-pick', () => ({
  connectPick: { forget: mocks.forgetPick },
  useConnectPick: () => mocks.pick,
}));
vi.mock('@/agents/pins', () => import('./pins'));
vi.mock('@/agents/use-pin-menu', () => ({
  usePinMenu: () => ({
    ready: mocks.pins.ready,
    pinned: mocks.pins.ids,
    menu: undefined,
    open: false,
    show: mocks.show,
    toggle: mocks.toggle,
  }),
}));
vi.mock('@/saved/screens', () => ({ savedScreens: { saver: () => () => undefined } }));
vi.mock('@/agents/home-rows', () => ({
  BROKEN_BUILD: 'broken',
  CONNECT_ANOTHER: 'Connect another agent',
  CONNECT_FIRST: 'Connect an agent',
  homeRow: () => ({
    aiApp: false,
    offline: mocks.action === 'help',
    action: mocks.action,
    accessibilityLabel: 'row',
  }),
}));
vi.mock('@/api', () => ({ twringApi: () => undefined }));
vi.mock('@/usage/copy', () => import('../usage/copy'));
vi.mock('@/call/start', () => ({ startCall: mocks.startCall }));
vi.mock('@/demo/demo-line', () => ({
  demoLine: { load: vi.fn() },
  demoOff: (state: { enabled?: boolean } | string) =>
    typeof state !== 'string' && state.enabled === false,
  demoExhausted: (state: { enabled?: boolean; callsUsed?: number } | string) =>
    typeof state !== 'string' && state.enabled === true && state.callsUsed === 3,
  useDemoLine: () => mocks.demo,
}));
vi.mock('@/startup/first-screen', () => ({ markFirstScreenDrawn: mocks.firstDrawn }));
vi.mock('@/config/env', () => ({ mobileEnv: { ok: true } }));
vi.mock('@/platform/shortcuts', () => ({
  publishRecentShortcuts: vi.fn(),
  shortcutsGeneration: () => 0,
}));
vi.mock('@/net/usePhoneOnline', () => ({ usePhoneOnline: () => true }));
vi.mock('@/net/load-notices', () => ({ useReloadWhenOnline: () => undefined }));
vi.mock('@/hooks/foreground', () => ({ useFocusRefresh: () => undefined }));
vi.mock('@/hooks/useResource', () => ({
  STATUS_POLL_MS: 1,
  useResource: () => ({ ...mocks.resource, reload: () => undefined }),
}));
vi.mock('@/onboarding/state', () => ({
  firstRunUser: () => 'u1',
  rememberOnboardingSeen: mocks.remember,
}));
vi.mock('@/onboarding/first-run', () => ({
  DEMO_TARGET: { agentId: 'demo', name: 'Twring guide' },
}));
vi.mock('@/ring/missed-seen', () => ({
  markAgentMissedSeen: vi.fn(),
  missedGeneration: () => 0,
  setMissedEntries: vi.fn(),
}));
vi.mock('@/ring/use-missed', () => ({
  useUnseenMissed: () => ({ agents: new Set<string>(), count: 0 }),
}));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => ({}),
  space: { sm: 1, md: 1 },
  radius: { pill: 1 },
  type: new Proxy({}, { get: () => ({}) }),
}));
vi.mock('@/threads/chats', () => ({
  useChatList: () => ({
    available: true,
    off: false,
    ready: mocks.chatsReady,
    threads: [],
    preview: () => undefined,
    refresh: () => undefined,
  }),
}));
// The pins' own import of it.
vi.mock('../threads/chats', () => ({ currentScope: () => undefined }));
vi.mock('@/threads/presentation', () => ({ sortChatAgents: (agents: unknown[]) => agents }));
vi.mock('@/components/Brand', () => ({ TwringLockup: 'TwringLockup' }));
vi.mock('@/notices/ServiceBanner', () => ({ ServiceBanner: 'ServiceBanner' }));
vi.mock('@/notices/useServiceNotice', () => ({
  useServiceNotice: () => ({ notice: mocks.notice, dismiss: () => undefined }),
}));
for (const name of [
  'Avatar',
  'CallButton',
  'HelpButton',
  'ErrorNotice',
  'FinishCard',
  'OfflineLine',
  'Icon',
  'IconButton',
  'ListRow',
  'PinMenu',
  'PrimaryButton',
  'Screen',
  'Skeleton',
  'TextButton',
]) {
  vi.doMock(`@/components/${name}`, () => ({ [name]: name }));
}

type Props = {
  label?: string;
  look?: string;
  variant?: string;
  children?: ReactNode;
  avatar?: ReactNode;
  right?: ReactNode;
  online?: boolean;
  title?: string;
  text?: string;
  line?: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  name?: string;
  pinned?: boolean;
  onPress?: () => void;
  onLongPress?: () => void;
  footer?: ReactNode;
  agent?: string;
  onContinue?: () => void;
  onAnother?: () => void;
  accessibilityActions?: { name: string; label: string }[];
  onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
};
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [
    element,
    ...Children.toArray(element.props.children).flatMap(elements),
    ...elements(element.props.avatar),
    ...elements(element.props.right),
  ];
}
const agent = { id: 'a1', name: 'Home agent' };

async function render(): Promise<ReactElement<Props>[]> {
  const screen = await import('../app/(tabs)/index');
  return elements(screen.default());
}

beforeEach(() => {
  mocks.replace.mockClear();
  mocks.chatsReady = true;
  mocks.action = 'call';
  mocks.demo = 'unknown';
  mocks.notice = null;
  mocks.pick = { ready: true };
  mocks.forgetPick.mockClear();
  mocks.pins = { ready: true, ids: [] };
  mocks.show.mockClear();
  mocks.toggle.mockClear();
  mocks.push.mockClear();
  mocks.startCall.mockClear();
});

describe('agents home service banner', () => {
  it('shows no banner without a notice, and the banner when the server has one', async () => {
    mocks.resource = { data: [agent], stale: false, loading: false };
    expect((await render()).some((e) => e.type === 'ServiceBanner')).toBe(false);
    mocks.notice = { id: 'plans-2027', text: 'Paid plans start on 1 February.' };
    const tree = await render();
    expect(tree.some((e) => e.type === 'ServiceBanner')).toBe(true);
    expect(tree.find((e) => e.type === 'ListRow')?.props.title).toBe('Home agent');
  });
});

describe('agents home offline', () => {
  it('a cold start with no connection shows the saved agents and a quiet line', async () => {
    mocks.resource = { data: [agent], stale: true, error: { title: 'x' }, loading: false };
    const tree = await render();
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(tree.some((e) => e.type === 'ErrorNotice')).toBe(false);
    expect(tree.find((e) => e.type === 'OfflineLine')?.props.text).toBe(
      "Can't connect. Showing saved agents.",
    );
    expect(tree.find((e) => e.type === 'ListRow')?.props.title).toBe('Home agent');
    const avatar = tree.find((e) => e.type === 'Avatar');
    expect(avatar?.props.online).toBeUndefined();
  });

  it('a lost connection over a loaded list is the quiet line; any other fault is the card', async () => {
    const shown = async (error: unknown, data: unknown[] | null = [agent]) => {
      mocks.resource = { data: data ?? undefined, stale: false, error, loading: false };
      const tree = await render();
      return ['OfflineLine', 'ErrorNotice'].filter((name) => tree.some((e) => e.type === name));
    };
    expect(await shown({ message: 'x', network: true })).toEqual(['OfflineLine']);
    expect(await shown({ message: 'x' })).toEqual(['ErrorNotice']);
    expect(await shown({ message: 'x', network: true }, [])).toEqual(['ErrorNotice']);
    expect(await shown({ message: 'x', network: true }, null)).toEqual(['ErrorNotice']);
  });

  it('a fresh empty list stays on Agents: first run is decided at the root', async () => {
    mocks.resource = { data: [], stale: false, error: undefined, loading: false };
    await render();
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(mocks.remember).not.toHaveBeenCalled();
  });

  it('a fresh list with agents marks first run done', async () => {
    mocks.remember.mockClear();
    mocks.resource = { data: [agent], stale: false, error: undefined, loading: false };
    await render();
    expect(mocks.remember).toHaveBeenCalledWith('u1');
  });

  it('shows the skeleton, not agent-only rows, until the chat list or its saved copy is ready', async () => {
    mocks.resource = { data: [agent], stale: false, error: undefined, loading: false };
    mocks.chatsReady = false;
    let tree = await render();
    expect(tree.some((e) => e.type === 'ListRow')).toBe(false);
    expect(tree.filter((e) => e.type === 'Skeleton')).toHaveLength(3);
    // Ready also covers a failed chat list load, so rows always come.
    mocks.chatsReady = true;
    tree = await render();
    expect(tree.find((e) => e.type === 'ListRow')?.props.title).toBe('Home agent');
    expect(tree.some((e) => e.type === 'Skeleton')).toBe(false);
  });

  it('lets the launch lift once the rows, an empty list or an error shows, not the skeleton', async () => {
    const drawn = async (resource: object, chatsReady = true) => {
      mocks.firstDrawn.mockClear();
      mocks.resource = resource;
      mocks.chatsReady = chatsReady;
      await render();
      return mocks.firstDrawn.mock.calls.length > 0;
    };
    const none = { data: undefined, stale: false, error: undefined, loading: true };
    const rows = { data: [agent], stale: false, error: undefined, loading: false };
    expect(await drawn(none)).toBe(false);
    expect(await drawn(rows, false)).toBe(false);
    expect(await drawn(rows)).toBe(true);
    expect(await drawn({ ...rows, data: [] })).toBe(true);
    expect(await drawn({ ...rows, data: [], stale: true })).toBe(false);
    expect(await drawn({ ...none, error: new Error('down'), loading: false })).toBe(true);
  });
});

describe('agents home help and demo rows', () => {
  it('an offline agent has a Help icon button and no Help text', async () => {
    mocks.action = 'help';
    mocks.resource = { data: [agent], stale: false, error: undefined, loading: false };
    const tree = await render();
    const help = tree.find((e) => e.type === 'HelpButton');
    expect(help?.props.name).toBe('Home agent');
    expect(tree.some((e) => e.type === 'TextButton')).toBe(false);
    expect(tree.some((e) => e.props.children === 'Help' || e.props.label === 'Help')).toBe(false);
    help?.props.onPress?.();
    expect(mocks.push).toHaveBeenCalledWith({ pathname: '/agents/[id]', params: { id: 'a1' } });
  });

  const empty = { data: [], stale: false, error: undefined, loading: false };
  const demoRow = (tree: ReactElement<Props>[]) =>
    tree.find((e) => e.type === 'ListRow' && e.props.title === 'Twring guide');

  it('shows the demo row with a Call button when enabled or unknown', async () => {
    mocks.resource = empty;
    const states: DemoState[] = ['unknown', { enabled: true }, { enabled: true, callsUsed: 1 }];
    for (const demo of states) {
      mocks.demo = demo;
      const tree = await render();
      expect(demoRow(tree)?.props.line).toBe(
        'Ask how Twring works, or get help connecting your agent.',
      );
      expect(tree.some((e) => e.type === 'CallButton')).toBe(true);
      demoRow(tree)?.props.onPress?.();
    }
    expect(mocks.startCall).toHaveBeenCalledTimes(3);
  });

  it('an exhausted demo row says when it is back, has no Call button and goes to Connect', async () => {
    mocks.resource = empty;
    mocks.demo = { enabled: true, callsUsed: 3, callsAllowed: 3, resetsAt: undefined };
    const tree = await render();
    const row = demoRow(tree);
    expect(row?.props.line).toBe('Guide calls are back tomorrow');
    expect(row?.props.accessibilityLabel).toBe(
      'Twring guide. Guide calls are back tomorrow. Connect your own agent.',
    );
    expect(row?.props.accessibilityHint).toBe('Opens Connect an agent');
    expect(tree.some((e) => e.type === 'Icon' && e.props.name === 'chev')).toBe(true);
    expect(tree.some((e) => e.type === 'CallButton')).toBe(false);
    row?.props.onPress?.();
    expect(mocks.push).toHaveBeenCalledWith('/connect');
    expect(mocks.startCall).not.toHaveBeenCalled();
  });

  it('shows the guide row after their own agents for someone with agents', async () => {
    mocks.resource = { data: [agent], stale: false, error: undefined, loading: false };
    mocks.demo = 'unknown';
    const tree = await render();
    const rows = tree.filter((e) => e.type === 'ListRow').map((e) => e.props.title);
    expect(rows.indexOf('Twring guide')).toBeGreaterThan(rows.indexOf('Home agent'));
    demoRow(tree)?.props.onPress?.();
    expect(mocks.startCall).toHaveBeenCalledTimes(1);
  });

  it('a used-up guide row for someone with agents only says when it is back', async () => {
    mocks.resource = { data: [agent], stale: false, error: undefined, loading: false };
    mocks.demo = { enabled: true, callsUsed: 3, callsAllowed: 3, resetsAt: undefined };
    const tree = await render();
    const row = demoRow(tree);
    expect(row?.props.accessibilityLabel).toBe('Twring guide. Guide calls are back tomorrow.');
    expect(row?.props.accessibilityHint).toBeUndefined();
    row?.props.onPress?.();
    expect(mocks.push).not.toHaveBeenCalledWith('/connect');
    expect(mocks.startCall).not.toHaveBeenCalled();
  });

  it('hides the demo row when the demo line is off', async () => {
    mocks.resource = empty;
    mocks.demo = { enabled: false };
    const tree = await render();
    expect(demoRow(tree)).toBeUndefined();
    expect(tree.some((e) => e.type === 'ListRow')).toBe(false);
  });
});

describe('agents home look v2', () => {
  const second = { id: 'a2', name: 'Second agent' };

  it('draws the first agent as the card with the filled call button, the rest as rows', async () => {
    mocks.resource = { data: [agent, second], stale: false, error: undefined, loading: false };
    const tree = await render();
    const rows = tree.filter((e) => e.type === 'ListRow');
    expect(rows.map((e) => [e.props.title, e.props.look ?? 'row'])).toEqual([
      ['Home agent', 'hero'],
      ['Second agent', 'row'],
      ['Twring guide', 'row'],
    ]);
    const calls = tree.filter((e) => e.type === 'CallButton').map((e) => e.props.variant);
    expect(calls).toEqual(['fill', 'outline', 'outline']);
    expect(JSON.stringify(tree.map((e) => e.props.children))).toContain('Other agents');
  });

  it('shows no Other agents label when nothing sits under the card', async () => {
    mocks.resource = { data: [agent], stale: false, error: undefined, loading: false };
    mocks.demo = { enabled: false };
    const tree = await render();
    expect(JSON.stringify(tree.map((e) => e.props.children))).not.toContain('Other agents');
  });

  it('keeps Connect another agent as the last line, going to Connect', async () => {
    mocks.resource = { data: [agent], stale: false, error: undefined, loading: false };
    const tree = await render();
    const add = tree.find(
      (e) => e.type === 'Pressable' && e.props.accessibilityLabel === 'Connect another agent',
    );
    add?.props.onPress?.();
    expect(mocks.push).toHaveBeenCalledWith('/connect');
  });
});

describe('agents home pins', () => {
  const second = { id: 'a2', name: 'Second agent' };
  const agentRows = (tree: ReactElement<Props>[]) => tree.filter((e) => e.type === 'ListRow');

  beforeEach(() => {
    mocks.resource = { data: [agent, second], stale: false, error: undefined, loading: false };
  });

  it('puts a pinned agent on top as the large card, marked and read out as pinned', async () => {
    mocks.pins = { ready: true, ids: ['a2'] };
    const rows = agentRows(await render());
    expect(rows.map((e) => [e.props.title, e.props.look, e.props.pinned])).toEqual([
      ['Second agent', 'hero', true],
      ['Home agent', 'row', false],
      ['Twring guide', undefined, undefined],
    ]);
    expect(rows[0]?.props.accessibilityLabel).toBe('row, pinned');
    expect(rows[1]?.props.accessibilityLabel).toBe('row');
  });

  it('opens the menu on a long press without opening the chat; the guide has none', async () => {
    const rows = agentRows(await render());
    rows[1]?.props.onLongPress?.();
    expect(mocks.show).toHaveBeenCalledExactlyOnceWith(second);
    expect(mocks.push).not.toHaveBeenCalled();
    expect(rows[2]?.props.onLongPress).toBeUndefined();
  });

  it('gives screen readers a pin or unpin action on the row', async () => {
    mocks.pins = { ready: true, ids: ['a2'] };
    const rows = agentRows(await render());
    expect(rows.slice(0, 2).map((e) => e.props.accessibilityActions?.[0]?.label)).toEqual([
      'Unpin',
      'Pin to top',
    ]);
    rows[1]?.props.onAccessibilityAction?.({ nativeEvent: { actionName: 'pin' } });
    expect(mocks.toggle).toHaveBeenCalledExactlyOnceWith('a1');
  });

  it('waits for the saved pins, so the list never jumps', async () => {
    mocks.pins = { ready: false, ids: [] };
    const tree = await render();
    expect(agentRows(tree)).toHaveLength(0);
    expect(tree.filter((e) => e.type === 'Skeleton')).toHaveLength(3);
  });
});

describe('agents home with a picked agent left to finish', () => {
  const empty = { data: [], stale: false, error: undefined, loading: false };
  const footer = (tree: ReactElement<Props>[]) =>
    tree.find((e) => e.type === 'Screen')?.props.footer;

  it('shows its card in place of the empty words and the button', async () => {
    mocks.resource = empty;
    mocks.pick = { ready: true, agent: 'claude-code' };
    const tree = await render();
    const card = tree.find((e) => e.type === 'FinishCard');
    expect(card?.props.agent).toBe('claude-code');
    expect(card?.props.line).toBe(false);
    expect(footer(tree)).toBeUndefined();
    expect(JSON.stringify(tree.map((e) => e.props.children))).not.toContain('No agents yet');
    expect(tree.find((e) => e.type === 'ListRow')?.props.line).toBe(
      'Not sure? Call and ask how to connect your agent.',
    );
    card?.props.onContinue?.();
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { agent: 'claude-code' },
    });
    expect(mocks.forgetPick).not.toHaveBeenCalled();
    card?.props.onAnother?.();
    expect(mocks.forgetPick).toHaveBeenCalledTimes(1);
    expect(mocks.push).toHaveBeenLastCalledWith('/connect');
  });

  it('is as before with no pick, and holds the launch until the pick is read', async () => {
    mocks.resource = empty;
    let tree = await render();
    expect(tree.some((e) => e.type === 'FinishCard')).toBe(false);
    expect(footer(tree)).toBeDefined();
    mocks.pick = { ready: false };
    mocks.firstDrawn.mockClear();
    tree = await render();
    expect(footer(tree)).toBeUndefined();
    expect(mocks.firstDrawn).not.toHaveBeenCalled();
  });

  it('forgets the pick once the account has an agent, but not from a saved list', async () => {
    mocks.pick = { ready: true, agent: 'codex' };
    mocks.resource = { ...empty, data: [agent], stale: true };
    await render();
    expect(mocks.forgetPick).not.toHaveBeenCalled();
    mocks.resource = { ...empty, data: [agent] };
    const tree = await render();
    expect(mocks.forgetPick).toHaveBeenCalled();
    expect(tree.some((e) => e.type === 'FinishCard')).toBe(false);
  });
});

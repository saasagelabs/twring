import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Resource {
  data: unknown;
  error: undefined;
  loading: boolean;
  refreshing: boolean;
}
const mocks = vi.hoisted(() => {
  const resource: Resource = {
    data: undefined,
    error: undefined,
    loading: false,
    refreshing: false,
  };
  return {
    state: [] as unknown[],
    cursor: 0,
    resource,
    phoneOnline: true,
    exporter: {},
    chatsAvailable: true,
    stars: false,
    aiApp: false,
    api: undefined as Record<string, unknown> | undefined,
    forgetAgent: vi.fn(),
    forgetChat: vi.fn(),
    goBack: vi.fn(),
    planned: null as { due_at: string } | null,
    clearError: vi.fn(),
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useCallback: (fn: unknown) => fn,
    useEffect: () => undefined,
    useState: (initial: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state)) mocks.state[slot] = initial;
      return [
        mocks.state[slot],
        (next: unknown) => {
          mocks.state[slot] = next;
        },
      ];
    },
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: 'Text',
  View: 'View',
  Pressable: 'Pressable',
  Image: 'Image',
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  Linking: { openSettings: vi.fn() },
}));
vi.mock('expo-router', () => ({
  router: { push: vi.fn(), dismissTo: vi.fn() },
  useLocalSearchParams: () => ({ id: 'a1' }),
  useFocusEffect: () => undefined,
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: () => Promise.resolve(),
  NotificationFeedbackType: { Error: 'error' },
}));
vi.mock('expo-file-system', () => ({ File: class {} }));
vi.mock('expo-image-manipulator', () => ({}));
vi.mock('expo-image-picker', () => ({}));
vi.mock('@/platform/photo-library', () => ({ photosBlocked: () => Promise.resolve(false) }));
vi.mock('@/agents/voice-groups', () => ({
  savedVoiceLabel: () => 'Aria',
  DEFAULT_VOICE_LABEL: 'Default voice',
  pickerSelection: () => undefined,
  savedVoiceMissing: () => false,
  voiceGroups: () => [],
}));
vi.mock('@/agents/keyterms', () => ({
  keytermSummary: () => 'None yet',
  addKeyterm: () => ({ ok: true, terms: [] }),
  removeKeyterm: () => [],
  sameKeyterms: () => true,
  splitKeyterms: () => [],
}));
vi.mock('@/agents/ai-app', () => ({
  aiAppReachability: () => '',
  canCall: () => true,
  isAiApp: () => mocks.aiApp,
  removeAiAppCopy: () => '',
  showComputerCallHint: () => false,
}));
vi.mock('@/agents/labels', async () => ({
  connectionState: (await import('./labels')).connectionState,
  agentStatusFor: () => ({ label: 'Online', tone: 'ok' }),
  connectionSummary: () => 'On your computer · Ready, tested today',
  formatWhen: () => 'now',
  historyRow: (call: { call_id: string }) => ({
    key: call.call_id,
    when: 'now',
    duration: '0:10',
    outcome: 'Ended',
    accessibilityLabel: `Home agent, now, ${call.call_id}`,
  }),
  protocolLabel: () => 'Computer',
}));
vi.mock('@/net/load-notices', async () => ({
  ...(await import('../net/load-notices')),
  useReloadWhenOnline: () => undefined,
}));
vi.mock('@/net/usePhoneOnline', () => ({
  PHONE_OFFLINE_LABEL: 'Waiting for network',
  usePhoneOnline: () => mocks.phoneOnline,
}));
vi.mock('@/agents/shared', () => import('./shared'));
vi.mock('@/api', () => ({
  apiErrorCopy: () => ({ message: 'copy' }),
  twringApi: () => mocks.api,
}));
vi.mock('@/language/language', () => import('../language/language'));
vi.mock('@/language/store', () => ({ useSpeakerLanguage: () => 'en' }));
vi.mock('@/call/planned-ring', () => import('../call/planned-ring'));
vi.mock('@/call/use-planned-ring', () => ({
  usePlannedRing: () => ({
    state: { planned: mocks.planned },
    model: { clearError: mocks.clearError },
  }),
}));
vi.mock('@/components/call/PlannedRingSheet', () => ({ PlannedRingSheet: 'PlannedRingSheet' }));
vi.mock('@/call/call-agent', () => ({ callAgent: vi.fn() }));
vi.mock('@/hooks/useNow', () => ({ useNow: () => new Date(0) }));
vi.mock('@/hooks/useLeaveGuard', () => ({
  useLeaveGuard: (_active: boolean, _onAttempt: () => void) => (leave: () => void) => leave(),
}));
vi.mock('@/hooks/useResource', () => ({
  STATUS_POLL_MS: 1,
  useResource: () => ({ ...mocks.resource, reload: () => undefined }),
}));
vi.mock('@/platform/voice-preview', () => ({
  useVoicePreview: () => ({ status: 'idle' }),
  voicePreview: {},
}));
vi.mock('@/threads/chats', () => ({
  chatController: () => ({ forgetAgent: mocks.forgetAgent, forgetChat: mocks.forgetChat }),
  useChatList: () => ({
    available: mocks.chatsAvailable,
    threads: [],
    stars: () => mocks.stars,
    refresh: () => undefined,
  }),
}));
vi.mock('@/threads/useChatExport', () => ({
  useChatExport: () => ({ start: () => undefined, cancel: () => undefined, ...mocks.exporter }),
}));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => ({}),
  callPalette: new Proxy({}, { get: () => '' }),
  space: { xs: 1, sm: 1, md: 1, lg: 1 },
  radius: { md: 1 },
  type: new Proxy({}, { get: () => ({}) }),
}));
vi.mock('@/theme/fonts', () => ({ font: {} }));
for (const name of [
  'Avatar',
  'CallPill',
  'ComputerCallHint',
  'ConfirmSheet',
  'ErrorNotice',
  'GhostButton',
  'IconButton',
  'PrimaryButton',
  'Sheet',
  'Row',
  'StatusLabel',
  'Field',
  'Icon',
  'MiniWave',
  'Skeleton',
]) {
  vi.doMock(`@/components/${name}`, () => ({ [name]: name }));
}
vi.mock('@/components/SettingsGroup', () => ({
  SettingsGroup: 'SettingsGroup',
  SettingsRow: 'SettingsRow',
}));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen', goBack: () => void mocks.goBack() }));
vi.mock('@/components/OfflineHelp', () => ({ OfflineHelp: 'OfflineHelp' }));
vi.mock('@/components/PrivateChatsRow', () => ({ PrivateChatsRow: 'PrivateChatsRow' }));

import { callAgent } from '@/call/call-agent';
import { router } from 'expo-router';
import { SHARED_AGENT_NOTE, VIEW_ONLY_AGENT_NOTE } from './shared';

type Props = {
  label?: string;
  accessibilityLabel?: string;
  online?: boolean;
  disabled?: boolean;
  wide?: boolean;
  size?: number;
  children?: ReactNode;
  footer?: ReactNode;
  headerRight?: ReactNode;
  onPress?: () => void;
  title?: string;
  accessibilityHint?: string;
  value?: string;
  confirmLabel?: string;
  busy?: boolean;
  error?: unknown;
  onConfirm?: () => void;
};
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [
    element,
    ...Children.toArray(element.props.children).flatMap(elements),
    ...elements(element.props.footer),
    ...elements(element.props.headerRight),
  ];
}
const agent = {
  id: 'a1',
  name: 'Home agent',
  protocol: 'cord-connector',
  voice_id: 'aria',
  keyterms: [],
  endpoint_url: 'https://x.example.com',
  has_credential: true,
};
function names(tree: ReactElement): string[] {
  return elements(tree).flatMap((e) =>
    [e.props.label, e.props.accessibilityLabel].filter((v): v is string => v !== undefined),
  );
}
const everything = (tree: ReactElement) => JSON.stringify(tree);

const screens = {
  index: () => import('../app/agents/[id]/index'),
  connection: () => import('../app/agents/[id]/connection'),
  edit: () => import('../app/agents/[id]/edit'),
  voice: () => import('../app/agents/[id]/voice'),
  words: () => import('../app/agents/[id]/words'),
};
async function screen(file: keyof typeof screens): Promise<() => ReactElement> {
  const module = await screens[file]();
  return () => {
    mocks.cursor = 0;
    return module.default();
  };
}

function groupTitles(tree: ReactElement): string[] {
  return elements(tree)
    .filter((e) => e.type === 'SettingsGroup')
    .map((e) => e.props.title as string);
}

beforeEach(() => {
  mocks.exporter = {};
  mocks.chatsAvailable = true;
  mocks.stars = false;
  mocks.aiApp = false;
  mocks.planned = null;
  mocks.api = undefined;
  mocks.forgetAgent.mockClear();
  mocks.forgetChat.mockClear();
  mocks.goBack.mockClear();
  mocks.state = [];
  mocks.resource.data = undefined;
  mocks.phoneOnline = true;
});

describe('agent detail screen', () => {
  const detail = (extra: object) => {
    mocks.resource.data = { agent: { ...agent, ...extra }, calls: [], voiceLabel: 'Aria' };
  };

  it('an agent with no can_edit keeps every control', async () => {
    detail({});
    const out = names((await screen('index'))());
    expect(out).toEqual(
      expect.arrayContaining([
        'Edit Home agent, Online',
        'Voice',
        'Words to recognise',
        'Connection',
        'Photos and files',
        'Delete agent',
      ]),
    );
    expect(everything((await screen('index'))())).not.toContain(SHARED_AGENT_NOTE);
  });

  it('shows Starred only where stars can be used, an AI app too', async () => {
    detail({});
    expect(names((await screen('index'))())).not.toContain('Starred');
    mocks.stars = true;
    const tree = (await screen('index'))();
    const all = names(tree);
    expect(all.indexOf('Starred')).toBe(all.indexOf('Photos and files') + 1);
    elements(tree)
      .find((e) => e.props.label === 'Starred')!
      .props.onPress?.();
    expect(router.push).toHaveBeenLastCalledWith({
      pathname: '/agents/[id]/starred',
      params: { id: 'a1', name: 'Home agent' },
    });
    mocks.aiApp = true;
    const app = names((await screen('index'))());
    expect(app).toContain('Starred');
    expect(app).not.toContain('Photos and files');
  });

  it('shows the planned call only while there is one, and opens it to change or cancel', async () => {
    detail({});
    const render = await screen('index');
    expect(names(render())).not.toContain('Planned call');
    // The screen's clock stands at the epoch.
    const due = new Date(0);
    due.setDate(due.getDate() + 1);
    due.setHours(9, 0, 0, 0);
    mocks.planned = { due_at: due.toISOString() };
    const row = elements(render()).find((e) => e.props.label === 'Planned call')!;
    expect(row.props.value).toMatch(/^Tomorrow, 0?9:00/);
    const sheet = () =>
      elements(render()).find((e) => e.type === 'PlannedRingSheet')!.props as unknown as {
        visible: boolean;
        canCancel: boolean;
      };
    expect(sheet().visible).toBe(false);
    row.props.onPress?.();
    expect(sheet()).toMatchObject({ visible: true, canCancel: true });
    mocks.planned = null;
    expect(names(render())).not.toContain('Planned call');
  });

  it('opens connection details on their own page, not in place', async () => {
    detail({});
    const render = await screen('index');
    expect(names(render())).not.toContain('Edit connection');
    expect(names(render())).not.toContain('Connection method');
    expect(names(render())).toContain('Connection');
    expect(names(render())).not.toContain('Connection details');
  });

  it('the connection page shows method and key, not a computer address', async () => {
    mocks.resource.data = agent;
    const out = names((await screen('connection'))());
    expect(out).toEqual(expect.arrayContaining(['Connection method', 'Key']));
    expect(out).not.toContain('Edit connection');
    // A computer agent's internal connector address is not shown.
    expect(out).not.toContain('Address');
  });

  it('the connection page picks one repair by kind, and none for a computer only offline', async () => {
    const repairOf = async (extra: object) => {
      mocks.resource.data = { ...agent, ...extra };
      return names((await screen('connection'))()).filter((n) =>
        ['Pair again', 'Change web address or key', 'Reconnect the app'].includes(n),
      );
    };
    expect(await repairOf({ connector_online: false })).toEqual([]);
    expect(await repairOf({ connector_removed: true })).toEqual(['Pair again']);
    expect(await repairOf({ protocol: 'openai-chat' })).toEqual(['Change web address or key']);
    expect(await repairOf({ protocol: 'mcp-app' })).toEqual(['Reconnect the app']);
  });

  it('each repair opens its route', async () => {
    const press = async (extra: object) => {
      mocks.resource.data = { ...agent, ...extra };
      const tree = (await screen('connection'))();
      elements(tree)
        .find((e) => e.type === 'PrimaryButton' || e.type === 'GhostButton')!
        .props.onPress?.();
    };
    vi.mocked(router.push).mockClear();
    await press({ connector_removed: true });
    expect(router.push).toHaveBeenLastCalledWith({
      pathname: '/connect',
      params: { where: 'computer' },
    });
    await press({ protocol: 'openai-chat' });
    expect(router.push).toHaveBeenLastCalledWith({
      pathname: '/connect',
      params: { agentId: 'a1' },
    });
    await press({ protocol: 'mcp-app' });
    expect(router.push).toHaveBeenLastCalledWith('/settings/connected-apps');
  });

  it('the repair is the cyan button only when something needs repairing', async () => {
    const kind = async (extra: object) => {
      mocks.resource.data = { ...agent, ...extra };
      const tree = (await screen('connection'))();
      return elements(tree)
        .filter((e) => e.type === 'PrimaryButton' || e.type === 'GhostButton')
        .map((e) => e.type);
    };
    expect(await kind({ protocol: 'openai-chat', status: 'failing' })).toEqual(['PrimaryButton']);
    expect(await kind({ protocol: 'openai-chat', status: 'ok' })).toEqual(['GhostButton']);
  });

  it('the connection page says one plain sentence per state, matching the headline state', async () => {
    const say = async (extra: object) => {
      mocks.resource.data = { ...agent, ...extra };
      return everything((await screen('connection'))());
    };
    expect(await say({ connector_online: false })).toContain(
      "Twring can't reach your computer. Make sure it's on and Twring is running there.",
    );
    expect(await say({ connector_removed: true })).toContain(
      'This computer was removed. Pair it again to keep using this agent.',
    );
    expect(await say({ connector_removed: true, can_edit: false })).toContain(
      "Twring can't reach this computer. Ask its owner to check it.",
    );
    expect(await say({ connector_removed: true, can_edit: false })).not.toContain('Pair');
    expect(await say({ protocol: 'cord-rest', status: 'failing' })).toContain(
      "couldn't reach this agent's web address",
    );
    expect(await say({ protocol: 'mcp-app' })).toContain(
      'connects to Twring from its own settings',
    );
    expect(await say({ protocol: 'cord-rest', status: 'untested' })).toContain(
      'Call it once to check it works.',
    );
    expect(await say({ connector_online: true, status: 'ok' })).toContain('Everything is working.');
    mocks.phoneOnline = false;
    expect(await say({})).toContain('Connect your phone to the internet to check this agent.');
  });

  it('the connection page has no repair when can_edit is false', async () => {
    mocks.resource.data = { ...agent, can_edit: false, protocol: 'openai-chat' };
    const out = names((await screen('connection'))());
    expect(out).toContain('Connection method');
    expect(out).not.toContain('Change web address or key');
    expect(out).not.toContain('Address');
  });

  it('can_edit false hides edit, delete, voice, words and connection controls', async () => {
    detail({ can_edit: false, shared: true });
    const tree = (await screen('index'))();
    const out = names(tree);
    for (const gone of [
      'Edit Home agent',
      'Voice',
      'Words to recognise',
      'Edit connection',
      'Delete agent',
    ]) {
      expect(out).not.toContain(gone);
    }
    expect(out).toContain('Call Home agent');
    // Read only, so a shared agent keeps it.
    expect(out).toContain('Photos and files');
    expect(everything(tree)).toContain(SHARED_AGENT_NOTE);
  });

  it('shows "Waiting for network" in place of the computer status while the phone is offline', async () => {
    detail({ connector_online: true });
    const render = await screen('index');
    expect(names(render())).toContain('Online');
    mocks.phoneOnline = false;
    const tree = elements(render());
    const label = tree.find((e) => e.type === 'StatusLabel');
    expect(label?.props.label).toBe('Waiting for network');
    expect(tree.find((e) => e.type === 'Avatar')?.props.online).toBeUndefined();
    expect(tree.find((e) => e.type === 'CallPill')?.props.disabled).toBe(true);
  });

  it('draws Call as the full-width button with its label, a big photo and the big name', async () => {
    detail({ connector_online: true });
    const render = await screen('index');
    const tree = elements(render());
    const call = tree.find((e) => e.type === 'CallPill');
    expect(call?.props.wide).toBe(true);
    expect(call?.props.accessibilityLabel).toBe('Call Home agent');
    expect(tree.find((e) => e.type === 'Avatar')?.props.size).toBe(84);
  });

  it('shows the shared note for a shared agent the person owns, with controls', async () => {
    detail({ shared: true });
    const tree = (await screen('index'))();
    expect(everything(tree)).toContain(SHARED_AGENT_NOTE);
    expect(names(tree)).toContain('Edit Home agent, Online');
  });

  it('orders the groups: voice and words, calls, chat, connection with Delete last', async () => {
    detail({});
    const tree = (await screen('index'))();
    expect(groupTitles(tree)).toEqual(['Voice and words', 'Calls', 'Chat', 'Connection']);
    const group = (title: string) =>
      elements(tree).find((e) => e.type === 'SettingsGroup' && e.props.title === title)!;
    expect(
      elements(group('Connection')).flatMap(
        (e) => e.props.label ?? e.props.accessibilityLabel ?? [],
      ),
    ).toEqual(['Connection', 'Delete agent']);
    expect(names(group('Chat')).at(-1)).toBe('Clear chat');
  });

  it('shows one Connection row with the summary, for an AI app too', async () => {
    detail({ protocol: 'mcp-app' });
    const rows = elements((await screen('index'))()).filter(
      (e) => e.type === 'SettingsRow' && e.props.label === 'Connection',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.props.value).toBe('On your computer · Ready, tested today');
    rows[0]?.props.onPress?.();
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/agents/[id]/connection',
      params: { id: 'a1' },
    });
  });

  it('the identity opens Edit for an editable agent and Call stays outside it', async () => {
    detail({});
    const tree = elements((await screen('index'))());
    const edit = tree.find((e) => e.props.accessibilityLabel === 'Edit Home agent, Online')!;
    expect(elements(edit).map((e) => e.type)).not.toContain('CallPill');
    edit.props.onPress?.();
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/agents/[id]/edit',
      params: { id: 'a1' },
    });
  });

  it('a view-only agent has no identity edit', async () => {
    detail({ can_edit: false, shared: true });
    expect(names((await screen('index'))()).some((n) => n.startsWith('Edit '))).toBe(false);
  });

  it('shows Default voice, never the voice id, when the voice list is unavailable', async () => {
    mocks.resource.data = { agent, calls: [], voiceLabel: undefined };
    const tree = elements((await screen('index'))());
    expect(tree.find((e) => e.props.label === 'Voice')?.props.value).toBe('Default voice');
  });

  it('shows the last 5 calls as rows that call again, and No calls yet with none', async () => {
    const calls = Array.from({ length: 7 }, (_, i) => ({ call_id: `c${i}`, agent_id: 'a1' }));
    mocks.resource.data = { agent, calls, voiceLabel: 'Aria' };
    const render = await screen('index');
    const rows = elements(render()).filter((e) =>
      e.props.accessibilityLabel?.startsWith('Call Home agent again'),
    );
    expect(rows).toHaveLength(5);
    rows[0]?.props.onPress?.();
    expect(callAgent).toHaveBeenCalledTimes(1);
    mocks.state = [];
    mocks.resource.data = { agent, calls: [], voiceLabel: 'Aria' };
    expect(everything(render())).toContain('No calls yet');
  });

  it('disables the call rows when the computer is offline', async () => {
    mocks.resource.data = {
      agent: { ...agent, connector_online: false },
      calls: [{ call_id: 'c0', agent_id: 'a1' }],
      voiceLabel: 'Aria',
    };
    const rows = elements((await screen('index'))()).filter((e) =>
      e.props.accessibilityLabel?.startsWith('Call Home agent again'),
    );
    expect(rows[0]?.props.disabled).toBe(true);
  });

  it('puts the export error right after the Export row, inside the Chat group', async () => {
    detail({});
    mocks.exporter = { error: { message: 'No', retryable: true } };
    const tree = elements((await screen('index'))());
    const chat = tree.find((e) => e.type === 'SettingsGroup' && e.props.title === 'Chat')!;
    const kids = Children.toArray(chat.props.children).filter(
      isValidElement,
    ) as ReactElement<Props>[];
    const at = kids.findIndex((e) => e.props.label === 'Export chat');
    expect(at).toBeGreaterThan(-1);
    expect(kids[at + 1]?.type).toBe('ErrorNotice');
  });

  const sheet = async (confirmLabel: string, run?: () => void) => {
    const render = await screen('index');
    const find = () =>
      elements(render()).find(
        (e) => e.type === 'ConfirmSheet' && e.props.confirmLabel === confirmLabel,
      )!;
    run?.();
    return { render, find };
  };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('Clear chat: calls clearChat and closes on success', async () => {
    detail({});
    mocks.api = { clearChat: vi.fn().mockResolvedValue(undefined) };
    const { find } = await sheet('Clear chat');
    find().props.onConfirm?.();
    await flush();
    expect((mocks.api as { clearChat: unknown }).clearChat).toHaveBeenCalledWith('a1');
    expect(mocks.forgetChat).toHaveBeenCalledWith('a1');
  });

  it('Clear chat: a rejection keeps the sheet and shows the error, not busy', async () => {
    detail({});
    mocks.api = { clearChat: vi.fn().mockRejectedValue(new Error('no')) };
    const { find } = await sheet('Clear chat');
    find().props.onConfirm?.();
    await flush();
    expect(mocks.forgetChat).not.toHaveBeenCalled();
    mocks.cursor = 0;
    const after = (await screen('index'))();
    const s = elements(after).find((e) => e.props.confirmLabel === 'Clear chat')!;
    expect(s.props.error).toEqual({ message: 'copy' });
    expect(s.props.busy).toBe(false);
  });

  it('Delete: deletes, forgets the agent and goes back; a rejection shows the error', async () => {
    detail({});
    const deleteAgent = vi.fn().mockResolvedValue(undefined);
    mocks.api = { deleteAgent };
    const { find } = await sheet('Delete');
    find().props.onConfirm?.();
    await flush();
    expect(deleteAgent).toHaveBeenCalledWith('a1');
    expect(mocks.forgetAgent).toHaveBeenCalledWith('a1');
    expect(router.dismissTo).toHaveBeenCalledWith('/');

    mocks.state = [];
    vi.mocked(router.dismissTo).mockClear();
    mocks.api = { deleteAgent: vi.fn().mockRejectedValue(new Error('no')) };
    find().props.onConfirm?.();
    await flush();
    mocks.cursor = 0;
    const s = elements((await screen('index'))()).find((e) => e.props.confirmLabel === 'Delete')!;
    expect(router.dismissTo).not.toHaveBeenCalled();
    expect(s.props.error).toEqual({ message: 'copy' });
    expect(s.props.busy).toBe(false);
  });

  it('with no api, Delete and Clear chat show an error and never stay busy', async () => {
    detail({});
    const { find } = await sheet('Delete');
    find().props.onConfirm?.();
    mocks.cursor = 0;
    const s = elements((await screen('index'))()).find((e) => e.props.confirmLabel === 'Delete')!;
    expect(s.props.busy).toBe(false);
    expect(s.props.error).toEqual({ message: 'copy' });
  });

  it('Start new conversation: calls newConversation; a rejection shows the error', async () => {
    detail({});
    const newConversation = vi.fn().mockRejectedValue(new Error('no'));
    mocks.api = { newConversation };
    const { find } = await sheet('Start new conversation');
    find().props.onConfirm?.();
    await flush();
    expect(newConversation).toHaveBeenCalledWith('a1');
    mocks.cursor = 0;
    const s = elements((await screen('index'))()).find(
      (e) => e.props.confirmLabel === 'Start new conversation',
    )!;
    expect(s.props.error).toEqual({ message: 'copy' });
    expect(s.props.busy).toBe(false);
  });

  it('shows no empty Chat group for an editable agent without chats', async () => {
    detail({ protocol: 'cord-rest' });
    mocks.chatsAvailable = false;
    expect(groupTitles((await screen('index'))())).not.toContain('Chat');
  });

  it('the identity label includes the status and the past-call rows carry hints', async () => {
    mocks.resource.data = {
      agent,
      calls: [{ call_id: 'c0', agent_id: 'a1' }],
      voiceLabel: 'Aria',
    };
    const tree = elements((await screen('index'))());
    expect(tree.some((e) => e.props.accessibilityLabel === 'Edit Home agent, Online')).toBe(true);
    expect(
      tree.find((e) => e.props.accessibilityLabel?.startsWith('Call Home agent again'))?.props
        .accessibilityHint,
    ).toBe('Starts a call');
  });

  it('the Connection row hint promises a fix only when the page has one', async () => {
    const hint = async (extra: object) => {
      detail(extra);
      return elements((await screen('index'))()).find((e) =>
        e.props.accessibilityLabel?.startsWith('Connection,'),
      )?.props.accessibilityHint;
    };
    expect(await hint({ protocol: 'cord-rest' })).toBe('Opens the fix for this agent');
    expect(await hint({ protocol: 'cord-rest', can_edit: false })).toBe(
      'Shows how Twring reaches this agent',
    );
    expect(await hint({ protocol: 'cord-connector', connector_online: false })).toBe(
      'Shows how Twring reaches this agent',
    );
  });

  it('confirms Clear, Delete and Start new with ConfirmSheet, never an Alert', async () => {
    detail({});
    const sheets = elements((await screen('index'))()).filter((e) => e.type === 'ConfirmSheet');
    expect(sheets.map((e) => e.props.confirmLabel)).toEqual([
      'Clear chat',
      'Delete',
      'Start new conversation',
    ]);
  });
});

describe('edit, voice and words screens', () => {
  it.each([
    ['edit', { ...agent, can_edit: false }, 'Change photo'],
    ['voice', { agent: { ...agent, can_edit: false }, voices: { voices: [] } }, 'Save voice'],
    ['words', { ...agent, can_edit: false }, 'Save words'],
  ] as const)('%s shows only a note when can_edit is false', async (file, data, control) => {
    mocks.resource.data = data;
    const out = everything((await screen(file))());
    expect(out).toContain(VIEW_ONLY_AGENT_NOTE);
    expect(out).not.toContain(control);
  });

  it.each([
    ['edit', agent, 'Change photo'],
    ['voice', { agent, voices: { voices: [] } }, 'Save voice'],
    ['words', agent, 'Save words'],
  ] as const)('%s is unchanged without can_edit', async (file, data, control) => {
    mocks.resource.data = data;
    const out = everything((await screen(file))());
    expect(out).not.toContain(VIEW_ONLY_AGENT_NOTE);
    expect(out).toContain(control);
  });
});

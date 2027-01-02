import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import type { ThreadMessage } from '@twring/contracts';
import { beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { OpenedMessage } from '../e2e/sealed-thread';

/**
 * The chat screen's wiring (C3 #11 P3c): an ordinary chat must look and behave as before, and a
 * private chat must show its label, hold a voice note for "Send anyway" and draw sealed bubbles.
 */
const mocks = vi.hoisted(() => {
  const chat: Record<string, unknown> & { sendVoice: Mock; send: Mock } = {
    sendVoice: vi.fn(),
    send: vi.fn(),
  };
  const agent: Record<string, unknown> = { id: 'agt_a', name: 'Hermes', messages: [] };
  const consent = {
    given: undefined as boolean | undefined,
    latest: { current: undefined as boolean | undefined },
    give: vi.fn(),
  };
  const call: unknown = undefined;
  return {
    state: [] as unknown[],
    cursor: 0,
    deleted: [] as string[],
    chat,
    consent,
    phoneOnline: true,
    loadError: undefined as undefined | { message: string; retryable: boolean; network?: boolean },
    platform: { OS: 'android' },
    tasks: [] as unknown[],
    commands: [{ name: 'help', description: 'Show help' }],
    draft: '',
    setDraft: vi.fn(),
    dismissKeyboard: vi.fn(),
    effects: [] as (() => unknown)[],
    focusEffects: [] as (() => unknown)[],
    call,
    params: { agentId: 'agt_a' },
    agent,
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useCallback: (fn: unknown) => fn,
    useMemo: (fn: () => unknown) => fn(),
    useRef: (current: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state)) mocks.state[slot] = { current };
      return mocks.state[slot];
    },
    useEffect: (run: () => unknown) => void mocks.effects.push(run),
    useState: (initial: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state))
        mocks.state[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      return [
        mocks.state[slot],
        (next: unknown) => {
          mocks.state[slot] =
            typeof next === 'function'
              ? (next as (v: unknown) => unknown)(mocks.state[slot])
              : next;
        },
      ];
    },
  };
});
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: vi.fn() }) },
  StyleSheet: { create: (styles: unknown) => styles },
  AccessibilityInfo: {
    announceForAccessibilityWithOptions: vi.fn(),
    announceForAccessibility: vi.fn(),
  },
  Alert: { alert: vi.fn() },
  FlatList: 'FlatList',
  Keyboard: { dismiss: mocks.dismissKeyboard },
  Platform: mocks.platform,
  Share: { share: vi.fn() },
  Pressable: 'Pressable',
  Text: 'Text',
  View: 'View',
}));
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  KeyboardGestureArea: 'KeyboardGestureArea',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));
vi.mock('@/theme/edges', () => ({ bottomEdge: (inset: number) => inset - 14 }));
vi.mock('expo-router', () => ({
  router: {
    push: vi.fn(),
    back: vi.fn(),
    replace: vi.fn(),
    canGoBack: vi.fn(() => true),
    setParams: vi.fn(),
  },
  useLocalSearchParams: () => mocks.params,
  useFocusEffect: (run: () => unknown) => void mocks.focusEffects.push(run),
}));
vi.mock('@/agents/agent-cache', () => ({ savedAgents: {} }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(() => Promise.resolve()),
  notificationAsync: vi.fn(() => Promise.resolve()),
  NotificationFeedbackType: { Error: 'error' },
}));
vi.mock('expo-file-system', () => ({
  File: class {
    constructor(private uri: string) {}
    delete() {
      mocks.deleted.push(this.uri);
    }
  },
}));
vi.mock('@/agents/labels', () => ({
  agentStatusFor: () => ({ label: 'Online' }),
  callRefusal: () => undefined,
}));
vi.mock('@/net/load-notices', () => import('../net/load-notices'));
vi.mock('@/hooks/useTopInset', () => ({ useTopInset: () => 0 }));
vi.mock('@/threads/chat-store', () => import('./chat-store'));
vi.mock('@/text/reveal', () => import('../text/reveal'));
vi.mock('@/threads/chat-nav', () => import('./chat-nav'));
vi.mock('@/threads/notices', () => import('./notices'));
vi.mock('@/net/usePhoneOnline', () => ({
  PHONE_OFFLINE_LABEL: 'Waiting for network',
  usePhoneOnline: () => mocks.phoneOnline,
}));
vi.mock('@/agents/ai-app', () => ({
  aiAppEmptyChat: () => '',
  canCall: () => true,
  isAiApp: (agent?: { protocol?: string }) => agent?.protocol === 'mcp-app',
  showComputerCallHint: () => false,
}));
vi.mock('@/threads/auto-listen', () => ({ autoListenTarget: () => undefined }));
vi.mock('@/api', () => ({ ApiError: class {}, twringApi: () => undefined }));
vi.mock('@/api/errors', () => ({
  apiErrorCopy: () => ({ message: 'This chat is private. Update Twring to send messages in it.' }),
}));
vi.mock('@/call/call-agent', () => ({ callAgent: vi.fn() }));
vi.mock('@/call/session', () => ({
  callController: () => undefined,
  useCallView: () => ({ call: mocks.call }),
}));
vi.mock('@/call/on-call', () => ({ useOnCall: () => ({ active: false }) }));
vi.mock('@twring/contracts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isActive: (call: unknown) => call !== undefined,
}));
for (const [path, name] of [
  ['Avatar', 'Avatar'],
  ['ComputerCallHint', 'ComputerCallHint'],
  ['chat/Bubble', 'Bubble'],
  ['chat/ApprovalSheet', 'ApprovalSheet'],
  ['chat/ChatApproval', 'ChatApproval'],
  ['chat/ChatChoice', 'ChatChoice'],
  ['chat/CommandMenu', 'CommandMenu'],
  ['chat/CallCard', 'CallCard'],
  ['chat/CallTasks', 'CallTasks'],
  ['chat/CallTranscript', 'CallTranscript'],
  ['chat/Composer', 'Composer'],
  ['chat/DateSeparator', 'DateSeparator'],
  ['chat/LinkSheet', 'LinkSheet'],
  ['chat/Notice', 'Notice'],
  ['chat/SealedAttachments', 'SealedAttachments'],
  ['chat/WorkBar', 'WorkBar'],
  ['chat/WorkingRow', 'StreamingReply'],
  ['chat/WorkSheet', 'WorkSheet'],
  ['CallButton', 'CallButton'],
  ['OnCallChip', 'OnCallChip'],
  ['ErrorNotice', 'ErrorNotice'],
  ['GhostButton', 'GhostButton'],
  ['HelpButton', 'HelpButton'],
  ['IconButton', 'IconButton'],
  ['Skeleton', 'Skeleton'],
] as const)
  vi.doMock(`@/components/${path}`, () => ({ [name]: name }));
vi.mock('@/components/chat/NewReplyPill', () => ({
  NewReplyPill: 'NewReplyPill',
  UnreadDivider: 'UnreadDivider',
}));
vi.mock('@/components/chat/StatusLine', () => ({
  StatusLine: 'StatusLine',
  STATUS_LINE_ROOM: 48,
}));
vi.mock('@/components/BackSwipe', () => ({
  SwipeArea: 'SwipeArea',
  useBackAction: () => ({ native: false, js: true, skipEdge: 32, run: vi.fn() }),
}));
vi.mock('@/components/ReportSheet', () => ({ ReportSheet: 'ReportSheet' }));
vi.mock('@/components/chat/SelectTextScreen', () => ({ SelectTextScreen: 'SelectTextScreen' }));
vi.mock('@/components/chat/after-sheet', () => import('../components/chat/after-sheet'));
vi.mock('@/components/chat/MessageActions', () => ({
  MessageActionSheet: 'MessageActionSheet',
  ReplyBar: 'ReplyBar',
}));
vi.mock('@/components/chat/ListenButton', () => ({
  ListenButton: 'ListenButton',
  stopMessageSpeech: vi.fn(),
}));
vi.mock('@/components/chat/PrivateChat', () => ({
  PrivateBanner: 'PrivateBanner',
  VoiceNoteWarning: 'VoiceNoteWarning',
}));
vi.mock('@/components/chat/status-line', async () => ({
  statusLineContent: (input: unknown) => input,
  latestOwn: (await import('../components/chat/status-line')).latestOwn,
}));
vi.mock('@/e2e/private-state', () => import('../e2e/private-state'));
vi.mock('@/e2e/devices', () => import('../e2e/devices'));
vi.mock('@/hooks/useVoiceConsent', () => ({ useVoiceConsent: () => mocks.consent }));
vi.mock('@/hooks/useNow', () => ({ useNow: () => Date.parse('2026-11-25T12:00:00Z') }));
vi.mock('@/platform/ring', () => ({
  ringPlatform: { clearMessages: vi.fn(), setVisibleChat: vi.fn() },
}));
vi.mock('@/hooks/useResource', () => ({
  STATUS_POLL_MS: 1,
  useResource: () => ({
    data: mocks.agent,
    loading: false,
    error: mocks.loadError,
    reload: () => undefined,
  }),
}));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({}),
}));
vi.mock('@/threads/chats', () => ({
  chatController: () => undefined,
  useChat: () => mocks.chat,
  useAgentTasks: () => mocks.tasks,
  useAgentCommands: () => mocks.commands,
  useDraft: () => [mocks.draft, mocks.setDraft],
}));
vi.mock('@/threads/scroll-state', () => ({
  firstUnreadSeq: () => undefined,
  initialPill: { show: false, count: 0 },
  nextPill: (p: unknown) => p,
  pillLabel: () => '',
  replyIds: () => [],
  shouldAnnounce: () => false,
}));
vi.mock('@/threads/presentation', async () => ({
  ...(await import('./presentation')),
  callDuration: () => '0:05',
  dateLabel: () => 'Today',
  messageStatus: () => '',
}));
vi.mock('@/threads/tasks', () => import('./tasks'));
vi.mock('@/threads/after-call', () => import('./after-call'));
vi.mock('@/components/chat/FromTwringCard', () => ({ FromTwringCard: 'FromTwringCard' }));
vi.mock('@/threads/message-actions', () => import('./message-actions'));
vi.mock('@/threads/outbox', () => import('./outbox'));

let ChatScreen: () => ReactElement;
beforeAll(async () => {
  ChatScreen = (await import('../app/chats/[agentId]')).default;
});

type Props = Record<string, unknown> & { children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...Children.toArray(node.props.children).flatMap(elements)];
}
const at = '2026-11-25T10:00:00.000Z';
const base = { agent_id: 'agt_a', created_at: at, updated_at: at };
const userText = (id: string, seq: number, text: string): ThreadMessage =>
  ({
    ...base,
    id,
    seq,
    rev: seq,
    kind: 'user_text',
    text,
    status: 'answered',
  }) as unknown as ThreadMessage;
const agentText = (id: string, seq: number, text: string): ThreadMessage =>
  ({ ...base, id, seq, rev: seq, kind: 'agent_text', text }) as ThreadMessage;
const sealed = (id: string, seq: number, author: 'user' | 'agent'): ThreadMessage =>
  ({ ...base, id, seq, rev: seq, kind: 'sealed', author, sealed: [] }) as unknown as ThreadMessage;

function setChat(input: { private: boolean; messages: ThreadMessage[]; opened?: OpenedMessage[] }) {
  mocks.chat = {
    state: { messages: input.messages, maxRev: 0, progress: undefined },
    pending: [],
    private: input.private,
    opened: input.opened,
    pairAgain: false,
    privateNotice: undefined,
    privateRemoved: false,
    undelivered: new Set<string>(),
    filesAvailable: true,
    starsAvailable: !input.private,
    setStar: vi.fn(() => Promise.resolve()),
    send: vi.fn(),
    sendFiles: vi.fn(),
    sendVoice: vi.fn(),
    retry: vi.fn(),
    discard: vi.fn(),
    stop: vi.fn(),
    loadOlder: vi.fn(),
    loadUntil: vi.fn(() => Promise.resolve('found')),
    deleteMessage: vi.fn(),
    decideApproval: vi.fn(),
    answerChoice: vi.fn(),
  };
}
function render() {
  mocks.cursor = 0;
  mocks.effects = [];
  mocks.focusEffects = [];
  const all = elements(ChatScreen());
  const list = all.find((e) => e.type === 'FlatList');
  const rows = (list?.props.data ?? []) as { kind: string }[];
  const renderItem = list?.props.renderItem as (arg: { item: unknown }) => ReactNode;
  const items = rows.flatMap((item) => elements(renderItem({ item })));
  return { all, items };
}
const of = (all: ReactElement<Props>[], type: string) => all.filter((e) => e.type === type);
const composer = (all: ReactElement<Props>[]) =>
  of(all, 'Composer')[0].props as { onVoiceSend: (uri: string, ms: number) => void };

const gave = vi.fn(() => {
  mocks.consent.given = true;
  mocks.consent.latest.current = true;
});
function setConsent(given: boolean | undefined) {
  mocks.consent.given = given;
  mocks.consent.latest.current = given;
  mocks.consent.give = gave;
}
beforeEach(() => {
  mocks.state = [];
  mocks.deleted = [];
  mocks.phoneOnline = true;
  mocks.loadError = undefined;
  mocks.tasks = [];
  mocks.call = undefined;
  mocks.draft = '';
  mocks.setDraft.mockClear();
  mocks.params = { agentId: 'agt_a' };
  mocks.agent = { id: 'agt_a', name: 'Hermes', messages: [] };
  setConsent(undefined);
  gave.mockClear();
});

describe("the header follows the phone's own network", () => {
  beforeEach(() => setChat({ private: false, messages: [] }));
  const subtitle = (all: ReactElement<Props>[]) =>
    of(all, 'Text').find((t) => t.props.ellipsizeMode === 'tail')?.props.children;

  it("shows the computer's status while the phone is online", () => {
    const { all } = render();
    expect(subtitle(all)).toBe('Online');
    expect(of(all, 'Avatar')[0].props.online).toBe(true);
    expect(of(all, 'CallButton')[0].props.disabled).toBe(false);
  });

  it('an offline computer shows the Agents row words and a Help button where Call was', () => {
    mocks.agent = { ...mocks.agent, protocol: 'cord-connector', connector_online: false };
    const { all } = render();
    expect(subtitle(all)).toBe('Offline: check your computer is on');
    expect(of(all, 'CallButton')).toHaveLength(0);
    expect(of(all, 'HelpButton')[0].props).toMatchObject({ name: 'Hermes' });
  });

  it('keeps clear of the bottom bar, and the status may take two lines', () => {
    const { all } = render();
    expect(all[0]?.props.style).toContainEqual(expect.objectContaining({ paddingBottom: 20 }));
    expect(of(all, 'Text').find((t) => t.props.ellipsizeMode === 'tail')?.props.numberOfLines).toBe(
      2,
    );
  });

  it('shows "Waiting for network" and no presence dot while the phone is offline', () => {
    mocks.phoneOnline = false;
    const { all } = render();
    expect(subtitle(all)).toBe('Waiting for network');
    expect(of(all, 'Avatar')[0].props.online).toBeUndefined();
    expect(of(all, 'CallButton')[0].props.disabled).toBe(true);
  });

  it('says why an empty chat is empty with no internet, and stays quiet over messages', () => {
    mocks.phoneOnline = false;
    mocks.loadError = { message: "Can't connect right now", retryable: true, network: true };
    expect(of(render().all, 'ErrorNotice')).toHaveLength(1);

    mocks.state = [];
    setChat({ private: false, messages: [agentText('m1', 1, 'hello')] });
    expect(of(render().all, 'ErrorNotice')).toHaveLength(0);
  });
});

describe('an ordinary chat (flag on or off) is unchanged', () => {
  beforeEach(() =>
    setChat({
      private: false,
      messages: [userText('m1', 1, 'hello'), agentText('m2', 2, 'hi there')],
    }),
  );

  it('shows no Private banner and no "Sent through Twring" mark', () => {
    const { all, items } = render();
    expect(of(all, 'PrivateBanner')).toHaveLength(0);
    for (const bubble of of(items, 'Bubble')) expect(bubble.props.caption).toBeUndefined();
    expect(JSON.stringify(all)).not.toContain('Private');
  });

  it('renders the messages as before, with the player ready under the agent reply', () => {
    const { items } = render();
    expect(of(items, 'Bubble').map((b) => [b.props.text, b.props.sender, b.props.muted])).toEqual([
      ['hi there', 'Hermes', undefined],
      ['hello', 'You', undefined],
    ]);
    expect(of(items, 'ListenButton').map((b) => b.props.messageId)).toEqual(['m2']);
  });

  const act = (id: string, action: string) => {
    const bubble = of(render().items, 'Bubble').find((b) => b.props.text === id)!;
    (bubble.props.onAction as (name: string) => void)(action);
  };
  const choose = (action: string) => {
    const bubble = of(render().items, 'Bubble').find((b) => b.props.text === 'hi there')!;
    (bubble.props.onLongPress as () => void)();
    const sheet = of(render().all, 'MessageActionSheet')[0];
    (sheet.props.onChoose as (name: string) => void)(action);
    return sheet.props.onDismiss as () => void;
  };
  const player = () => of(render().items, 'ListenButton')[0].props.playRequest;

  it('Twring’s message after a call is a card, never the person’s own bubble', () => {
    const asked = (status: string): ThreadMessage =>
      ({
        ...userText('t1', 1, 'From Twring, after your call. Still to do:\n- Call the bank'),
        auto: 'after_call',
        status,
      }) as ThreadMessage;
    setChat({ private: false, messages: [asked('answered'), agentText('m2', 2, 'Done.')] });
    const { items } = render();
    const card = of(items, 'FromTwringCard')[0];
    expect(card.props).toMatchObject({ name: 'Hermes' });
    expect((card.props.actions as { name: string }[]).map((a) => a.name)).toEqual([
      'copy',
      'delete',
    ]);
    expect(of(items, 'Bubble').map((b) => b.props.own)).toEqual([false]);

    mocks.state = [];
    setChat({ private: false, messages: [asked('interrupted')] });
    const again = of(render().items, 'Notice').find((n) => n.props.action === 'Ask again');
    expect(again?.props.text).toContain('Interrupted');
  });

  it('Listen in the menu starts the player under that message, each time it is chosen', () => {
    expect(player()).toBeUndefined();
    act('hi there', 'listen');
    expect(player()).toBe(1);
    act('hi there', 'listen');
    expect(player()).toBe(2);
    act('hello', 'listen');
    expect(player()).toBe(2);
  });

  it('Select text and Report open at once on Android', () => {
    choose('select');
    expect(of(render().all, 'SelectTextScreen')[0].props.text).toBe('hi there');
    choose('report');
    expect(of(render().all, 'ReportSheet')[0].props.target).toMatchObject({ messageId: 'm2' });
  });

  it('on an iPhone they wait until the menu is gone; from a screen reader they do not', () => {
    mocks.platform.OS = 'ios';
    try {
      const gone = choose('select');
      const shown = () => of(render().all, 'SelectTextScreen')[0].props.text;
      expect(of(render().all, 'MessageActionSheet')[0].props.target).toBeUndefined();
      expect(shown()).toBeUndefined();
      gone();
      expect(shown()).toBe('hi there');
      act('hello', 'select');
      expect(shown()).toBe('hello');
      const reportGone = choose('report');
      expect(of(render().all, 'ReportSheet')[0].props.target).toBeUndefined();
      reportGone();
      expect(of(render().all, 'ReportSheet')[0].props.target).toMatchObject({ messageId: 'm2' });
    } finally {
      mocks.platform.OS = 'android';
    }
  });

  it('Star goes to the server and a refusal is said plainly', async () => {
    const { Alert } = await import('react-native');
    act('hi there', 'star');
    expect(mocks.chat.setStar).toHaveBeenCalledWith('m2', true);
    mocks.chat.setStar = vi.fn(() => Promise.reject(new Error('no')));
    act('hi there', 'star');
    await Promise.resolve();
    await Promise.resolve();
    expect(Alert.alert).toHaveBeenLastCalledWith("Couldn't star this message", expect.any(String));
  });

  it('shows a star only where the server keeps them', () => {
    const starred = { ...agentText('m2', 2, 'hi there'), starred: true } as ThreadMessage;
    setChat({ private: false, messages: [starred] });
    const bubble = () => of(render().items, 'Bubble')[0].props;
    expect(bubble().starred).toBe(true);
    expect(bubble().actions).toContainEqual({ name: 'unstar', label: 'Unstar' });
    mocks.chat.starsAvailable = false;
    expect(bubble().starred).toBe(false);
    expect(JSON.stringify(bubble().actions)).not.toContain('star');
  });

  it('sends a voice note at once, with no warning', () => {
    const first = render();
    expect(of(first.all, 'Composer')[0]?.props.askBeforeVoice).toBe(false);
    composer(first.all).onVoiceSend('file:///v.m4a', 4000);
    expect(mocks.chat.sendVoice).toHaveBeenCalledWith('file:///v.m4a', 4000, undefined);
    expect(of(render().all, 'VoiceNoteWarning')).toHaveLength(0);
  });

  it('a reply still sends only the message id: the server builds the quote', () => {
    const { items } = render();
    const agentBubble = of(items, 'Bubble').find((b) => b.props.text === 'hi there')!;
    (agentBubble.props.onAction as (name: string) => void)('reply');
    const again = render();
    expect(of(again.all, 'ReplyBar')[0]?.props).toMatchObject({ text: 'hi there' });
    mocks.chat.send = vi.fn();
    // The draft is empty in this mock; send a voice note in reply instead, by id only.
    composer(again.all).onVoiceSend('file:///r.m4a', 1000);
    expect(mocks.chat.sendVoice).toHaveBeenCalledWith('file:///r.m4a', 1000, 'm2');
  });
});

describe('a private chat', () => {
  it('removed by another phone: an unanswered message says not delivered, the rest stays hidden', () => {
    setChat({ private: true, messages: [sealed('s1', 1, 'user'), sealed('s2', 2, 'agent')] });
    mocks.chat.privateRemoved = true;
    mocks.chat.undelivered = new Set(['s1']);
    const bubbles = of(render().items, 'Bubble');
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0].props).toMatchObject({ text: 'Not delivered', own: true, muted: true });
  });

  it('a key notice offers "Pair again", which opens pairing, never "Try again"', () => {
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    mocks.chat.privateNotice = 'Your computer was set up again, scan to continue';
    const notice = of(render().all, 'ErrorNotice')[0];
    expect(notice.props).toMatchObject({
      actionLabel: 'Pair again',
      error: { message: 'Your computer was set up again, scan to continue' },
    });
  });

  it('shows exactly the full label while every message is sealed', () => {
    setChat({
      private: true,
      messages: [sealed('s1', 1, 'user'), sealed('s2', 2, 'agent')],
      opened: [
        { id: 's1', author: 'user', state: 'ok', text: 'secret question' },
        { id: 's2', author: 'agent', state: 'couldnt_open' },
      ],
    });
    const { all, items } = render();
    expect(of(all, 'PrivateBanner').map((b) => b.props.label)).toEqual([
      'Private: only your phone and your computer can read this',
    ]);
    const bubbles = of(items, 'Bubble').map((b) => [b.props.text, b.props.muted, b.props.own]);
    expect(bubbles).toEqual([
      ["Couldn't open this message", true, false],
      ['secret question', false, true],
    ]);
    // No Listen on sealed bubbles (builder ruling).
    expect(of(items, 'ListenButton')).toHaveLength(0);
    // An unopenable message offers no actions.
    const muted = of(items, 'Bubble').find((b) => b.props.muted)!;
    expect(muted.props.actions).toEqual([]);
  });

  it('switches the label and marks a plain message when one is present', () => {
    setChat({
      private: true,
      messages: [userText('m1', 1, 'old plain'), sealed('s2', 2, 'agent')],
      opened: [{ id: 's2', author: 'agent', state: 'ok', text: 'opened' }],
    });
    const { all, items } = render();
    expect(of(all, 'PrivateBanner')[0]?.props.label).toBe(
      'Private, except messages marked as sent through Twring',
    );
    const plain = of(items, 'Bubble').find((b) => b.props.text === 'old plain')!;
    expect(plain.props.caption).toBe('Sent through Twring');
  });

  it("shows one quiet row per gap in the computer's messages, with the exact copy", () => {
    setChat({
      private: true,
      messages: [sealed('s1', 1, 'agent'), sealed('s5', 5, 'agent'), sealed('s9', 9, 'agent')],
      opened: [
        { id: 's1', author: 'agent', state: 'ok', text: 'one' },
        { id: 's5:gap', state: 'missing_before', missing: 3 },
        { id: 's5', author: 'agent', state: 'ok', text: 'five' },
        { id: 's9:gap', state: 'missing_before', missing: 1 },
        { id: 's9', author: 'agent', state: 'ok', text: 'nine' },
      ],
    });
    const { items } = render();
    const copy = 'A message from your computer is missing here.';
    expect(of(items, 'Notice').map((n) => n.props.text)).toEqual([copy, copy]);
    expect(items.filter((e) => e.props.accessibilityLabel === copy)).toHaveLength(2);
    // The row sits just before (above) the message that follows the gap.
    const order = items
      .filter((e) => e.type === 'Notice' || e.type === 'Bubble')
      .map((e) => (e.type === 'Notice' ? 'gap' : e.props.text));
    expect(order).toEqual(['gap', 'nine', 'gap', 'five', 'one']);
  });

  it('a reply stopped before the agent said anything draws no bubble but keeps its gap row', () => {
    setChat({
      private: true,
      messages: [sealed('s1', 1, 'agent'), sealed('s5', 5, 'agent')],
      opened: [
        { id: 's1', author: 'agent', state: 'ok', text: 'one' },
        { id: 's5:gap', state: 'missing_before', missing: 3 },
        { id: 's5', author: 'agent', state: 'ok', text: '' },
      ],
    });
    const { items } = render();
    expect(of(items, 'Bubble').map((b) => b.props.text)).toEqual(['one']);
    expect(of(items, 'Notice').map((n) => n.props.text)).toEqual([
      'A message from your computer is missing here.',
    ]);
  });

  it('shows the interrupted notice, with Ask again, under an own private message', () => {
    const own = { ...sealed('s1', 1, 'user'), status: 'interrupted' } as unknown as ThreadMessage;
    setChat({
      private: true,
      messages: [own],
      opened: [{ id: 's1', author: 'user', state: 'ok', text: 'do it' }],
    });
    const notices = of(render().items, 'Notice');
    expect(notices).toHaveLength(1);
    expect(notices[0].props.text).toBe(
      'Interrupted: Hermes may have started this. Its answer will appear here if it finishes.',
    );
    expect(notices[0].props.action).toBe('Ask again');
    expect(typeof notices[0].props.onPress).toBe('function');
  });

  it('an interrupted private message that could not be opened has the notice but no action', () => {
    const own = { ...sealed('s1', 1, 'user'), status: 'interrupted' } as unknown as ThreadMessage;
    setChat({
      private: true,
      messages: [own],
      opened: [{ id: 's1', author: 'user', state: 'couldnt_open' }],
    });
    const notices = of(render().items, 'Notice');
    expect(notices).toHaveLength(1);
    expect(notices[0].props.text).toMatch(/^Interrupted: Hermes may have started this/);
    expect(notices[0].props.action).toBeUndefined();
    expect(notices[0].props.onPress).toBeUndefined();
  });

  it("shows no gap row for the phone's own messages", () => {
    setChat({
      private: true,
      messages: [sealed('s1', 1, 'user'), sealed('s4', 4, 'user')],
      opened: [
        { id: 's1', author: 'user', state: 'ok', text: 'mine' },
        { id: 's4', author: 'user', state: 'ok', text: 'mine too' },
      ],
    });
    expect(of(render().items, 'Notice')).toHaveLength(0);
  });

  it('no consent: the mic asks, and after "Record" notes send at once', () => {
    setConsent(false);
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    const first = of(render().all, 'Composer')[0]?.props ?? {};
    expect(first.askBeforeVoice).toBe(true);
    (first.onVoiceConsent as () => void)();
    expect(mocks.consent.give).toHaveBeenCalledOnce();
    const after = render().all;
    expect(of(after, 'Composer')[0]?.props.askBeforeVoice).toBe(false);
    composer(after).onVoiceSend('file:///v.m4a', 3000);
    expect(mocks.chat.sendVoice).toHaveBeenCalledWith('file:///v.m4a', 3000, undefined, {
      serverReadable: true,
    });
    expect(of(render().all, 'VoiceNoteWarning')).toHaveLength(0);
    composer(render().all).onVoiceSend('file:///w.m4a', 2000);
    expect(mocks.chat.sendVoice).toHaveBeenCalledTimes(2);
    expect(of(render().all, 'VoiceNoteWarning')).toHaveLength(0);
  });

  it('consent still loading: the mic asks', () => {
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    expect(of(render().all, 'Composer')[0]?.props.askBeforeVoice).toBe(true);
  });

  it('consent stored: no card, notes send at once', () => {
    setConsent(true);
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    const all = render().all;
    expect(of(all, 'Composer')[0]?.props.askBeforeVoice).toBe(false);
    composer(all).onVoiceSend('file:///v.m4a', 3000);
    expect(mocks.chat.sendVoice).toHaveBeenCalledWith('file:///v.m4a', 3000, undefined, {
      serverReadable: true,
    });
  });

  it('turned private mid-recording: asks after recording, and "Send anyway" stores consent', () => {
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    composer(render().all).onVoiceSend('file:///v.m4a', 3000);
    expect(mocks.chat.sendVoice).not.toHaveBeenCalled();
    (of(render().all, 'VoiceNoteWarning')[0]?.props.onSend as () => void)();
    expect(mocks.consent.give).toHaveBeenCalledOnce();
    expect(mocks.chat.sendVoice).toHaveBeenCalledOnce();
  });

  it('holds a voice note until "Send anyway"', () => {
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    composer(render().all).onVoiceSend('file:///v.m4a', 3000);
    expect(mocks.chat.sendVoice).not.toHaveBeenCalled();
    const warning = of(render().all, 'VoiceNoteWarning')[0];
    (warning.props.onSend as () => void)();
    expect(mocks.chat.sendVoice).toHaveBeenCalledWith('file:///v.m4a', 3000, undefined, {
      serverReadable: true,
    });
    expect(of(render().all, 'VoiceNoteWarning')).toHaveLength(0);
    expect(mocks.deleted).toEqual([]);
  });

  it('"Don\'t send" deletes the recording and sends nothing', () => {
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    composer(render().all).onVoiceSend('file:///v.m4a', 3000);
    const warning = of(render().all, 'VoiceNoteWarning')[0];
    (warning.props.onCancel as () => void)();
    expect(mocks.chat.sendVoice).not.toHaveBeenCalled();
    expect(mocks.deleted).toEqual(['file:///v.m4a']);
    expect(of(render().all, 'VoiceNoteWarning')).toHaveLength(0);
  });

  it('a second recording while one is held does not leak the first file', () => {
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    composer(render().all).onVoiceSend('file:///one.m4a', 3000);
    composer(render().all).onVoiceSend('file:///two.m4a', 3000);
    expect(mocks.deleted).toContain('file:///one.m4a');
  });
});

describe('a failed send', () => {
  const failedVoice = (clientId: string, createdAt: string) => ({
    clientId,
    agentId: 'agt_a',
    text: 'Voice note',
    state: 'failed' as const,
    createdAt,
    voice: { uri: 'file:///v.m4a', durationMs: 3000 },
    error: { code: 'private_thread' },
    errorCode: 'private_thread',
  });
  const texts = (items: ReactElement<Props>[]) =>
    of(items, 'Text').flatMap((t) => Children.toArray(t.props.children).map(String));

  it('a voice note refused as private shows the plain copy, not the server text', () => {
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    mocks.chat.pending = [
      failedVoice('c1', '2026-11-25T09:00:00.000Z'),
      { ...failedVoice('c2', '2026-11-25T11:00:00.000Z'), state: 'sending' },
    ];
    const shown = texts(render().items);
    expect(shown).toContain(
      "Didn't go through: this chat is private. Record the voice note again.",
    );
    expect(shown.join(' ')).not.toContain('Update Twring');
  });

  it('an older failure wraps its message inside the screen next to Retry', () => {
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    mocks.chat.pending = [
      failedVoice('c1', '2026-11-25T09:00:00.000Z'),
      failedVoice('c2', '2026-11-25T10:00:00.000Z'),
    ];
    const error = of(render().items, 'Text').find((t) =>
      Children.toArray(t.props.children).map(String).join('').startsWith("Didn't go through"),
    )!;
    expect(error.props.style).toMatchObject({ flexShrink: 1 });
  });

  it('deletes a failed message from this phone after asking', async () => {
    const { Alert } = await import('react-native');
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    mocks.chat.pending = [failedVoice('c1', '2026-11-25T09:00:00.000Z')];
    const bubble = of(render().items, 'Bubble').find((b) => b.props.sender === 'You')!;
    (bubble.props.onAction as (name: string) => void)('delete');
    const alert = vi.mocked(Alert.alert).mock.calls.at(-1)!;
    expect(alert[0]).toBe('Delete message?');
    const buttons = alert[2] as { text: string; onPress?: () => void }[];
    buttons.find((b) => b.text === 'Delete')!.onPress!();
    expect(mocks.chat.discard).toHaveBeenCalledWith('c1');
  });

  it('a private_unsent item offers Delete, not Retry', async () => {
    const { Alert } = await import('react-native');
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    const unsent = (clientId: string, createdAt: string) => ({
      ...failedVoice(clientId, createdAt),
      voice: undefined,
      text: 'hello',
      error: undefined,
      errorCode: 'private_unsent',
    });
    mocks.chat.pending = [
      unsent('c1', '2026-11-25T09:00:00.000Z'),
      unsent('c2', '2026-11-25T11:00:00.000Z'),
    ];
    const { all, items } = render();
    const labels = (els: ReactElement<Props>[]) =>
      of(els, 'Pressable').map((p) => p.props.accessibilityLabel);
    // The older one is a row of its own; the newest sits in the status line.
    expect(labels(items)).toEqual(['Delete']);
    const row = of(items, 'Pressable')[0];
    (row.props.onPress as () => void)();
    const alert = vi.mocked(Alert.alert).mock.calls.at(-1)!;
    (alert[2] as { text: string; onPress?: () => void }[]).find((b) => b.text === 'Delete')!
      .onPress!();
    expect(mocks.chat.discard).toHaveBeenCalledWith('c1');
    // The line's own content is built by statusLineContent (tested there); here its Delete.
    const line = of(all, 'StatusLine')[0];
    (line.props.onDelete as (id: string) => void)('c2');
    const second = vi.mocked(Alert.alert).mock.calls.at(-1)!;
    (second[2] as { text: string; onPress?: () => void }[]).find((b) => b.text === 'Delete')!
      .onPress!();
    expect(mocks.chat.discard).toHaveBeenCalledWith('c2');
  });

  it('a lost recording offers Delete; a temporary failure offers Retry', async () => {
    const { Alert } = await import('react-native');
    setChat({ private: true, messages: [sealed('s1', 1, 'agent')], opened: [] });
    mocks.chat.pending = [
      {
        ...failedVoice('c1', '2026-11-25T09:00:00.000Z'),
        error: undefined,
        errorCode: 'voice_missing',
      },
      {
        ...failedVoice('c2', '2026-11-25T10:00:00.000Z'),
        error: undefined,
        errorCode: 'agent_offline',
      },
      { ...failedVoice('c3', '2026-11-25T11:00:00.000Z'), state: 'sending' },
    ];
    const { items } = render();
    const pressables = of(items, 'Pressable');
    // The list is drawn bottom-up: the newer failure comes first.
    expect(pressables.map((p) => p.props.accessibilityLabel)).toEqual(['Retry', 'Delete']);
    (pressables[1].props.onPress as () => void)();
    const alert = vi.mocked(Alert.alert).mock.calls.at(-1)!;
    expect(alert[0]).toBe('Delete message?');
    (alert[2] as { text: string; onPress?: () => void }[]).find((b) => b.text === 'Delete')!
      .onPress!();
    expect(mocks.chat.discard).toHaveBeenCalledWith('c1');
    expect(texts(items)).toContain(
      "Didn't go through: this recording is no longer on your phone. Record it again.",
    );
  });

  it('keeps a failed message where it was sent; a sending one stays at the end', () => {
    setChat({
      private: false,
      messages: [userText('m1', 1, 'hello'), agentText('m2', 2, 'hi there')],
    });
    (mocks.chat.state as { messages: ThreadMessage[] }).messages = [
      { ...userText('m1', 1, 'hello'), created_at: '2026-11-25T09:00:00.000Z' },
      { ...agentText('m2', 2, 'hi there'), created_at: '2026-11-25T11:00:00.000Z' },
    ];
    mocks.chat.pending = [
      failedVoice('late', '2026-11-25T10:00:00.000Z'),
      { ...failedVoice('now', '2026-11-25T08:00:00.000Z'), state: 'sending' },
    ];
    const list = of(render().all, 'FlatList')[0];
    const keys = (list.props.data as { key: string; kind: string }[])
      .filter((row) => row.kind === 'message' || row.kind === 'pending')
      .map((row) => row.key)
      .reverse();
    expect(keys).toEqual(['m1', 'late', 'm2', 'now']);
  });
});

describe('search hits and notices', () => {
  beforeEach(() =>
    setChat({
      private: false,
      messages: [userText('m1', 1, 'hello'), agentText('m2', 2, 'hi there')],
    }),
  );

  it('tints no message until a search hit has been found', () => {
    mocks.params = { agentId: 'agt_a', messageId: 'm1', seq: '1' } as typeof mocks.params;
    const { items } = render();
    for (const bubble of of(items, 'Bubble')) expect(bubble.props.highlighted).toBe(false);
  });

  it('shows at most one notice, in the slot above the message box', () => {
    expect(of(render().all, 'ErrorNotice')).toHaveLength(0);
    mocks.chat.privateNotice = 'Your computer was set up again, scan to continue';
    expect(of(render().all, 'ErrorNotice')).toHaveLength(1);
  });
});

describe('the work list', () => {
  const task = (extra: object = {}) => ({
    id: 'tsk_a',
    agent_id: 'agt_a',
    title: 'Book the "8 am" train',
    state: 'working',
    created_at: at,
    updated_at: at,
    ...extra,
  });
  const callCard = {
    ...base,
    id: 'c1',
    seq: 3,
    rev: 3,
    kind: 'call',
    call_id: 'call_1',
    duration_s: 60,
    outcome: 'completed',
  } as unknown as ThreadMessage;
  type SheetProps = Record<'onOpen' | 'onFix' | 'onAskToStop', (asked: unknown) => void> & {
    view?: unknown;
    runningMessageId?: string;
    onCall?: boolean;
    onStop: (id: string) => void;
  };
  const sheet = (all: ReactElement<Props>[]) => of(all, 'WorkSheet')[0].props as SheetProps;
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  let announce: Mock;
  beforeEach(async () => {
    const { AccessibilityInfo } = await import('react-native');
    announce = vi.mocked(AccessibilityInfo.announceForAccessibility);
    announce.mockClear();
    setChat({ private: false, messages: [userText('m1', 1, 'hello'), callCard] });
  });

  it('hands the tasks to the bar, and the bar opens the list', () => {
    mocks.tasks = [task()];
    const { all } = render();
    const bar = of(all, 'WorkBar')[0];
    expect(bar.props).toMatchObject({ name: 'Hermes', tasks: mocks.tasks });
    expect(sheet(all).view).toBeUndefined();
    (bar.props.onPress as () => void)();
    expect(sheet(render().all).view).toEqual({ step: 'list' });
  });

  it("shows a call's own tasks on its card, and a tap opens that task", () => {
    const mine = task({ source: { kind: 'call', call_id: 'call_1' } });
    mocks.tasks = [mine, task({ id: 'tsk_b', source: { kind: 'call', call_id: 'call_2' } })];
    const { items } = render();
    const section = of(items, 'CallTasks')[0];
    expect(section.props.tasks).toEqual([mine]);
    (section.props.onOpen as (t: unknown) => void)(mine);
    expect(sheet(render().all).view).toEqual({ step: 'task', taskId: 'tsk_a', fromList: false });
  });

  it('Fix this fills an empty message box, or goes in front of a draft, and asks for focus', () => {
    mocks.tasks = [task()];
    const first = render().all;
    expect(of(first, 'Composer')[0].props.focusRequest).toBe(0);
    sheet(first).onFix(task());
    expect(mocks.setDraft).toHaveBeenLastCalledWith('About "Book the 8 am train": ');
    mocks.draft = 'and milk';
    const second = render().all;
    expect(of(second, 'Composer')[0].props.focusRequest).toBe(1);
    sheet(second).onFix(task());
    expect(mocks.setDraft).toHaveBeenLastCalledWith('About "Book the 8 am train": and milk');
  });

  it('Ask to stop sends an ordinary chat message', () => {
    sheet(render().all).onAskToStop(task());
    expect(mocks.chat.send).toHaveBeenCalledWith('Please stop this: "Book the 8 am train"');
  });

  it('sends no stop message once a call with the agent is on', () => {
    const first = render().all;
    (of(first, 'CallButton')[0].props.onPress as () => void)();
    mocks.call = { status: 'LISTENING' };
    const props = sheet(render().all);
    expect(props.onCall).toBe(true);
    props.onAskToStop(task());
    expect(mocks.chat.send).not.toHaveBeenCalled();
  });

  it('closes when another screen comes in front', () => {
    mocks.tasks = [task()];
    (of(render().all, 'WorkBar')[0].props.onPress as () => void)();
    expect(sheet(render().all).view).toEqual({ step: 'list' });
    for (const run of mocks.focusEffects) (run() as (() => void) | undefined)?.();
    expect(sheet(render().all).view).toBeUndefined();
  });

  it('shows work from the moment the agent has the message; an AI app only reads it later', () => {
    const line = () =>
      of(render().all, 'StatusLine')[0].props as {
        content: { working: boolean };
        onStop: () => void;
      };
    const sent = { ...userText('m1', 1, 'hi'), status: 'sent' } as ThreadMessage;
    setChat({ private: false, messages: [sent] });
    expect(line().content.working).toBe(true);
    line().onStop();
    expect(mocks.chat.stop).toHaveBeenCalledWith('m1');
    setChat({ private: false, messages: [userText('m1', 1, 'hi')] });
    expect(line().content.working).toBe(false);
    mocks.agent = { ...mocks.agent, protocol: 'mcp-app' };
    setChat({ private: false, messages: [sent] });
    expect(line().content.working).toBe(false);
  });

  it('names the running answer, and Stop uses the existing stop', () => {
    (mocks.chat.state as Record<string, unknown>).progress = { messageId: 'm1', text: '' };
    const props = sheet(render().all);
    expect(props.runningMessageId).toBe('m1');
    props.onStop('m1');
    expect(mocks.chat.stop).toHaveBeenCalledWith('m1');
  });

  it('Open in chat jumps to where it was asked; one that is not there gives no error', async () => {
    const asked = task({ source: { kind: 'call', call_id: 'call_1', message_id: 'c1' } });
    sheet(render().all).onOpen(asked);
    await settle();
    expect(mocks.chat.loadUntil).toHaveBeenCalledWith({ id: 'c1', seq: 0 }, expect.anything());
    expect(of(render().items, 'CallCard')[0].props.highlighted).toBe(true);

    mocks.state = [];
    mocks.chat.loadUntil = vi.fn(() => Promise.resolve('too_far'));
    sheet(render().all).onOpen(asked);
    await settle();
    const after = render();
    expect(of(after.items, 'CallCard')[0].props.highlighted).toBe(false);
    expect(of(after.all, 'ErrorNotice')).toHaveLength(0);
    expect(of(after.all, 'Notice')).toHaveLength(0);
    expect(announce).toHaveBeenLastCalledWith('Showing the newest messages');
  });

  it('says where the jump went, and a search keeps its own words', async () => {
    vi.useFakeTimers();
    const runEffects = async () => {
      const cleanups = mocks.effects.map((run) => run());
      await vi.advanceTimersByTimeAsync(0);
      return cleanups;
    };
    try {
      mocks.params = { agentId: 'agt_a', messageId: 'm1', seq: '1' } as typeof mocks.params;
      render();
      await runEffects();
      render();
      await runEffects();
      expect(announce).toHaveBeenLastCalledWith('Showing the message you chose');
      sheet(render().all).onOpen(task({ source: { kind: 'message', message_id: 'm1' } }));
      await vi.advanceTimersByTimeAsync(0);
      render();
      await runEffects();
      expect(announce).toHaveBeenLastCalledWith('Showing where you asked for this');
      // Found, but the list draws no row for it.
      sheet(render().all).onOpen(task({ source: { kind: 'message', message_id: 'hidden' } }));
      await vi.advanceTimersByTimeAsync(0);
      render();
      await runEffects();
      await vi.advanceTimersByTimeAsync(500);
      expect(announce).toHaveBeenLastCalledWith('Showing the newest messages');
      expect(of(render().all, 'Notice')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a long request (ADR-065)', () => {
  const card = (more: object = {}): ThreadMessage =>
    ({
      ...base,
      id: 'm1',
      seq: 1,
      rev: 1,
      kind: 'approval',
      title: 'Run a command',
      status: 'pending',
      detail_chars: 900,
      ...more,
    }) as unknown as ThreadMessage;
  const sheet = (all: ReactElement<Props>[]) =>
    of(all, 'ApprovalSheet')[0].props as unknown as {
      card?: ThreadMessage;
      onLoad: unknown;
      onDecide: (id: string, decision: 'approve' | 'deny') => unknown;
      onClose: () => void;
    };
  const openIt = () => {
    const { items } = render();
    (of(items, 'ChatApproval')[0].props.onShowAll as () => void)();
    return render();
  };

  it('Show all opens it, and Allow there says it was read; the card itself never does', () => {
    setChat({ private: false, messages: [card()] });
    expect(sheet(render().all).card).toBeUndefined();
    const { all, items } = openIt();
    expect(sheet(all).card).toMatchObject({ id: 'm1' });
    void sheet(all).onDecide('m1', 'approve');
    expect(mocks.chat.decideApproval).toHaveBeenLastCalledWith('m1', 'approve', true);
    void sheet(all).onDecide('m1', 'deny');
    expect(mocks.chat.decideApproval).toHaveBeenLastCalledWith('m1', 'deny', false);
    (of(items, 'ChatApproval')[0].props.onDecide as (d: string) => void)('deny');
    expect(mocks.chat.decideApproval).toHaveBeenLastCalledWith('m1', 'deny');
    sheet(all).onClose();
    expect(sheet(render().all).card).toBeUndefined();
  });

  it('closes when the chat is emptied (sign-out, clear, another chat), and stays closed', () => {
    setChat({ private: false, messages: [card()] });
    openIt();
    setChat({ private: false, messages: [] });
    // The page the screen loaded itself still holds the card: it must not keep the text open.
    mocks.agent = { ...mocks.agent, messages: [card()] };
    expect(sheet(render().all).card).toBeUndefined();
    for (const run of mocks.effects) run();
    setChat({ private: false, messages: [card()] });
    expect(sheet(render().all).card).toBeUndefined();
  });

  it('closes when another screen comes in front', () => {
    setChat({ private: false, messages: [card()] });
    openIt();
    for (const run of mocks.focusEffects) {
      const leave = run();
      if (typeof leave === 'function') (leave as () => void)();
    }
    expect(sheet(render().all).card).toBeUndefined();
  });

  it('tells the status line only while a card waits', () => {
    const asking = () =>
      (of(render().all, 'StatusLine')[0].props.content as { asking: boolean }).asking;
    setChat({ private: false, messages: [card()] });
    expect(asking()).toBe(true);
    setChat({ private: false, messages: [card({ status: 'allowed', detail_chars: undefined })] });
    expect(asking()).toBe(false);
  });
});

describe('a question and the commands (ADR-074)', () => {
  const question = (status: string): ThreadMessage =>
    ({
      ...base,
      id: 'm1',
      seq: 1,
      rev: 1,
      kind: 'choice',
      question: 'Which city?',
      options: [],
      status,
    }) as unknown as ThreadMessage;

  it('a tap answers that card, and the status line waits only while it does', () => {
    setChat({ private: false, messages: [question('pending')] });
    const { all, items } = render();
    (of(items, 'ChatChoice')[0].props.onAnswer as (a: unknown) => void)({ option_ids: ['a'] });
    expect(mocks.chat.answerChoice).toHaveBeenCalledExactlyOnceWith('m1', { option_ids: ['a'] });
    expect(of(all, 'StatusLine')[0].props.content).toMatchObject({ questioning: true });
    setChat({ private: false, messages: [question('answered')] });
    expect(of(render().all, 'StatusLine')[0].props.content).toMatchObject({ questioning: false });
  });

  it.each([
    ['', 'pending', 1],
    ['half a thought', 'pending', 0],
    ['', 'answered', 0],
  ])('typed %j, question %s: the keyboard closes %i times', (draft, status, times) => {
    mocks.draft = draft;
    setChat({ private: false, messages: [question(status)] });
    render();
    mocks.dismissKeyboard.mockClear();
    for (const run of mocks.effects) run();
    expect(mocks.dismissKeyboard).toHaveBeenCalledTimes(times);
  });

  it('a command fills the message box and sends nothing; a private chat has no menu', () => {
    setChat({ private: false, messages: [] });
    const menu = of(render().all, 'CommandMenu')[0];
    (menu.props.onPick as (text: string) => void)('/help ');
    expect(mocks.setDraft).toHaveBeenLastCalledWith('/help ');
    expect(mocks.chat.send).not.toHaveBeenCalled();
    setChat({ private: true, messages: [] });
    expect(of(render().all, 'CommandMenu')).toEqual([]);
  });
});

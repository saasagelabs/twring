import { DEMO_AGENT_ID } from '@twring/contracts';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CallView } from './controller';

/**
 * The call screen itself (not what it draws inside): who it says the call is with, Call again, and
 * when it leaves. Rendered on a small stand-in for React's hooks, like the incoming ring screen's
 * test: state keeps its slot, effects run after a render when their deps change, cleanup first.
 */

type Effect = { deps?: unknown[]; cleanup?: () => void; pending?: () => unknown };
const t = vi.hoisted(() => ({
  slots: [] as unknown[],
  effects: [] as Effect[],
  cursor: 0,
  effectCursor: 0,
  dirty: false,
  focused: true,
  agents: [] as { id: string; name: string }[],
  /** Android's Back button: the newest handler answers first, as on the phone. */
  back: [] as (() => boolean)[],
  start: vi.fn(() => Promise.resolve()),
  reset: vi.fn(),
  plannedFor: [] as unknown[][],
  planned: { state: { phase: 'off' }, model: undefined },
  usedUp: { choices: [] as unknown[], seePlans: false, bought: false, ready: false },
  nav: {
    back: vi.fn(),
    replace: vi.fn(),
    push: vi.fn(),
    navigate: vi.fn(),
    dismissTo: vi.fn(),
    canGoBack: vi.fn(() => true),
  },
}));
/** The call as the controller has it. */
const callView = vi.hoisted((): { current: unknown } => ({ current: undefined }));
const changed = (a: unknown[] | undefined, b: unknown[] | undefined) =>
  a === undefined ||
  b === undefined ||
  a.length !== b.length ||
  a.some((v, i) => !Object.is(v, b[i]));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  const slot = <T,>(init: () => T): { value: T } => {
    const i = t.cursor++;
    if (!(i in t.slots)) t.slots[i] = { value: init() };
    return t.slots[i] as { value: T };
  };
  return {
    ...actual,
    useState: (initial: unknown) => {
      const s = slot(() =>
        typeof initial === 'function' ? (initial as () => unknown)() : initial,
      );
      return [
        s.value,
        (next: unknown) => {
          if (!Object.is(next, s.value)) t.dirty = true;
          s.value = next;
        },
      ];
    },
    useRef: (initial: unknown) => slot(() => ({ current: initial })).value,
    useCallback: (fn: unknown) => fn,
    useEffect: (fn: () => unknown, deps?: unknown[]) => {
      const e = (t.effects[t.effectCursor++] ??= {});
      if (!changed(e.deps, deps)) return;
      e.pending = fn;
      e.deps = deps;
    },
  };
});
vi.mock('react-native', () => ({
  AccessibilityInfo: {},
  AppState: {},
  BackHandler: {
    addEventListener: (_: string, fn: () => boolean) => {
      t.back.push(fn);
      return { remove: () => void (t.back = t.back.filter((each) => each !== fn)) };
    },
  },
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  Linking: {},
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View', Text: 'Animated.Text' },
  cancelAnimation: () => undefined,
  Easing: { bezier: () => undefined },
  LinearTransition: { duration: () => ({ easing: () => undefined }) },
  FadeIn: { duration: () => undefined },
  FadeInUp: { duration: () => undefined },
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: (value: number) => ({ value }),
  withRepeat: () => 0,
  withTiming: () => 0,
}));
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
vi.mock('expo-router', () => ({
  router: t.nav,
  useIsFocused: () => t.focused,
  // Opened by the "On a call" chip: the route says nothing about the agent.
  useLocalSearchParams: () => ({}),
}));
vi.mock('expo-status-bar', () => ({ StatusBar: 'StatusBar' }));
vi.mock('@/call/ai-caption', () => import('./ai-caption'));
vi.mock('@/call/audio-routes', () => ({}));
vi.mock('@/api', () => ({
  twringApi: () => ({ listAgents: () => Promise.resolve(t.agents) }),
}));
vi.mock('@/auth', () => ({ useAuth: () => ({ status: 'disabled' }) }));
vi.mock('@/call/call-screen', () => import('./call-screen'));
vi.mock('@/call/captions', () => ({}));
vi.mock('@/call/labels', () => import('./labels'));
vi.mock('@/call/session', () => ({
  audioRoutes: {},
  audioRoutesWatched: true,
  callController: () => ({ start: t.start, reset: t.reset, getView: () => callView.current }),
  useAudioRoutes: () => ({}),
  useCallInterruption: () => ({}),
  useCallView: () => callView.current,
}));
vi.mock('@/call/call-interruption', () => ({ INTERRUPTION_NOTICE: '' }));
vi.mock('@/call/live-copy', () => import('./live-copy'));
vi.mock('@/call/finished-actions', () => import('./finished-actions'));
vi.mock('@/call/feedback-draft', () => ({
  createFeedbackSender: () => ({ leave: () => undefined }),
}));
vi.mock('@/call/portrait', () => ({}));
vi.mock('@/call/wave', () => ({}));
vi.mock('@/components/ApprovalCard', () => ({ ApprovalCard: 'ApprovalCard' }));
vi.mock('@/components/call/WordsSwitch', () => ({ WordsSwitch: 'WordsSwitch' }));
vi.mock('@/call/live-words', () => ({ useLiveWords: () => ({ on: true }) }));
vi.mock('@/components/call/ReplyWords', () => ({ ReplyWords: 'ReplyWords' }));
vi.mock('@/components/call/status-height', () => ({}));
vi.mock('@/components/Avatar', () => ({ Avatar: 'Avatar' }));
vi.mock('@/components/CallControl', () => ({ CallControl: 'CallControl' }));
vi.mock('@/components/call/AudioMenu', () => ({}));
vi.mock('@/components/call/audio-menu-layout', () => ({ CONTROLS_PAD: 0 }));
vi.mock('@/components/call/CallBackButton', () => ({ CallBackButton: 'CallBackButton' }));
vi.mock('@/components/call/CallScreenFrame', () => ({ CallScreenFrame: 'CallScreenFrame' }));
vi.mock('@/components/call/CallFeedback', () => ({ CallFeedback: 'CallFeedback' }));
vi.mock('@/components/call/CallWork', () => ({ CallWork: 'CallWork' }));
vi.mock('@/components/call/RouteMenu', () => ({ RouteMenu: 'RouteMenu' }));
vi.mock('@/components/call/RingMeWhenDone', () => ({ RingMeWhenDone: 'RingMeWhenDone' }));
vi.mock('@/call/planned-ring', () => import('./planned-ring'));
vi.mock('@/call/use-planned-ring', () => ({
  usePlannedRing: (...args: unknown[]) => {
    t.plannedFor.push(args);
    return t.planned;
  },
}));
vi.mock('@/components/call/PlannedRingCard', () => ({
  PLANNED_RING_WINDOW_MS: 1000,
  PlannedRingCard: 'PlannedRingCard',
}));
vi.mock('@/components/call/TranscriptToChat', () => ({ TranscriptToChat: 'TranscriptToChat' }));
vi.mock('@/components/call/UsedUp', () => ({
  UsedUpBuy: 'UsedUpBuy',
  UsedUpChoices: 'UsedUpChoices',
  useUsedUp: () => t.usedUp,
}));
vi.mock('@/platform/haptics', () => ({ playCallFeedback: () => undefined }));
vi.mock('@/components/GhostButton', () => ({ GhostButton: 'GhostButton' }));
vi.mock('@/components/NoticeLine', () => ({ NoticeLine: 'NoticeLine' }));
vi.mock('@/components/call/HearingLine', () => ({ HearingLine: 'HearingLine' }));
vi.mock('@/language/language', () => import('../language/language'));
vi.mock('@/components/OfflineHelp', () => ({ OfflineHelp: 'OfflineHelp' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/ReportSheet', () => ({ ReportSheet: 'ReportSheet' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('@/report/note', () => ({ REPORT_COPY: {} }));
vi.mock('@/servers/active', () => ({ useActiveServer: () => ({ kind: 'hosted' }) }));
vi.mock('@/components/Waveform', () => ({ Waveform: 'Waveform' }));
vi.mock('@/onboarding/first-run', () => import('../onboarding/first-run'));
vi.mock('@/onboarding/state', () => ({
  firstRunUser: () => undefined,
  rememberOnboardingSeen: () => undefined,
}));
vi.mock('@/platform/ring', () => ({ ringPlatform: { setShowWhenLocked: () => undefined } }));
vi.mock('@/platform/shortcuts', () => ({}));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => {
  const of = (value: unknown) =>
    new Proxy({}, { get: (_, key) => (typeof key === 'symbol' ? undefined : value) });
  return { callPalette: of(''), space: of(0), type: of({}) };
});
vi.mock('@/usage/useTimeLeftNotice', () => ({ useTimeLeftNotice: () => undefined }));

const { default: CallScreen } = await import('../app/call');
const { openCallScreen } = await import('./call-screen');

type Props = Record<string, unknown> & { children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  const out: ReactElement<Props>[] = [];
  const walk = (n: ReactNode) => {
    Children.forEach(n, (child) => {
      if (!isValidElement<Props>(child)) return;
      out.push(child);
      walk(child.props.children);
    });
  };
  walk(node);
  return out;
}

let tree: ReactElement<Props>[] = [];
function render() {
  for (let pass = 0; pass < 20; pass++) {
    t.dirty = false;
    t.cursor = 0;
    t.effectCursor = 0;
    tree = elements(CallScreen());
    for (const e of t.effects) {
      if (e.pending === undefined) continue;
      const run = e.pending;
      e.pending = undefined;
      e.cleanup?.();
      const cleanup = run();
      e.cleanup = typeof cleanup === 'function' ? (cleanup as () => void) : undefined;
    }
    if (!t.dirty) return;
  }
  throw new Error('render did not settle');
}
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  render();
}
function unmount() {
  for (const e of t.effects) e.cleanup?.();
  t.effects = [];
  t.slots = [];
}
/** The live call or the finished call: the piece drawn for a call with someone. */
const shown = () =>
  tree.find((e) => typeof e.type === 'function' && typeof e.props.title === 'string')?.props;
const show = (view: Partial<CallView>) => {
  callView.current = { call: { status: 'IDLE' }, muted: false, ...view };
};
const LIVE = { call: { status: 'LISTENING', callId: 'call_1' } } as const;
const LOST = {
  call: {
    status: 'FAILED',
    callId: 'call_1',
    error: { code: 'NETWORK_LOST', message: 'x', retryable: true },
  },
  connectedAt: 1,
  finishedAt: 2,
} as const;
const INDO = { agentId: 'agt_indo', name: 'Indo' };

beforeEach(() => {
  vi.clearAllMocks();
  t.nav.canGoBack.mockReturnValue(true);
  t.focused = true;
  t.agents = [];
  t.back = [];
  t.planned = { state: { phase: 'off' }, model: undefined };
});
afterEach(unmount);

describe('who the call screen names', () => {
  it('is the agent of the call, whatever the route says', () => {
    show({ ...LIVE, target: INDO });
    render();
    expect(shown()).toMatchObject({ title: 'Indo', agentId: 'agt_indo' });
  });

  it('is the agent list name for a call that came without one', async () => {
    t.agents = [{ id: 'agt_indo', name: 'Indo' }];
    show({ ...LIVE, target: { agentId: 'agt_indo' } });
    render();
    expect(shown()?.title).toBe('Your agent');
    await flush();
    expect(shown()?.title).toBe('Indo');
  });

  it('is the test line only for a call without an agent', () => {
    show({ ...LIVE, target: {} });
    render();
    expect(shown()?.title).toBe('Twring test line');
  });
});

describe('Call again', () => {
  const again = () => (shown()?.retry as () => void)();

  it('calls the agent of the lost call', () => {
    show({ ...LOST, target: INDO });
    render();
    again();
    expect(t.start.mock.calls).toEqual([[{ agent_id: 'agt_indo' }, 'Indo']]);
  });

  it('calls the Twring guide again, and the test line only after the test line', () => {
    show({ ...LOST, target: { agentId: DEMO_AGENT_ID, name: 'Twring guide' } });
    render();
    expect(shown()?.demo).toBe(true);
    again();
    show({ ...LOST, target: {} });
    render();
    again();
    expect(t.start.mock.calls).toEqual([
      [{ agent_id: DEMO_AGENT_ID }, 'Twring guide'],
      [{}, undefined],
    ]);
  });
});

describe('leaving', () => {
  it('stays for a call that is starting, live or over', () => {
    for (const call of [
      { status: 'PREPARING' },
      { status: 'ENDING' },
      LIVE.call,
      { status: 'ENDED' },
    ]) {
      show({ call: call as CallView['call'], target: INDO });
      render();
      unmount();
    }
    expect(t.nav.back).not.toHaveBeenCalled();
    expect(t.nav.replace).not.toHaveBeenCalled();
  });

  it('leaves when it comes to the front with no call, once', () => {
    t.focused = false;
    show({});
    render();
    expect(t.nav.back).not.toHaveBeenCalled();
    t.focused = true;
    render();
    render();
    expect(t.nav.back).toHaveBeenCalledTimes(1);
  });

  it('goes to Agents when nothing is behind it', () => {
    t.nav.canGoBack.mockReturnValue(false);
    show({});
    render();
    expect(t.nav.replace.mock.calls).toEqual([['/']]);
  });

  it('closing a finished call goes back once, though the call is idle after it', () => {
    show({ ...LOST, target: INDO });
    render();
    t.reset.mockImplementationOnce(() => show({}));
    (shown()?.leave as () => void)();
    render();
    expect(t.nav.back).toHaveBeenCalledTimes(1);
  });

  it('a finished guide call that connected ends on Agents', () => {
    show({ ...LOST, target: { agentId: DEMO_AGENT_ID, name: 'Twring guide' } });
    render();
    t.reset.mockImplementationOnce(() => show({}));
    (shown()?.leave as () => void)();
    render();
    expect(t.nav.replace.mock.calls).toEqual([['/']]);
    expect(t.nav.back).not.toHaveBeenCalled();
  });
});

describe('a call ended with no calling time left', () => {
  const REFUSED = {
    call: {
      status: 'FAILED',
      error: { code: 'MINUTES_USED_UP', message: 'No minutes.', retryable: false },
    },
  } as const;
  const styled = (e: ReactElement<Props>) => JSON.stringify(e.props.style ?? null);
  /** The finished screen as drawn, with what there is to buy. */
  const finished = (usedUp: Partial<typeof t.usedUp>) => {
    t.usedUp = { choices: [], seePlans: false, bought: false, ready: false, ...usedUp };
    show({ ...REFUSED, target: INDO });
    render();
    const piece = tree.find((e) => typeof e.type === 'function' && 'onLeaveRef' in e.props);
    const drawn = elements((piece?.type as (props: Props) => ReactNode)(piece!.props));
    const heading = drawn.find((e) => e.props.accessibilityRole === 'header');
    return {
      wave: drawn.some((e) => e.props.onLayout !== undefined),
      heading: heading?.props.children,
      headingStyle: heading === undefined ? '' : styled(heading),
    };
  };

  it('looks as it always did with nothing to buy, and gives the wave up only for choices', () => {
    const before = finished({});
    expect(before).toMatchObject({ wave: true, heading: 'No calling time left' });
    expect(before.headingStyle).not.toContain('marginTop');
    unmount();
    const offers = finished({ choices: [{}] });
    expect(offers).toMatchObject({ wave: false, heading: 'No calling time left' });
    expect(offers.headingStyle).toContain('marginTop');
  });

  it('says "All set" only once the minutes are there', () => {
    expect(finished({ bought: true }).heading).toBe('Almost there');
    unmount();
    expect(finished({ bought: true, ready: true }).heading).toBe('All set');
  });
});

describe('planning a ring after a call', () => {
  const ENDED = { status: 'ENDED', callId: 'call_1' } as const;
  const finished = (phase: string, view: Partial<CallView> = {}) => {
    t.planned = { state: { phase }, model: undefined };
    t.plannedFor = [];
    show({ call: ENDED, connectedAt: 0, finishedAt: 60_000, target: INDO, ...view });
    render();
    const piece = tree.find((e) => typeof e.type === 'function' && 'onLeaveRef' in e.props);
    const drawn = elements((piece?.type as (props: Props) => ReactNode)(piece!.props));
    return drawn.map((e) => e.type).filter((type) => typeof type === 'string');
  };

  it('asks for the called agent, with a second to answer', () => {
    finished('loading');
    expect(t.plannedFor).toEqual([[INDO.agentId, 1000]]);
  });

  it('puts the card above the rating, and only then drops the old button', () => {
    const drawn = finished('ready');
    expect(drawn.indexOf('PlannedRingCard')).toBeGreaterThan(drawn.indexOf('UsedUpChoices'));
    expect(drawn.indexOf('PlannedRingCard')).toBeLessThan(drawn.indexOf('CallFeedback'));
    expect(drawn).not.toContain('RingMeWhenDone');
    expect(drawn).toContain('TranscriptToChat');
  });

  it('is the screen of before when the server has no planned rings', () => {
    const drawn = finished('off');
    expect(drawn).not.toContain('PlannedRingCard');
    expect(drawn).toContain('RingMeWhenDone');
  });

  it('shows neither while it is not known which it will be', () => {
    const drawn = finished('loading');
    expect(drawn).not.toContain('PlannedRingCard');
    expect(drawn).not.toContain('RingMeWhenDone');
  });

  it('asks nothing after a short call or the guide', () => {
    finished('off', { finishedAt: 10_000 });
    expect(t.plannedFor).toEqual([[undefined, 1000]]);
    unmount();
    finished('off', { target: { agentId: DEMO_AGENT_ID, name: 'Twring guide' } });
    expect(t.plannedFor).toEqual([[undefined, 1000]]);
  });
});

describe('behind another screen', () => {
  it("leaves Android's Back button to the screen in front", () => {
    show({ ...LIVE, target: INDO });
    render();
    expect(t.back).toHaveLength(1);
    t.focused = false;
    render();
    expect(t.back).toHaveLength(0);
    // The call ending behind a chat must not take the button back.
    show({ ...LOST, target: INDO });
    render();
    expect(t.back).toHaveLength(0);
    t.focused = true;
    render();
    expect(t.back).toHaveLength(1);
  });

  it('is returned to, not opened again', () => {
    show({ ...LIVE, target: INDO });
    render();
    openCallScreen();
    expect(t.nav.dismissTo).not.toHaveBeenCalled();
    t.focused = false;
    render();
    openCallScreen();
    expect(t.nav.dismissTo.mock.calls).toEqual([['/call']]);
    expect(t.nav.push).not.toHaveBeenCalled();
  });
});

import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as LeaveGuardModule from '../hooks/useLeaveGuard';
import type * as BackSwipeModule from './BackSwipe';
import type * as LinkComputerModule from './LinkComputer';

type Cleanup = (() => void) | undefined;
interface Slot {
  value?: unknown;
  deps?: unknown[];
  cleanup?: Cleanup;
}
interface Host {
  slots: Slot[];
  focus: Slot[];
}

/** Just enough React to mount a hook, focus and blur its screen, and unmount it. */
const h = vi.hoisted(() => {
  const state = {
    host: undefined as Host | undefined,
    cursor: 0,
    after: [] as (() => void)[],
    os: 'android',
    version: '26.0' as string | number,
    canGoBack: true,
    setOptions: vi.fn(),
    beforeRemove: [] as ((event: { preventDefault: () => void }) => void)[],
    /** As on Android: the newest listener first, and the first one that handles it ends it. */
    back: [] as (() => boolean)[],
    pans: [] as Record<string, (...args: unknown[]) => unknown>[],
    linkState: undefined as unknown,
  };
  return state;
});
const slot = (): Slot => {
  const host = h.host!;
  return (host.slots[h.cursor++] ??= {});
};
const changed = (s: Slot, deps?: unknown[]) =>
  s.deps === undefined || deps === undefined || deps.some((d, i) => !Object.is(d, s.deps![i]));

vi.mock('react', async (original) => {
  const memo = (make: () => unknown, deps?: unknown[]) => {
    const s = slot();
    if (changed(s, deps)) s.value = make();
    s.deps = deps ?? [];
    return s.value;
  };
  return {
    ...(await original<typeof ReactModule>()),
    useMemo: memo,
    useCallback: (fn: unknown, deps?: unknown[]) => memo(() => fn, deps),
    useRef: (current: unknown) => (slot().value ??= { current }) as unknown,
    useState: (initial: unknown) => {
      const s = slot();
      if (!('value' in s))
        s.value = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      return [s.value, (next: unknown) => (s.value = next)];
    },
    useReducer: (
      reducer: (s: unknown, a: unknown) => unknown,
      arg: unknown,
      init?: (arg: unknown) => unknown,
    ) => {
      const s = slot();
      if (!('value' in s)) s.value = h.linkState ?? (init ? init(arg) : arg);
      return [s.value, (action: unknown) => (s.value = reducer(s.value, action))];
    },
    useEffect: (run: () => Cleanup, deps?: unknown[]) => {
      const s = slot();
      if (!changed(s, deps)) return;
      s.deps = deps;
      h.after.push(() => {
        s.cleanup?.();
        s.cleanup = run();
      });
    },
  };
});
vi.mock('react-native', () => ({
  BackHandler: {
    addEventListener: (_name: string, listener: () => boolean) => {
      h.back.push(listener);
      return { remove: () => void h.back.splice(h.back.indexOf(listener), 1) };
    },
  },
  I18nManager: { isRTL: false },
  Platform: {
    get OS() {
      return h.os;
    },
    get Version() {
      return h.version;
    },
  },
  StyleSheet: { create: (s: unknown) => s, absoluteFill: {}, hairlineWidth: 1 },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  Share: {},
  Text: 'Text',
  View: 'View',
}));
vi.mock('expo-router', () => ({
  router: { canGoBack: () => h.canGoBack, back: vi.fn(), replace: vi.fn() },
  useNavigation: () => navigation,
  useFocusEffect: (run: () => Cleanup) => {
    const s = slot();
    const host = h.host!;
    if (!host.focus.includes(s)) host.focus.push(s);
    if (s.value === run) return;
    s.value = run;
    h.after.push(() => {
      s.cleanup?.();
      s.cleanup = run();
    });
  },
}));
const navigation = {
  setOptions: h.setOptions,
  addListener: (_name: string, listener: (typeof h.beforeRemove)[number]) => {
    h.beforeRemove.push(listener);
    return () => void h.beforeRemove.splice(h.beforeRemove.indexOf(listener), 1);
  },
};
vi.mock('react-native-gesture-handler', () => {
  const gesture = () => {
    const on: Record<string, (...args: unknown[]) => unknown> = {};
    const chain: unknown = new Proxy(on, {
      get: (_target, name: string) => (value: unknown) => {
        on[name] = (typeof value === 'function' ? value : () => value) as (typeof on)[string];
        return chain;
      },
    });
    h.pans.push(on);
    return chain;
  };
  return { Gesture: { Pan: gesture, Manual: gesture }, GestureDetector: 'GestureDetector' };
});
vi.mock('react-native-reanimated', () => {
  const shared = (value: unknown) => {
    const box = { value };
    return { get: () => box.value, set: (next: unknown) => void (box.value = next) };
  };
  return {
    default: { View: 'Animated.View' },
    makeMutable: shared,
    runOnJS: (fn: unknown) => fn,
    useAnimatedStyle: (style: () => unknown) => style(),
    useReducedMotion: () => false,
    useSharedValue: (initial: unknown) => (slot().value ??= shared(initial)) as unknown,
    withTiming: (value: unknown) => value,
    withSequence: (value: unknown) => value,
    cancelAnimation: vi.fn(),
  };
});
vi.mock('@/navigation/back-swipe', () => import('../navigation/back-swipe'));
vi.mock('@/theme/tokens', () => ({
  radius: {},
  space: {},
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  callPalette: {},
  usePalette: () => ({}),
}));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('./Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
// LinkComputer's own surroundings.
vi.mock('@/agents/link', () => import('../agents/link'));
vi.mock('@/agents/agent-choice', () => import('../agents/agent-choice'));
vi.mock('@/agents/connect-flow', () => ({
  useConnectFlow: () => ({ firstRun: false }),
  leaveAction: () => 'go-back',
  ConnectStepHeader: 'ConnectStepHeader',
}));
vi.mock('@/api', () => ({ twringApi: () => undefined }));
vi.mock('@/call/start', () => ({ startCall: vi.fn() }));
for (const name of [
  'Avatar',
  'ErrorNotice',
  'Field',
  'QrScanner',
  'ReadyStep',
  'PrimaryButton',
  'TextButton',
  'Waveform',
])
  vi.doMock(`@/components/${name}`, () => ({ [name]: name }));
const goBack = vi.hoisted(() => vi.fn());
vi.mock('@/components/Screen', () => ({ Screen: 'Screen', goBack }));
vi.mock('@/config/redesign', () => ({ REDESIGN: true }));
vi.mock('@/servers/active', () => ({
  activeServerUrl: () => 'https://x.test',
  downloadsServerUrl: () => 'https://x.test',
}));

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
type Pan = (typeof h.pans)[number];

const newHost = (): Host => ({ slots: [], focus: [] });
function render<T>(host: Host, draw: () => T): T {
  h.host = host;
  h.cursor = 0;
  const drawn = draw();
  h.after.splice(0).forEach((run) => run());
  return drawn;
}
function blur(host: Host) {
  for (const s of host.focus) {
    s.cleanup?.();
    s.cleanup = undefined;
  }
}
const focus = (host: Host) => {
  for (const s of host.focus) s.cleanup = (s.value as () => Cleanup)();
};
/** Android's Back; true when a screen took it, false when it would reach the navigator. */
const pressBack = () => [...h.back].reverse().some((listener) => listener());
const last = () => h.pans.at(-1)!;

/** One finger from `x` moving `dx`, let go at `speed`. */
function swipe(
  pan: Pan,
  dx = 100,
  { x = 100, taken = false, fingers = 1, speed = 0, id = 0 } = {},
) {
  const manager = { activate: vi.fn(), fail: vi.fn() };
  const at = (to: number) => ({ allTouches: [{ id, x: to, y: 300 }], numberOfTouches: fingers });
  pan.onTouchesDown(at(x), manager);
  for (const step of [0.25, 0.5, 1]) pan.onTouchesMove(at(x + dx * step), manager);
  const end = { x: x + dx, y: 300, velocityX: speed };
  const active = manager.activate.mock.calls.length > 0;
  if (active) pan.onUpdate(end);
  pan.onFinalize(end, active && !taken);
  return manager;
}

let useBackAction: typeof BackSwipeModule.useBackAction;
let SwipeArea: typeof BackSwipeModule.SwipeArea;
let NoBackSwipe: typeof BackSwipeModule.NoBackSwipe;
let useLeaveGuard: typeof LeaveGuardModule.useLeaveGuard;
let LinkComputer: typeof LinkComputerModule.LinkComputer;

async function load(os: string, version: string | number = '26.0') {
  h.os = os;
  h.version = version;
  vi.resetModules();
  ({ useBackAction, SwipeArea, NoBackSwipe } = await import('./BackSwipe'));
  ({ useLeaveGuard } = await import('../hooks/useLeaveGuard'));
  ({ LinkComputer } = await import('./LinkComputer'));
}

/** What `BackSwipe` does for a screen, with the hooks of both parts in one host. */
function mountScreen(host: Host, action: () => void, custom: boolean) {
  return render(host, () => {
    const plan = useBackAction(action, custom);
    SwipeArea({ action: plan.run, enabled: plan.js, skipEdge: plan.skipEdge, children: null });
    return plan;
  });
}

let clock = 1_000_000;
beforeEach(async () => {
  // The latch outlives a test, so each one starts later than the last.
  vi.useFakeTimers({ now: (clock += 100_000) });
  h.back.length = 0;
  h.pans.length = 0;
  h.beforeRemove.length = 0;
  h.canGoBack = true;
  h.linkState = undefined;
  h.setOptions.mockClear();
  goBack.mockClear();
  await load('android');
});
afterEach(() => {
  vi.useRealTimers();
});

describe('one back action', () => {
  it("Android's Back and the swipe run the same function, always the latest one", () => {
    const host = newHost();
    const old = vi.fn();
    const back = vi.fn();
    mountScreen(host, old, true);
    mountScreen(host, back, true);
    expect(h.back).toHaveLength(1);
    expect(pressBack()).toBe(true);
    vi.advanceTimersByTime(500);
    swipe(last());
    expect(back).toHaveBeenCalledTimes(2);
    expect(old).not.toHaveBeenCalled();
  });

  it('runs once when both fire for one gesture, and again for the next', () => {
    const back = vi.fn();
    mountScreen(newHost(), back, false);
    expect(pressBack()).toBe(true);
    // The second one is still taken, so the navigator does not pop as well.
    expect(pressBack()).toBe(true);
    swipe(last());
    expect(back).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(400);
    swipe(last());
    expect(back).toHaveBeenCalledTimes(2);
  });

  it('a screen behind another does not react, and does again in front', () => {
    const host = newHost();
    const back = vi.fn();
    mountScreen(host, back, true);
    blur(host);
    expect(h.back).toHaveLength(0);
    expect(pressBack()).toBe(false);
    swipe(last());
    expect(back).not.toHaveBeenCalled();
    focus(host);
    vi.advanceTimersByTime(500);
    expect(pressBack()).toBe(true);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('cleans up when the screen goes away', () => {
    const host = newHost();
    const back = vi.fn();
    const { run } = mountScreen(host, back, true);
    blur(host); // Leaving the tree runs the same cleanup.
    expect(h.back).toHaveLength(0);
    run();
    expect(back).not.toHaveBeenCalled();
  });

  it('registers nothing without an action', () => {
    render(newHost(), () => useBackAction(undefined, false));
    expect(h.back).toHaveLength(0);
    expect(h.setOptions).not.toHaveBeenCalled();
  });
});

describe('on iPhone', () => {
  it('keeps the phone swipe for a plain Back and turns it off for a step', async () => {
    await load('ios');
    const host = newHost();
    expect(mountScreen(host, vi.fn(), false)).toMatchObject({ native: true, js: false });
    expect(h.setOptions).toHaveBeenLastCalledWith({ gestureEnabled: true });
    expect(mountScreen(host, vi.fn(), true)).toMatchObject({ native: false, js: true });
    expect(h.setOptions).toHaveBeenLastCalledWith({ gestureEnabled: false });
  });

  it('swipes to Agents from a chat with nothing behind it', async () => {
    await load('ios');
    h.canGoBack = false;
    const back = vi.fn();
    expect(mountScreen(newHost(), back, false)).toMatchObject({ native: false, js: true });
    expect(last().enabled()).toBe(true);
    swipe(last(), 100, { x: 4 });
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('before iOS 26 the edge is the phone and the middle is ours', async () => {
    await load('ios', '18.5');
    const back = vi.fn();
    expect(mountScreen(newHost(), back, false)).toMatchObject({ native: true, js: true });
    swipe(last(), 100, { x: 20 });
    expect(back).not.toHaveBeenCalled();
    swipe(last(), 100, { x: 60 });
    expect(back).toHaveBeenCalledTimes(1);
  });
});

describe('the swipe', () => {
  it('takes the touch only once it is sure', () => {
    mountScreen(newHost(), vi.fn(), false);
    expect(last().manualActivation()).toBe(true);
    const short = swipe(last(), 12);
    expect(short.activate).not.toHaveBeenCalled();
    expect(swipe(last(), 60).activate).toHaveBeenCalledTimes(1);
  });

  it('does nothing when let go early, taken by the phone, or made with two fingers', () => {
    const back = vi.fn();
    mountScreen(newHost(), back, false);
    swipe(last(), 60);
    swipe(last(), 200, { taken: true });
    swipe(last(), 200, { fingers: 2 });
    swipe(last(), 200, { id: 1 });
    swipe(last(), -200, { x: 300 });
    swipe(last(), 200, { x: 10 });
    expect(back).not.toHaveBeenCalled();
    swipe(last(), 40, { speed: 900 });
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('leaves a drag on a seek track alone, and works again after it', () => {
    const back = vi.fn();
    mountScreen(newHost(), back, false);
    const pan = last();
    render(newHost(), () => NoBackSwipe({ children: (<></>) as ReactElement }));
    const zone = last();
    const manager = { fail: vi.fn() };
    zone.onTouchesDown();
    expect(swipe(pan).fail).toHaveBeenCalled();
    zone.onTouchesUp({}, manager);
    // Android never ends a manual gesture by itself.
    expect(manager.fail).toHaveBeenCalledTimes(1);
    zone.onFinalize();
    expect(back).not.toHaveBeenCalled();
    swipe(pan);
    expect(back).toHaveBeenCalledTimes(1);
  });
});

describe('screens that ask or step', () => {
  /** Edit agent and the recovery words: Back asks, and the guard stops any other way out. */
  function mountGuarded(host: Host, ask: () => void) {
    return render(host, () => {
      const plan = useBackAction(ask, true);
      SwipeArea({ action: plan.run, enabled: plan.js, skipEdge: plan.skipEdge, children: null });
      useLeaveGuard(true, ask);
      return plan;
    });
  }

  it.each(['android', 'ios'])('a swipe asks once, and nothing leaves (%s)', async (os) => {
    await load(os);
    const ask = vi.fn();
    const host = newHost();
    expect(mountGuarded(host, ask)).toMatchObject({ native: false, js: true });
    swipe(last());
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("Android's Back asks once too, also after coming back to the screen", () => {
    const ask = vi.fn();
    const host = newHost();
    mountGuarded(host, ask);
    pressBack();
    expect(ask).toHaveBeenCalledTimes(1);
    blur(host);
    focus(host);
    vi.advanceTimersByTime(500);
    pressBack();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  const nodes = (node: ReactNode): El[] =>
    Children.toArray(node).flatMap((child) =>
      isValidElement(child) ? [child as El, ...nodes((child as El).props.children)] : [],
    );
  function linkComputer() {
    const wizard = newHost();
    const screen = newHost();
    const draw = () => {
      const page = render(wizard, () => LinkComputer({ onOtherWays: vi.fn() })) as El;
      mountScreen(screen, page.props.back as () => void, true);
      return page;
    };
    const press = (label: string) => {
      const button = nodes(draw().props.footer as ReactNode).find((n) => n.props.label === label);
      (button!.props.onPress as () => void)();
      draw();
    };
    const heading = () => {
      // The page, its step line, then the step's heading.
      const step = nodes(draw().props.children)[3];
      return step.props.children as string;
    };
    draw();
    return { draw, press, heading };
  }

  it('a wizard goes back one step for each swipe, then leaves', () => {
    const { press, heading } = linkComputer();
    press('Type the code instead');
    expect(heading()).toBe('Type the code');
    swipe(last());
    pressBack();
    expect(heading()).toBe('Connect your computer');
    expect(goBack).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    swipe(last());
    expect(goBack).toHaveBeenCalledTimes(1);
  });

  it('a step that is linking ignores the swipe and Back', () => {
    h.linkState = {
      step: 'confirm',
      busy: true,
      typed: '',
      selected: [],
      saved: [],
      details: { computer_name: 'Mac', agents: [] },
    };
    const { heading } = linkComputer();
    const before = heading();
    swipe(last());
    vi.advanceTimersByTime(500);
    expect(pressBack()).toBe(true);
    expect(heading()).toEqual(before);
    expect(goBack).not.toHaveBeenCalled();
  });
});

import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** The mic in a private chat asks once before recording (owner, 2026-11-27). */
const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  record: vi.fn(),
  prepare: vi.fn(() => Promise.resolve()),
  stop: vi.fn(() => Promise.resolve()),
  permission: vi.fn(() => Promise.resolve({ granted: true })),
  focus: undefined as undefined | (() => undefined | (() => void)),
  live: false,
  os: 'android',
  audioMode: vi.fn((_mode: unknown) => Promise.resolve()),
}));
vi.mock('@/call/call-live', () => ({
  isCallLive: () => mocks.live,
  useCallLive: () => mocks.live,
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useCallback: (fn: unknown) => fn,
    useEffect: () => undefined,
    useLayoutEffect: (effect: () => void) => {
      effect();
    },
    useRef: (current: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state)) mocks.state[slot] = { current };
      return mocks.state[slot];
    },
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
vi.mock('expo-router', () => ({
  useFocusEffect: (effect: () => undefined | (() => void)) => {
    mocks.focus = effect;
  },
}));
vi.mock('react-native', () => ({
  Animated: { Value: class {}, View: 'AnimatedView' },
  StyleSheet: { create: (styles: unknown) => styles },
  Platform: {
    get OS() {
      return mocks.os;
    },
  },
  useWindowDimensions: () => ({ fontScale: 1 }),
  Pressable: 'Pressable',
  Text: 'Text',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('expo-audio', () => ({
  AudioModule: { requestRecordingPermissionsAsync: mocks.permission },
  RecordingPresets: { HIGH_QUALITY: {} },
  setAudioModeAsync: (mode: unknown) => mocks.audioMode(mode),
  useAudioRecorder: () => ({
    prepareToRecordAsync: () => mocks.prepare(),
    record: mocks.record,
    stop: () => mocks.stop(),
  }),
}));
vi.mock('expo-file-system', () => ({ File: class {} }));
vi.mock('react-native-reanimated', () => ({ useReducedMotion: () => false }));
vi.mock('react-native-svg', () => ({ default: 'Svg', Path: 'Path' }));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  glow: {},
  radius: {},
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({}),
  callPalette: {},
}));
vi.mock('@/threads/presentation', () => ({ callDuration: () => '0:00' }));
vi.mock('@/observability/sentry', () => ({ reportClientError: vi.fn() }));
vi.mock('./AttachSheet', () => ({ AttachSheet: 'AttachSheet' }));
vi.mock('./AttachmentTray', () => ({ AttachmentTray: 'AttachmentTray' }));
vi.mock('./PrivateChat', () => ({ VoiceConsentCard: 'VoiceConsentCard' }));

type Props = Record<string, unknown> & { children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...Children.toArray(node.props.children).flatMap(elements)];
}
let Composer: (props: Record<string, unknown>) => ReactElement;
beforeAll(async () => {
  Composer = (await import('./Composer')).Composer as unknown as typeof Composer;
});
const onVoiceConsent = vi.fn();
beforeEach(() => {
  mocks.state = [];
  mocks.record.mockReset();
  mocks.prepare.mockReset().mockImplementation(() => Promise.resolve());
  mocks.stop.mockReset().mockImplementation(() => Promise.resolve());
  onVoiceConsent.mockClear();
  mocks.live = false;
  mocks.os = 'android';
  mocks.audioMode.mockClear();
});
function render(askBeforeVoice: boolean, value = '') {
  mocks.cursor = 0;
  return elements(
    Composer({
      name: 'Hermes',
      value,
      onChange: () => undefined,
      onSend: () => undefined,
      onVoiceSend: () => undefined,
      askBeforeVoice,
      onVoiceConsent,
    }),
  );
}
const of = (all: ReactElement<Props>[], type: string) => all.filter((e) => e.type === type);
const mic = (all: ReactElement<Props>[]) => {
  const found = of(all, 'Pressable').find(
    (p) => p.props.accessibilityLabel === 'Record voice note',
  );
  if (found === undefined) throw new Error('no mic');
  return found.props.onPress as () => void;
};
const card = (all: ReactElement<Props>[]) => of(all, 'VoiceConsentCard');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the message box', () => {
  const box = (value: string) => {
    const input = of(render(false, value), 'TextInput')[0];
    return {
      ...(input.props.style as { height?: number; maxHeight?: number; minWidth?: number }[])[2],
      type: (text: string) => (input.props.onChangeText as (text: string) => void)(text),
      report: (height: number) =>
        (input.props.onContentSizeChange as (event: unknown) => void)({
          nativeEvent: { contentSize: { height } },
        }),
    };
  };

  it('goes back to one line when Send empties it, whatever Android reports late', () => {
    box('long').report(300);
    expect(box('long').height).toBe(144);
    expect(box('').height).toBe(28);
    // The text is gone, but Android first reports the box's own old height.
    box('').report(144);
    expect(box('').height).toBe(28);
    box('').report(24);
    expect(box('').height).toBe(24);
  });

  it('grows again for the next text, typed or set from code', () => {
    box('').report(24);
    box('long').report(300);
    expect(box('long').height).toBe(144);
  });

  it('sizes itself on iPhone, whatever height was reported', () => {
    mocks.os = 'ios';
    box('long').report(300);
    expect(box('').height).toBeUndefined();
    expect(box('').maxHeight).toBe(144);
  });

  it('is measured again on iPhone when code changes the text, not while typing', () => {
    mocks.os = 'ios';
    box('').type('hello');
    expect(box('hello').minWidth).toBe(0);
    expect(box('hello').minWidth).toBe(0);
    // Send empties it.
    box('');
    expect(box('').minWidth).toBe(1);
    // A draft set from code.
    box('a saved draft');
    expect(box('a saved draft').minWidth).toBe(0);
  });
});

describe('the mic in a private chat', () => {
  it('closes the card when the chat no longer asks', async () => {
    mic(render(true))();
    await flush();
    expect(card(render(false))).toHaveLength(0);
    // Asking again later does not reopen it without a tap.
    render(false);
    expect(card(render(true))).toHaveLength(0);
  });

  it('shows the card and does not record', async () => {
    mic(render(true))();
    await flush();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(card(render(true))).toHaveLength(1);
  });

  it('"Not now" hides the card, stores nothing and records nothing', async () => {
    mic(render(true))();
    (card(render(true))[0]?.props.onCancel as () => void)();
    await flush();
    expect(card(render(true))).toHaveLength(0);
    expect(onVoiceConsent).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('"Record" stores the consent, then records at once', async () => {
    mic(render(true))();
    (card(render(true))[0]?.props.onRecord as () => void)();
    expect(onVoiceConsent).toHaveBeenCalledOnce();
    await flush();
    expect(mocks.permission).toHaveBeenCalled();
    expect(mocks.record).toHaveBeenCalledOnce();
  });

  it('with consent given, the mic records straight away', async () => {
    mic(render(false))();
    await flush();
    expect(mocks.record).toHaveBeenCalledOnce();
    expect(card(render(false))).toHaveLength(0);
  });
});

/** Like expo-audio: preparing twice without a stop is refused (TWRING-APP-8). */
function realisticRecorder() {
  let prepared = false;
  mocks.prepare.mockImplementation(async () => {
    await flush();
    if (prepared) throw new Error('AudioRecorder has already been prepared.');
    prepared = true;
  });
  mocks.stop.mockImplementation(() => {
    prepared = false;
    return Promise.resolve();
  });
}
const noteOf = (all: ReactElement<Props>[]) =>
  of(all, 'Text')
    .map((t) => t.props.children)
    .filter((c) => typeof c === 'string' && c.includes("Couldn't record"));

describe('starting a voice note (TWRING-APP-8)', () => {
  it('a second tap while the first is still starting is ignored', async () => {
    realisticRecorder();
    const all = render(false);
    mic(all)();
    mic(all)();
    await flush();
    await flush();
    await flush();
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
    expect(mocks.record).toHaveBeenCalledTimes(1);
    expect(noteOf(render(false))).toEqual([]);
  });

  it('a start that fails after preparing releases the recorder, so the next tap works', async () => {
    realisticRecorder();
    mocks.record.mockImplementationOnce(() => {
      throw new Error('record failed');
    });
    mic(render(false))();
    await flush();
    await flush();
    await flush();
    expect(noteOf(render(false))).toHaveLength(1);
    mic(render(false))();
    await flush();
    await flush();
    await flush();
    expect(mocks.record).toHaveBeenCalledTimes(2);
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
  });

  it('leaving the chat while a note is still starting records nothing', async () => {
    realisticRecorder();
    mic(render(false))();
    // The screen loses focus before the permission and audio setup finish.
    mocks.focus?.()?.();
    await flush();
    await flush();
    await flush();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(noteOf(render(false))).toEqual([]);
    // Back on the chat, the next tap records as normal.
    mic(render(false))();
    await flush();
    await flush();
    await flush();
    expect(mocks.record).toHaveBeenCalledOnce();
  });

  it('leaving while the recorder prepares releases it, and the next tap records', async () => {
    let prepared = false;
    mocks.prepare.mockImplementation(async () => {
      await flush();
      if (prepared) throw new Error('AudioRecorder has already been prepared.');
      prepared = true;
      if (mocks.record.mock.calls.length === 0 && mocks.stop.mock.calls.length === 0)
        mocks.focus?.()?.();
    });
    mocks.stop.mockImplementation(() => {
      prepared = false;
      return Promise.resolve();
    });
    mic(render(false))();
    await flush();
    await flush();
    await flush();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(noteOf(render(false))).toEqual([]);
    mic(render(false))();
    await flush();
    await flush();
    await flush();
    expect(mocks.record).toHaveBeenCalledOnce();
  });
});

describe('the mic during a call (TWRING-APP-J)', () => {
  const hangUpNote = (all: ReactElement<Props>[]) =>
    of(all, 'Text').filter((t) => t.props.children === 'Hang up to record a voice note');

  it('refuses to record while a call is live, and says why', async () => {
    mocks.permission.mockClear();
    mocks.live = true;
    mic(render(false))();
    mic(render(true))();
    await flush();
    expect(mocks.permission).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(card(render(true))).toHaveLength(0);
    const note = hangUpNote(render(false));
    expect(note).toHaveLength(1);
    expect(note[0]?.props.accessibilityLiveRegion).toBe('polite');
  });

  it('records again once the call has ended', async () => {
    mocks.live = true;
    mic(render(false))();
    mocks.live = false;
    mic(render(false))();
    await flush();
    expect(mocks.record).toHaveBeenCalledOnce();
  });

  it('a call that starts during the permission prompt records nothing', async () => {
    let grant: (value: { granted: boolean }) => void = () => undefined;
    mocks.permission.mockImplementationOnce(
      () => new Promise<{ granted: boolean }>((resolve) => (grant = resolve)),
    );
    mic(render(false))();
    mocks.live = true;
    grant({ granted: true });
    await flush();
    await flush();
    expect(mocks.audioMode).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(hangUpNote(render(false))).toHaveLength(1);
  });

  it('cancelling a note recorded before the call does not touch the call audio', async () => {
    mic(render(false))();
    await flush();
    await flush();
    expect(mocks.record).toHaveBeenCalledOnce();
    mocks.audioMode.mockClear();
    mocks.live = true;
    const cancel = of(render(false), 'Pressable').find(
      (p) => p.props.accessibilityLabel === 'Cancel voice note',
    );
    (cancel?.props.onPress as () => void)();
    await flush();
    await flush();
    expect(mocks.stop).toHaveBeenCalled();
    expect(mocks.audioMode).not.toHaveBeenCalled();
  });
});

import type * as ReactModule from 'react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** "Fix this" fills the box and opens the keyboard at the end, once for each request. */
const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as (() => unknown)[],
}));
vi.mock('react', async (importOriginal) => {
  const slot = (make: () => unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = make();
    return hooks.slots[index];
  };
  return {
    ...(await importOriginal<typeof ReactModule>()),
    useCallback: (fn: unknown) => fn,
    useRef: (current: unknown) => slot(() => ({ current })),
    useState: (initial: unknown) => [
      slot(() => (typeof initial === 'function' ? (initial as () => unknown)() : initial)),
      () => undefined,
    ],
    useLayoutEffect: (run: () => void) => run(),
    useEffect: (run: () => unknown) => void hooks.effects.push(run),
  };
});
vi.mock('expo-router', () => ({ useFocusEffect: () => undefined }));
vi.mock('react-native', () => ({
  Animated: {
    Value: class {
      setValue() {}
    },
    View: 'AnimatedView',
  },
  StyleSheet: { create: (styles: unknown) => styles },
  Platform: { OS: 'android' },
  useWindowDimensions: () => ({ fontScale: 1 }),
  Pressable: 'Pressable',
  Text: 'Text',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('expo-audio', () => ({
  AudioModule: {},
  RecordingPresets: { HIGH_QUALITY: {} },
  setAudioModeAsync: () => Promise.resolve(),
  useAudioRecorder: () => ({}),
}));
vi.mock('expo-file-system', () => ({ File: class {} }));
vi.mock('react-native-reanimated', () => ({ useReducedMotion: () => true }));
vi.mock('react-native-svg', () => ({ default: 'Svg', Path: 'Path' }));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => {
  const any = new Proxy({}, { get: () => ({ fontSize: 0 }) });
  return { glow: any, radius: any, type: any, callPalette: any, usePalette: () => any };
});
vi.mock('@/threads/presentation', () => ({ callDuration: () => '' }));
vi.mock('@/observability/sentry', () => ({}));
vi.mock('@/call/call-live', () => ({ isCallLive: () => false, useCallLive: () => false }));
vi.mock('../../call/call-audio-guard', () => ({ HANG_UP_TO_RECORD: '' }));
vi.mock('./PrivateChat', () => ({ VoiceConsentCard: 'VoiceConsentCard' }));
vi.mock('./AttachSheet', () => ({ AttachSheet: 'AttachSheet' }));
vi.mock('./AttachmentTray', () => ({ AttachmentTray: 'AttachmentTray' }));

import { Composer } from './Composer';

const input = { focus: vi.fn(), setSelection: vi.fn() };
type Props = { children?: unknown; ref?: { current: unknown } };
function find(node: unknown): ReactElement<Props> | undefined {
  if (Array.isArray(node)) return node.map(find).find(Boolean);
  if (!node || typeof node !== 'object' || !('props' in node)) return undefined;
  const element = node as ReactElement<Props>;
  return element.type === 'TextInput' ? element : find(element.props.children);
}
function draw(focusRequest: number, value = 'About "Book it": ') {
  hooks.cursor = 0;
  hooks.effects = [];
  const box = find(
    Composer({
      name: 'Hermes',
      value,
      onChange: () => undefined,
      onSend: () => undefined,
      onVoiceSend: () => undefined,
      focusRequest,
    }),
  );
  box!.props.ref!.current = input;
  for (const run of hooks.effects) run();
  vi.advanceTimersByTime(1000);
}
beforeEach(() => {
  vi.useFakeTimers();
  hooks.slots = [];
  input.focus.mockClear();
  input.setSelection.mockClear();
});
afterEach(() => vi.useRealTimers());

it('opens the keyboard with the cursor at the end, once for each request', () => {
  draw(0, '');
  expect(input.focus).not.toHaveBeenCalled();
  draw(1);
  expect(input.focus).toHaveBeenCalledOnce();
  expect(input.setSelection).toHaveBeenCalledWith(17, 17);
  draw(1);
  expect(input.focus).toHaveBeenCalledOnce();
  draw(2);
  expect(input.focus).toHaveBeenCalledTimes(2);
});

it('a box drawn again from scratch does not answer an old request', () => {
  draw(3);
  expect(input.focus).not.toHaveBeenCalled();
});

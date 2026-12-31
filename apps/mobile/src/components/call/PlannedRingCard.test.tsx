import type { PlannedRing } from '@twring/contracts';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { QuietHours } from '../../call/planned-ring';
import { createPlannedRing, type PlannedRingModel } from '../../call/planned-ring-model';

const NOW = new Date(2027, 0, 1, 18, 42);
const t = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  fontScale: 1,
  now: undefined as Date | undefined,
  os: 'ios',
  whenDone: undefined as Record<string, unknown> | undefined,
  announce: vi.fn(),
  haptic: vi.fn(),
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactModule>()),
  useState: (initial: unknown) => {
    const at = t.cursor++;
    if (!(at in t.slots)) {
      t.slots[at] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    }
    return [t.slots[at], (next: unknown) => void (t.slots[at] = next)];
  },
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: t.announce },
  Platform: {
    get OS() {
      return t.os;
    },
  },
  Pressable: 'Pressable',
  StyleSheet: { create: (s: unknown) => s },
  Text: 'Text',
  View: 'View',
  useWindowDimensions: () => ({ fontScale: t.fontScale }),
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: () => 'fade' },
  useReducedMotion: () => false,
}));
vi.mock('@/api/errors', () => ({
  apiErrorCopy: (e: Error) => ({ message: e.message, retryable: true }),
}));
vi.mock('@/call/planned-ring', () => import('../../call/planned-ring'));
vi.mock('@/components/call/PlannedRingSheet', () => import('./PlannedRingSheet'));
vi.mock('@/components/call/RingMeWhenDone', () => ({
  AskedToRing: 'AskedToRing',
  useRingWhenDone: () => t.whenDone,
}));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/GhostButton', () => ({ GhostButton: 'GhostButton' }));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('@/components/TimePickerSheet', async () => ({
  Stepper: 'Stepper',
  stepClock: (await import('../TimePickerSheet')).stepClock,
}));
vi.mock('@/hooks/useNow', () => ({ useNow: () => t.now }));
vi.mock('@/platform/haptics', () => ({ playCallFeedback: t.haptic }));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  callPalette: {},
  cutEdge: '',
  radius: {},
  space: {},
  type: {},
  usePalette: () => ({}),
}));

import { PlannedRingCard } from './PlannedRingCard';
import { PlannedRingBody } from './PlannedRingSheet';

type Props = Record<string, unknown> & {
  label?: string;
  disabled?: boolean;
  onPress?: () => void;
  onRetry?: () => void;
  onStep?: (direction: 1 | -1) => void;
  children?: ReactNode;
};
type El = ReactElement<Props>;
const elements = (node: ReactNode): El[] =>
  Children.toArray(node).flatMap((child) =>
    isValidElement<Props>(child) ? [child, ...elements(child.props.children)] : [],
  );
const text = (els: El[]) =>
  els.filter((e) => e.type === 'Text').map((e) => (e.props.children as string).replace(/\s/g, ' '));
const button = (els: El[], label: string) =>
  els.find((e) => e.props.label?.replace(/\s/g, ' ') === label);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const agent = { id: 'a1', name: 'Hermes', protocol: 'cord-connector' as const };
const bookedAt = (due: Date): PlannedRing => ({
  id: `plr_${'a'.repeat(20)}`,
  agent_id: 'a1',
  due_at: due.toISOString(),
  created_at: NOW.toISOString(),
});
const planRing = vi.fn();
const cancelPlannedRing = vi.fn();
let model: PlannedRingModel;
async function ready(planned: PlannedRing | null = null, quiet: QuietHours = null) {
  model = createPlannedRing({
    agentId: 'a1',
    api: {
      plannedRing: () => Promise.resolve({ planned, can_plan: true }),
      ringSettings: () => Promise.resolve({ dnd: false, quiet_hours: quiet }),
      planRing,
      cancelPlannedRing,
    },
  });
  model.load();
  await flush();
}
const card = (): El[] => {
  t.cursor = 0;
  return elements(
    PlannedRingCard({
      ring: { state: model.getState(), model },
      name: 'Hermes',
      call: { status: 'ENDED', callId: 'c1' },
      connectedAt: 0,
      agent,
    }),
  );
};
const onClose = vi.fn();
const sheet = (canCancel = false): El[] => {
  t.cursor = 0;
  return elements(
    PlannedRingBody({
      ring: { state: model.getState(), model },
      name: 'Hermes',
      canCancel,
      onClose,
    }),
  );
};
const sheetOpen = (els: El[]) => els.find((e) => typeof e.type === 'function')?.props.visible;
const radio = (els: El[], label: string) =>
  els.find((e) => e.type === 'Pressable' && text(elements(e.props.children))[0] === label)!;

beforeEach(() => {
  t.slots = [];
  t.fontScale = 1;
  t.now = NOW;
  t.os = 'ios';
  t.whenDone = { agent, request: { kind: 'idle' }, ask: vi.fn(), retry: vi.fn() };
  t.announce.mockReset();
  t.haptic.mockReset();
  onClose.mockReset();
  planRing.mockReset().mockImplementation((_: string, due: Date) => Promise.resolve(bookedAt(due)));
  cancelPlannedRing.mockReset().mockResolvedValue(undefined);
});

describe('the card after a good call', () => {
  it('offers tomorrow at 9 and books it with one tap, once', async () => {
    await ready();
    const offer = card();
    expect(text(offer)).toEqual([
      'Want a call tomorrow?',
      'Hermes will ring you with something useful.',
    ]);
    expect(offer.flatMap((e) => e.props.label ?? []).map((l) => l.replace(/\s/g, ' '))).toEqual([
      'Ring me tomorrow, 9:00 AM',
      'Another time',
      "When it's done",
    ]);
    const book = button(offer, 'Ring me tomorrow, 9:00 AM')!;
    book.props.onPress?.();
    book.props.onPress?.();
    expect(button(card(), 'Ring me tomorrow, 9:00 AM')?.props.disabled).toBe(true);
    await flush();
    expect(planRing.mock.calls).toEqual([['a1', new Date(2027, 0, 2, 9, 0)]]);
    expect(text(card())).toEqual([
      'Tomorrow, 9:00 AM',
      'Hermes will ring you. Keep its computer on.',
    ]);
    expect(card().some((e) => e.props.accessibilityLiveRegion === 'polite')).toBe(true);
    expect(t.haptic.mock.calls).toEqual([['connected']]);
    expect(t.announce).toHaveBeenCalledTimes(1);
  });

  it('offers this morning in the small hours', async () => {
    t.now = new Date(2027, 0, 2, 1, 30);
    await ready();
    expect(text(card())[0]).toBe('Want a call this morning?');
    button(card(), 'Ring me today, 9:00 AM')!.props.onPress?.();
    await flush();
    expect(planRing.mock.calls).toEqual([['a1', new Date(2027, 0, 2, 9, 0)]]);
  });

  it('keeps the offer when booking fails, and tries again', async () => {
    planRing.mockRejectedValueOnce(new Error('No internet.'));
    await ready();
    button(card(), 'Ring me tomorrow, 9:00 AM')?.props.onPress?.();
    await flush();
    const failed = card();
    expect(text(failed)).toContain('Want a call tomorrow?');
    expect(button(failed, 'Ring me tomorrow, 9:00 AM')?.props.disabled).toBe(false);
    expect(t.haptic).not.toHaveBeenCalled();
    const notice = failed.find((e) => e.type === 'ErrorNotice')!;
    expect(notice.props.error).toMatchObject({ message: 'No internet.' });
    notice.props.onRetry?.();
    await flush();
    expect(text(card())[0]).toBe('Tomorrow, 9:00 AM');
  });

  it('shows a booking made elsewhere, and cancelling brings the offer back', async () => {
    await ready(bookedAt(new Date(2027, 0, 1, 20, 0)));
    expect(text(card())[0]).toBe('Today, 8:00 PM');
    button(card(), 'Cancel')?.props.onPress?.();
    await flush();
    expect(cancelPlannedRing).toHaveBeenCalledTimes(1);
    expect(text(card())[0]).toBe('Want a call tomorrow?');
  });

  it('moves the one tap out of the quiet hours, and drops it when they are all day', async () => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    await ready(null, { enabled: true, start: '22:00', end: '10:00', tz });
    expect(button(card(), 'Ring me tomorrow, 12:00 PM')).toBeDefined();
    await ready(null, { enabled: true, start: '00:00', end: '00:00', tz });
    expect(card().flatMap((e) => e.props.label ?? [])).toEqual(['Another time', "When it's done"]);
  });

  it('asks for a ring when it is done, and says so in its place', async () => {
    await ready();
    button(card(), "When it's done")?.props.onPress?.();
    expect(t.whenDone?.ask).toHaveBeenCalledTimes(1);
    t.whenDone = { ...t.whenDone, request: { kind: 'asked' } };
    expect(card().map((e) => e.type)).toContain('AskedToRing');
    expect(text(card())).toEqual([]);
    t.whenDone = { ...t.whenDone, request: { kind: 'failed', error: new Error('no') } };
    expect(text(card())[0]).toBe('Want a call tomorrow?');
    card()
      .find((e) => e.type === 'ErrorNotice')
      ?.props.onRetry?.();
    expect(t.whenDone.retry).toHaveBeenCalledTimes(1);
  });

  it('has no such button for an agent that cannot, and never cuts words at large text', async () => {
    t.whenDone = undefined;
    t.fontScale = 2;
    await ready(bookedAt(new Date(2027, 0, 2, 9, 0)));
    expect(card().filter((e) => e.props.numberOfLines !== undefined)).toEqual([]);
    await ready();
    expect(button(card(), "When it's done")).toBeUndefined();
    expect(card().filter((e) => e.props.numberOfLines !== undefined)).toEqual([]);
  });

  it('opens the sheet from Another time and from Change', async () => {
    await ready();
    expect(sheetOpen(card())).toBe(false);
    button(card(), 'Another time')?.props.onPress?.();
    expect(sheetOpen(card())).toBe(true);
    t.slots = [];
    await ready(bookedAt(new Date(2027, 0, 2, 9, 0)));
    button(card(), 'Change')?.props.onPress?.();
    expect(sheetOpen(card())).toBe(true);
  });
});

describe('picking the time', () => {
  const book = (els: El[]) => els.find((e) => e.type === 'PrimaryButton')!;
  const label = (els: El[]) => book(els).props.label?.replace(/\s/g, ' ');

  it('starts on tomorrow at 9; today has only the times still to come', async () => {
    await ready();
    expect(label(sheet())).toBe('Ring me tomorrow, 9:00 AM');
    expect(text(sheet()).at(-1)).toBe('If its computer is off then, you get a message.');
    radio(sheet(), 'Today').props.onPress?.();
    expect(label(sheet())).toBe('Ring me today, 8:00 PM');
    expect(radio(sheet(), '6:00 PM').props).toMatchObject({
      disabled: true,
      accessibilityHint: 'Already past',
    });
    expect(radio(sheet(), '8:00 PM').props.accessibilityState).toMatchObject({ selected: true });
  });

  it('books, announces and closes; a second tap does nothing', async () => {
    await ready();
    radio(sheet(), '6:00 PM').props.onPress?.();
    const els = sheet();
    book(els).props.onPress?.();
    book(els).props.onPress?.();
    await flush();
    expect(planRing.mock.calls).toEqual([['a1', new Date(2027, 0, 2, 18, 0)]]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(t.haptic).toHaveBeenCalledTimes(1);
  });

  it('an exact time already past today cannot be booked, and says why', async () => {
    await ready();
    radio(sheet(), 'Today').props.onPress?.();
    button(sheet(), 'Choose an exact time')?.props.onPress?.();
    const hour = () => sheet().find((e) => e.type === 'Stepper' && e.props.unit === 'hour')!;
    hour().props.onStep?.(-1);
    expect(label(sheet())).toBe('Ring me today, 7:00 PM');
    expect(book(sheet()).props.disabled).toBe(false);
    hour().props.onStep?.(-1);
    expect(book(sheet()).props.disabled).toBe(true);
    expect(text(sheet()).at(-1)).toBe('That time has already passed. Pick a later one.');
  });

  it('a time in the quiet hours cannot be booked, and says why', async () => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    await ready(null, { enabled: true, start: '21:00', end: '08:30', tz });
    expect(radio(sheet(), '8:00 AM').props).toMatchObject({
      disabled: true,
      accessibilityHint: 'Inside your quiet hours',
    });
    button(sheet(), 'Choose an exact time')?.props.onPress?.();
    sheet()
      .find((e) => e.type === 'Stepper')!
      .props.onStep?.(-1);
    expect(book(sheet()).props.disabled).toBe(true);
    expect(text(sheet()).at(-1)).toBe(
      'That time is inside your quiet hours. Your phone would not ring.',
    );
  });

  it('stays open with the reason when booking fails; another time clears it', async () => {
    planRing.mockRejectedValueOnce(new Error('No internet.'));
    await ready();
    book(sheet()).props.onPress?.();
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(sheet().find((e) => e.type === 'ErrorNotice')?.props.error).toMatchObject({
      message: 'No internet.',
    });
    expect(book(sheet()).props.disabled).toBe(false);
    radio(sheet(), '3:00 PM').props.onPress?.();
    expect(sheet().some((e) => e.type === 'ErrorNotice')).toBe(false);
  });

  it('opens on what is booked, an exact time included, and cancels only where asked to', async () => {
    await ready(bookedAt(new Date(2027, 0, 1, 19, 35)));
    expect(label(sheet())).toBe('Ring me today, 7:35 PM');
    expect(
      sheet()
        .filter((e) => e.type === 'Stepper')
        .map((e) => e.props.value),
    ).toEqual(['19', '35']);
    expect(button(sheet(), 'Cancel this call')).toBeUndefined();
    button(sheet(true), 'Cancel this call')?.props.onPress?.();
    await flush();
    expect(cancelPlannedRing).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { expect, it, vi } from 'vitest';

const slots = vi.hoisted(() => ({ state: [] as unknown[], cursor: 0 }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useEffect: () => undefined,
    useRef: (initial: unknown) => ({ current: initial }),
    useState: (initial: unknown) => {
      const slot = slots.cursor++;
      if (!(slot in slots.state)) slots.state[slot] = initial;
      return [
        slots.state[slot],
        (next: unknown) => {
          slots.state[slot] = next;
        },
      ];
    },
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
}));
vi.mock('@/theme/fonts', () => ({ font: { body: 'body' } }));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({ textPrimary: 'p', textSecondary: 's', textTertiary: 't', border: 'b' }),
}));

import { UnavailableRow } from './UnavailableRow';

function render(label: string, onRetry: () => void | Promise<void>) {
  slots.cursor = 0;
  return UnavailableRow({ label, onRetry }) as El;
}
type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const kids = (el: El) => Children.toArray(el.props.children).filter(isValidElement) as El[];

it('keeps the label, says it is unavailable and retries with a 48 pt labelled button', () => {
  const onRetry = vi.fn();
  const row = render("Today's calling", onRetry);
  const [text, button] = kids(row);
  const lines = kids(text).map((k) => k.props.children);
  expect(lines).toEqual(["Today's calling", 'Unavailable right now']);
  expect(button.props).toMatchObject({
    accessibilityRole: 'button',
    accessibilityLabel: "Try again: Today's calling",
  });
  (button.props.onPress as () => void)();
  expect(onRetry).toHaveBeenCalledTimes(1);
  const style = (button.props.style as (s: { pressed: boolean }) => unknown[])({ pressed: false });
  expect(style[0]).toMatchObject({ minHeight: 48, minWidth: 48 });
});

it('is never red', () => {
  const row = render('Language you speak', vi.fn());
  expect(JSON.stringify(row)).not.toContain('danger');
});

it('says Trying again, disabled and busy, until the retry settles, then offers it again', async () => {
  slots.state = [];
  let finish: () => void = () => undefined;
  const onRetry = () => new Promise<void>((resolve) => (finish = resolve));
  const press = () => {
    const button = kids(render('Language you speak', onRetry))[1];
    (button.props.onPress as () => void)();
  };
  press();
  let button = kids(render('Language you speak', onRetry))[1];
  expect(button.props.accessibilityState).toEqual({ busy: true, disabled: true });
  expect(JSON.stringify(button)).toContain('Trying again');
  finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  button = kids(render('Language you speak', onRetry))[1]!;
  expect(button.props.accessibilityState).toEqual({ busy: false, disabled: false });
  expect(JSON.stringify(button)).toContain('Try again');
});

import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  sendAppFeedback: vi.fn(),
  haptic: vi.fn(),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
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
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
}));
vi.mock('expo-router', () => ({ router: { back: vi.fn() } }));
vi.mock('@/api', () => ({ twringApi: () => ({ sendAppFeedback: mocks.sendAppFeedback }) }));
vi.mock('@/auth', () => ({ useAuth: () => ({ status: 'signed_in', email: 'a@example.com' }) }));
vi.mock('@/components/Field', () => ({ Field: 'Field' }));
vi.mock('@/components/NoticeLine', () => ({ NoticeLine: 'NoticeLine' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('@/feedback/send', () => import('../feedback/send'));
vi.mock('@/platform/haptics', () => ({ playCallFeedback: mocks.haptic }));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({}) }),
  usePalette: () => ({ textPrimary: 'p', textSecondary: 's', danger: 'red' }),
}));

import { ApiError } from '../api/client';
import FeedbackScreen from '../app/settings/feedback';

type Props = Record<string, unknown> & { children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...Children.toArray(element.props.children).flatMap(elements)];
}
const render = () => {
  mocks.cursor = 0;
  return FeedbackScreen() as ReactElement<Props>;
};
const has = (type: string) => elements(render()).some((element) => element.type === type);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Writes a note, then presses Send (the footer's primary button). */
async function sendNote() {
  const field = elements(render()).find((element) => element.type === 'Field')!;
  (field.props.onChangeText as (value: string) => void)('The ring was quiet.');
  const footer = render().props.footer as ReactElement<Props>;
  (footer.props.onPress as () => void)();
  await flush();
}

beforeEach(() => {
  mocks.state = [];
  mocks.sendAppFeedback.mockReset();
  mocks.haptic.mockReset();
});

describe('feedback results', () => {
  it('an unsent note is there again after leaving the screen, and gone once it was sent', async () => {
    const note = () =>
      elements(render()).find((element) => element.type === 'Field')!.props.value as string;
    mocks.sendAppFeedback.mockRejectedValueOnce(new Error('offline'));
    await sendNote();
    mocks.state = [];
    expect(note()).toBe('The ring was quiet.');
    mocks.sendAppFeedback.mockResolvedValueOnce(undefined);
    await sendNote();
    mocks.state = [];
    expect(note()).toBe('');
  });

  it('a rate limit is a quiet notice: no alert, no red, no error buzz', async () => {
    mocks.sendAppFeedback.mockRejectedValue(new ApiError('http', 'rate_limited'));
    await sendNote();
    expect(has('NoticeLine')).toBe(true);
    const json = JSON.stringify(render());
    expect(json).not.toContain('alert');
    expect(json).not.toContain('red');
    expect(mocks.haptic).not.toHaveBeenCalledWith('error');
  });

  it('a network failure stays a red alert', async () => {
    mocks.sendAppFeedback.mockRejectedValue(new ApiError('network'));
    await sendNote();
    expect(has('NoticeLine')).toBe(false);
    const json = JSON.stringify(render());
    expect(json).toContain('alert');
    expect(json).toContain('red');
    expect(mocks.haptic).toHaveBeenCalledWith('error');
  });
});

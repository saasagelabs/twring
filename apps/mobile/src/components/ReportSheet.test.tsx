import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  sendFeedback: vi.fn(),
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
  StyleSheet: { create: (s: unknown) => s },
  Text: 'Text',
  View: 'View',
}));
vi.mock('@/api', () => ({ twringApi: () => ({}) }));
vi.mock('@/feedback/send', () => ({ sendFeedback: mocks.sendFeedback }));
vi.mock('@/report/note', () => import('../report/note'));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({}) }),
  usePalette: () => ({ textPrimary: '#fff', textSecondary: '#aaa', danger: '#f00' }),
}));
vi.mock('@/components/Field', () => ({ Field: 'Field' }));
vi.mock('@/components/NoticeLine', () => ({ NoticeLine: 'NoticeLine' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));

import { REPORT_COPY, type ReportTarget } from '../report/note';
import { ReportSheet } from './ReportSheet';

type Props = { label?: string; text?: string; children?: ReactNode; onPress?: () => void };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...Children.toArray(element.props.children).flatMap(elements)];
}

const reply = (isPrivate: boolean): ReportTarget => ({
  kind: 'reply',
  messageId: 'm1',
  agentId: 'a1',
  text: 'Bad reply',
  private: isPrivate,
});
function render(target: ReportTarget = reply(false)) {
  mocks.cursor = 0;
  return elements(ReportSheet({ target, onClose: vi.fn() }));
}
const texts = (target?: ReportTarget) =>
  render(target).flatMap((e) => Children.toArray(e.props.children));
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  mocks.state = [];
  mocks.sendFeedback.mockReset();
});

describe('report sheet', () => {
  it('says private chat text is not sent for a private chat', () => {
    expect(texts(reply(true))).toContain(REPORT_COPY.bodyPrivate);
    mocks.state = [];
    expect(texts(reply(false))).toContain(REPORT_COPY.body);
  });

  it('shows the thanks line after a sent report', async () => {
    mocks.sendFeedback.mockResolvedValue({ ok: true });
    render()
      .find((e) => e.props.label === REPORT_COPY.send)
      ?.props.onPress?.();
    await flush();
    expect(mocks.sendFeedback).toHaveBeenCalledTimes(1);
    expect(texts()).toContain(REPORT_COPY.sent);
  });

  it('shows the error and keeps the form when sending fails', async () => {
    mocks.sendFeedback.mockResolvedValue({ ok: false, kind: 'error', message: 'Offline.' });
    render()
      .find((e) => e.props.label === REPORT_COPY.send)
      ?.props.onPress?.();
    await flush();
    const after = texts();
    expect(after).toContain('Offline.');
    expect(after).not.toContain(REPORT_COPY.sent);
    expect(render().some((e) => e.props.label === REPORT_COPY.send)).toBe(true);
  });
});

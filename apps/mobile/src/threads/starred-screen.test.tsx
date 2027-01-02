import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const starred: Record<string, unknown> = {};
  return { starred };
});
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  Pressable: 'Pressable',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
}));
vi.mock('expo-haptics', () => ({
  selectionAsync: () => Promise.resolve(),
  notificationAsync: () => Promise.resolve(),
  NotificationFeedbackType: { Error: 'error' },
}));
vi.mock('expo-router', () => ({
  router: { push: vi.fn() },
  useLocalSearchParams: () => ({ id: 'a1', name: 'Home agent' }),
}));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/GhostButton', () => ({ GhostButton: 'GhostButton' }));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen', goBack: vi.fn() }));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => ({}),
  space: {},
  type: new Proxy({}, { get: () => ({}) }),
}));
vi.mock('@/threads/after-call', () => import('./after-call'));
vi.mock('@/threads/message-actions', () => import('./message-actions'));
vi.mock('@/threads/presentation', () => ({ rowTime: () => 'Yesterday' }));
vi.mock('@/threads/starred', () => ({
  useStarred: () => mocks.starred,
  starredText: (message: { text: string }) => message.text || 'Photo',
}));

import { router } from 'expo-router';
import { Alert } from 'react-native';
import StarredScreen, {
  STARRED_EMPTY_COPY,
  STARRED_GONE_COPY,
  STARRED_HOW_COPY,
} from '../app/agents/[id]/starred';

type Props = Record<string, unknown> & { children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...Children.toArray(node.props.children).flatMap(elements)];
}
const render = () => elements(StarredScreen());
const labelled = (label: string) => render().find((e) => e.props.accessibilityLabel === label);
const item = (id: string, seq: number, kind: string, text: string) => ({
  message: { id, seq, kind, text, created_at: '2026-12-29T00:00:00.000Z' },
  starred_at: '2026-12-30T00:00:00.000Z',
});
const unstar = vi.fn(() => Promise.resolve());

beforeEach(() => {
  vi.clearAllMocks();
  mocks.starred = {
    status: 'ready',
    items: [item('m9', 9, 'agent_text', 'The plan'), item('m4', 4, 'user_text', '')],
    hasMore: false,
    refreshing: false,
    loadingMore: false,
    refresh: vi.fn(),
    loadMore: vi.fn(),
    unstar,
  };
});

describe('the Starred page', () => {
  it('says who said each one, and opens the chat there', () => {
    expect(labelled('You, Yesterday: Photo')).toBeDefined();
    (labelled('Home agent, Yesterday: The plan')!.props.onPress as () => void)();
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/chats/[agentId]',
      params: { agentId: 'a1', messageId: 'm9', seq: '9' },
    });
  });

  it('unstars from the star and a screen reader, never by a long press', () => {
    const row = labelled('Home agent, Yesterday: The plan')!;
    expect(row.props.onLongPress).toBeUndefined();
    (row.props.onAccessibilityAction as (e: object) => void)({
      nativeEvent: { actionName: 'unstar' },
    });
    const star = labelled('Unstar message from Home agent, Yesterday')!;
    (star.props.onPress as () => void)();
    expect(unstar.mock.calls).toEqual([['m9'], ['m9']]);
  });

  it('says plainly when a star could not be removed', async () => {
    unstar.mockRejectedValueOnce(new Error('no'));
    (labelled('Unstar message from You, Yesterday')!.props.onPress as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    expect(Alert.alert).toHaveBeenCalledWith("Couldn't remove the star", expect.any(String));
  });

  it('explains itself when empty, and when the agent is gone', () => {
    const words = () => render().map((e) => e.props.children);
    mocks.starred.items = [];
    expect(words()).toEqual(expect.arrayContaining([STARRED_EMPTY_COPY, STARRED_HOW_COPY]));
    mocks.starred.status = 'gone';
    expect(words()).toContain(STARRED_GONE_COPY);
    expect(words()).not.toContain(STARRED_EMPTY_COPY);
  });
});

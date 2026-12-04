import type { MediaItem } from '@twring/contracts';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  media: {},
  state: [] as unknown[],
  cursor: 0,
  threads: [] as unknown[],
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useEffect: () => undefined,
    useRef: (initial: unknown) => ({ current: initial }),
    useState: (initial: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state)) mocks.state[slot] = initial;
      return [
        mocks.state[slot],
        (next: unknown) => {
          mocks.state[slot] =
            typeof next === 'function'
              ? (next as (p: unknown) => unknown)(mocks.state[slot])
              : next;
        },
      ];
    },
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  Text: 'Text',
  View: 'View',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
  useWindowDimensions: () => ({ width: 390 }),
}));
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: 'a1', name: 'Home agent' }),
}));
vi.mock('@/api', () => ({ twringApi: () => undefined }));
vi.mock('@/components/chat/Attachments', () => ({ shareAttachment: vi.fn() }));
vi.mock('@/components/chat/ImageViewer', () => ({ ImageViewer: 'ImageViewer' }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/GhostButton', () => ({ GhostButton: 'GhostButton' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen', goBack: vi.fn() }));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => ({}),
  space: { xs: 1, sm: 1, md: 1, lg: 1 },
  radius: { xs: 1 },
  type: new Proxy({}, { get: () => ({}) }),
}));
vi.mock('@/threads/files', () => ({ humanSize: (bytes: number) => `${bytes} B` }));
vi.mock('@/threads/media', () => ({
  useMedia: () => mocks.media,
  mediaGrid: (width: number) => ({ columns: 3, size: Math.floor(width / 3) }),
}));
vi.mock('@/threads/chats', () => ({ useChatList: () => ({ threads: mocks.threads }) }));

import { goBack } from '@/components/Screen';
import MediaScreen, {
  MEDIA_EMPTY_COPY,
  MEDIA_GONE_COPY,
  MEDIA_NOT_YET_COPY,
  MEDIA_PRIVATE_COPY,
  FILE_OPEN_FAILED_COPY,
  PHOTO_FAILED_COPY,
  requestSources,
  retryPhoto,
  tileLabel,
} from '../app/agents/[id]/media';

type Props = { label?: string; accessibilityLabel?: string; children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...Children.toArray(element.props.children).flatMap(elements)];
}
function render() {
  mocks.cursor = 0;
  return MediaScreen();
}
const labels = (tree: ReactElement) =>
  elements(tree).flatMap((e) =>
    [e.props.label, e.props.accessibilityLabel].filter((v): v is string => v !== undefined),
  );
const text = (tree: ReactElement) => JSON.stringify(tree);
const base = {
  status: 'ready',
  items: [],
  hasMore: false,
  refreshing: false,
  loadingMore: false,
  refresh: vi.fn(),
  loadMore: vi.fn(),
};

beforeEach(() => {
  mocks.state = [];
  mocks.media = { ...base };
  mocks.threads = [];
});

describe('Photos and files screen', () => {
  it('shows a calm note when the server has no list yet', () => {
    mocks.media = { ...base, status: 'not_yet' };
    const tree = render();
    expect(text(tree)).toContain(MEDIA_NOT_YET_COPY);
    expect(elements(tree).some((e) => e.type === 'ErrorNotice')).toBe(false);
  });

  it('says the agent is gone with one Back button', () => {
    mocks.media = { ...base, status: 'gone' };
    const tree = render();
    expect(text(tree)).toContain(MEDIA_GONE_COPY);
    expect(MEDIA_GONE_COPY).toBe('This agent is no longer here.');
    const back = elements(tree).find((e) => e.props.label === 'Back');
    expect(back?.props).toMatchObject({ onPress: goBack });
    expect(text(tree)).not.toContain(MEDIA_NOT_YET_COPY);
  });

  it('words the self-hosted note plainly', () => {
    expect(MEDIA_NOT_YET_COPY).toBe('Photos and files will show here once this server is updated.');
  });

  it('shows the empty state', () => {
    expect(text(render())).toContain(MEDIA_EMPTY_COPY);
  });

  it('shows an error with a retry', () => {
    mocks.media = { ...base, status: 'error', error: { message: 'Offline', retryable: true } };
    const notice = elements(render()).find((e) => e.type === 'ErrorNotice');
    expect(notice?.props).toMatchObject({ onRetry: base.refresh });
  });

  it('labels photos by who sent them and lists files with size and sender', () => {
    mocks.media = {
      ...base,
      hasMore: true,
      items: [
        {
          id: 'p1',
          name: 'a.jpg',
          mime_type: 'image/jpeg',
          size_bytes: 5,
          direction: 'received',
          created_at: '2026-11-20T10:00:00.000Z',
        },
        {
          id: 'p2',
          name: 'b.jpg',
          mime_type: 'image/jpeg',
          size_bytes: 5,
          direction: 'sent',
          created_at: '2026-11-20T10:00:00.000Z',
        },
        {
          id: 'd1',
          name: 'notes.pdf',
          mime_type: 'application/pdf',
          size_bytes: 42,
          direction: 'sent',
          created_at: '2026-11-20T10:00:00.000Z',
        },
      ],
    };
    const out = labels(render());
    expect(out.some((l) => l.startsWith('Photo from Home agent, '))).toBe(true);
    expect(out.some((l) => l.startsWith('Photo you sent, '))).toBe(true);
    expect(out.some((l) => l.startsWith('notes.pdf, 42 B · You sent'))).toBe(true);
    expect(out).toContain('Show older');
  });

  it('replaces the empty state with the private note when the chat is private', () => {
    mocks.threads = [{ agent_id: 'a1', private: true }];
    const out = text(render());
    expect(out).toContain(MEDIA_PRIVATE_COPY);
    expect(out).not.toContain(MEDIA_EMPTY_COPY);
  });

  it('ignores a private chat with another agent', () => {
    mocks.threads = [{ agent_id: 'other', private: true }];
    const out = text(render());
    expect(out).toContain(MEDIA_EMPTY_COPY);
    expect(out).not.toContain(MEDIA_PRIVATE_COPY);
  });

  it('shows the private note above plain files', () => {
    mocks.threads = [{ agent_id: 'a1', private: true }];
    mocks.media = {
      ...base,
      items: [
        {
          id: 'd1',
          name: 'notes.pdf',
          mime_type: 'application/pdf',
          size_bytes: 42,
          direction: 'sent',
          created_at: '2026-11-20T10:00:00.000Z',
        },
      ],
    };
    const tree = render();
    const out = text(tree);
    expect(out.indexOf(MEDIA_PRIVATE_COPY)).toBeGreaterThan(-1);
    expect(out.indexOf(MEDIA_PRIVATE_COPY)).toBeLessThan(out.indexOf('notes.pdf'));
    expect(out).not.toContain(MEDIA_EMPTY_COPY);
  });
  it('a failed photo says so, and a tap retries it instead of opening the viewer', () => {
    mocks.media = {
      ...base,
      items: [
        {
          id: 'p1',
          name: 'a.jpg',
          mime_type: 'image/jpeg',
          size_bytes: 5,
          direction: 'received',
          created_at: '2026-11-20T10:00:00.000Z',
        },
      ],
    };
    // useState slots: sources, failed, viewer, note.
    mocks.state = [{}, { p1: true }];
    const tree = render();
    expect(text(tree)).toContain(PHOTO_FAILED_COPY);
    expect(PHOTO_FAILED_COPY).toBe("Couldn't load. Tap to try again.");
    const tile = elements(tree).find((e) => e.props.accessibilityLabel?.startsWith('Photo from'));
    (tile?.props as { onPress?: () => void }).onPress?.();
    expect(mocks.state[1]).toEqual({});
    expect(mocks.state[2]).toBeUndefined();
  });

  it('retrying forgets the request so the source is asked for again', () => {
    const requested = new Set(['p1', 'p2']);
    retryPhoto(requested, 'p1');
    expect([...requested]).toEqual(['p2']);
  });
  const photo: MediaItem = {
    id: 'p1',
    message_id: 'm1',
    name: 'a.jpg',
    mime_type: 'image/jpeg',
    size_bytes: 5,
    direction: 'received',
    created_at: '2026-11-20T10:00:00.000Z',
  };

  it('says in the label when a photo is loading or could not load', () => {
    expect(tileLabel(photo, 'Home agent', undefined, true)).toMatch(/, couldn't load$/);
    expect(tileLabel(photo, 'Home agent', undefined, false)).toMatch(/, loading$/);
    expect(tileLabel(photo, 'Home agent', { uri: 'u' }, false)).not.toMatch(/loading|load$/);
  });

  it('a loading tile ignores taps, a failed one hints to try again', () => {
    mocks.media = { ...base, items: [photo] };
    mocks.state = [{}, {}];
    let tile = elements(render()).find((e) => e.props.accessibilityLabel?.startsWith('Photo from'));
    (tile?.props as { onPress?: () => void }).onPress?.();
    expect(mocks.state[2]).toBeUndefined();
    expect(tile?.props).toMatchObject({ accessibilityState: { busy: true } });
    mocks.state = [{}, { p1: true }];
    tile = elements(render()).find((e) => e.props.accessibilityLabel?.startsWith('Photo from'));
    expect(tile?.props).toMatchObject({ accessibilityHint: 'Double tap to try again' });
  });

  it('words the file-open note', () => {
    expect(FILE_OPEN_FAILED_COPY).toBe("Couldn't open that file. Tap the file to try again.");
  });

  it('a failed source is asked for once more after a tap, and nothing lands after unmount', async () => {
    const requested = new Set<string>();
    const alive = { current: true };
    const fileSource = vi
      .fn<(id: string) => Promise<{ uri: string }>>()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValue({ uri: 'ok' });
    const onSource = vi.fn();
    const onFail = vi.fn();
    const run = () =>
      requestSources({ ids: ['p1'], requested, alive, fileSource, onSource, onFail });
    run();
    await Promise.resolve();
    await Promise.resolve();
    expect(onFail).toHaveBeenCalledWith('p1');
    run();
    expect(fileSource).toHaveBeenCalledTimes(1);
    retryPhoto(requested, 'p1');
    run();
    expect(fileSource).toHaveBeenCalledTimes(2);
    alive.current = false;
    await Promise.resolve();
    await Promise.resolve();
    expect(onSource).not.toHaveBeenCalled();
  });
});

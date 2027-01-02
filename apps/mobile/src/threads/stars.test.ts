import type { StarredPageResponse, ThreadMessage } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import { ApiError, type TwringApi } from '../api/client';

const sockets: { onState: (state: string) => void; onFrame: (frame: unknown) => void }[] = [];
vi.mock('./search-store', () => ({
  sqliteSearchStore: () => undefined,
  deleteSearchDatabase: () => Promise.resolve(),
}));
vi.mock('./socket', () => ({
  connectThreadSocket: (options: (typeof sockets)[number]) => {
    sockets.push(options);
    return {
      setFocus: () => undefined,
      close: () => undefined,
      stopped: () => false,
      reconnect: () => undefined,
    };
  },
}));
vi.mock('expo-router', () => ({ useFocusEffect: () => undefined }));
vi.mock('@react-native-community/netinfo', () => ({
  default: { addEventListener: () => () => undefined },
}));
vi.mock('react-native', () => ({
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('@/api', () => ({
  ApiError,
  twringApi: () => undefined,
  apiErrorCopy: () => ({ message: 'No network.', retryable: true }),
}));
vi.mock('@/auth', () => ({ addBeforeSignOut: () => undefined, authHeaders: () => ({}) }));
vi.mock('@/config/env', () => ({ mobileEnv: { ok: false } }));
vi.mock('@/hooks/useResource', () => ({ STATUS_POLL_MS: 20_000 }));
vi.mock('@/servers/profiles', () => ({ profileStore: {} }));

import { autoListenTarget } from './auto-listen';
import { applyFrame, emptyChat, upsert, upsertLive, type ChatState } from './chat-store';
import { ChatController } from './chats';
import { initialPill, nextPill, replyIds } from './scroll-state';
import { StarredPager, starredText } from './starred';

const agent = 'agt_abcdefghij0123456789';
const reply = (seq: number, extra: object = {}): ThreadMessage =>
  ({
    id: `msg_${String(seq).padStart(20, 'a')}`,
    agent_id: agent,
    seq,
    rev: seq,
    kind: 'agent_text',
    text: `reply ${seq}`,
    created_at: '2026-12-30T00:00:00.000Z',
    updated_at: '2026-12-30T00:00:00.000Z',
    ...extra,
  }) as ThreadMessage;
const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const seqs = (state: ChatState) => state.messages.map((message) => message.seq);
const starOf = (state: ChatState, seq: number) => {
  const message = state.messages.find((m) => m.seq === seq);
  return message?.kind === 'agent_text' ? message.starred === true : undefined;
};
const frameOf = (message: ThreadMessage) => ({ type: 'message.upserted' as const, message });

describe('a star from another phone', () => {
  const loaded = (): ChatState => ({
    ...upsert(emptyChat(), [reply(50), reply(51), reply(52)]),
    hasOlder: true,
  });
  it('on a message older than what is loaded only moves the rev on', () => {
    const next = applyFrame(loaded(), agent, frameOf(reply(3, { rev: 80, starred: true })));
    expect(seqs(next)).toEqual([50, 51, 52]);
    expect(next.maxRev).toBe(80);
  });
  it('still adds one when nothing older is left, and changes one that is loaded', () => {
    const whole = { ...loaded(), hasOlder: false };
    expect(seqs(upsertLive(whole, [reply(3, { rev: 80 })]))).toEqual([3, 50, 51, 52]);
    const next = upsertLive(loaded(), [reply(50, { rev: 81, starred: true })]);
    expect(starOf(next, 50)).toBe(true);
  });
  it('changes nothing about new replies, unread or what is read out', () => {
    const before = loaded();
    const after = upsertLive(before, [reply(51, { rev: 90, starred: true })]);
    expect(replyIds(after.messages)).toEqual(replyIds(before.messages));
    const at = { distanceFromBottom: 2000, viewportHeight: 800 };
    const pill = nextPill(initialPill, { ids: replyIds(before.messages), ...at });
    expect(nextPill(pill, { ids: replyIds(after.messages), ...at })).toBe(pill);
    expect(autoListenTarget(after.messages, true)).toBe(autoListenTarget(before.messages, true));
    expect(after.messages.at(-1)).toBe(before.messages.at(-1));
  });
});

function setup(over: Partial<Record<keyof TwringApi, unknown>> = {}, lastSeq = 52) {
  const api = {
    listMessages: vi.fn((_agent: string, options?: { afterRev?: number }) =>
      Promise.resolve(
        options?.afterRev === undefined
          ? { messages: [reply(50), reply(51), reply(52)], hasMore: true }
          : { messages: [], hasMore: false },
      ),
    ),
    listThreads: vi.fn().mockResolvedValue({
      threads: [{ agent_id: agent, unread_count: 0, last_message: { seq: lastSeq } }],
      files: false,
      stars: true,
    }),
    markRead: vi.fn().mockResolvedValue(undefined),
    ...over,
  } as unknown as TwringApi;
  sockets.length = 0;
  return new ChatController(api, { url: 'wss://x', requireSecureMedia: true });
}

describe('starring in the chat', () => {
  it('shows at once, then holds the copy of the server', async () => {
    let answer!: (message: ThreadMessage) => void;
    const starMessage = vi.fn(() => new Promise<ThreadMessage>((resolve) => (answer = resolve)));
    const controller = setup({ starMessage, unstarMessage: vi.fn() });
    await controller.open(agent);
    await settle();
    const done = controller.setStar(agent, reply(51).id, true);
    expect(starOf(controller.getChat(agent), 51)).toBe(true);
    await settle();
    answer(reply(51, { rev: 60, starred: true }));
    await done;
    expect(controller.getChat(agent).messages[1].rev).toBe(60);
    expect(starOf(controller.getChat(agent), 51)).toBe(true);
  });

  it('goes back when the server refuses', async () => {
    const controller = setup({
      starMessage: vi.fn().mockRejectedValue(new ApiError('network')),
      unstarMessage: vi.fn(),
    });
    await controller.open(agent);
    await settle();
    await expect(controller.setStar(agent, reply(51).id, true)).rejects.toBeInstanceOf(ApiError);
    expect(starOf(controller.getChat(agent), 51)).toBe(false);
  });

  it('sends quick taps in order and ends on the last one', async () => {
    const calls: string[] = [];
    let release!: () => void;
    const controller = setup({
      starMessage: vi.fn(async () => {
        calls.push('star');
        await new Promise<void>((resolve) => (release = resolve));
        return reply(51, { rev: 60, starred: true });
      }),
      unstarMessage: vi.fn(() => {
        calls.push('unstar');
        return Promise.resolve(reply(51, { rev: 61 }));
      }),
    });
    await controller.open(agent);
    await settle();
    const first = controller.setStar(agent, reply(51).id, true);
    const second = controller.setStar(agent, reply(51).id, false);
    await settle();
    expect(calls).toEqual(['star']);
    release();
    await Promise.all([first, second]);
    expect(calls).toEqual(['star', 'unstar']);
    expect(starOf(controller.getChat(agent), 51)).toBe(false);
    expect(controller.getChat(agent).messages[1].rev).toBe(61);
  });

  it('is on offer only from a server that says so', async () => {
    const controller = setup();
    await controller.open(agent);
    await controller.refreshList();
    await settle();
    expect(controller.getStarsAvailable(agent)).toBe(true);
    const older = setup({ listThreads: vi.fn().mockResolvedValue({ threads: [], files: true }) });
    await older.refreshList();
    await settle();
    expect(older.getStarsAvailable(agent)).toBe(false);
  });

  it('leaves a chat not opened yet empty when an old message of it is starred', async () => {
    const controller = setup({
      listMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: false }),
    });
    await controller.open('agt_bbbbbbbbbb0123456789');
    await controller.refreshList();
    await settle();
    sockets[0].onFrame(frameOf(reply(3, { rev: 80, starred: true })));
    expect(seqs(controller.getChat(agent))).toEqual([]);
    sockets[0].onFrame(frameOf(reply(53)));
    expect(seqs(controller.getChat(agent))).toEqual([53]);
  });
});

describe('the Starred page', () => {
  const item = (seq: number) => ({
    message: reply(seq, { starred: true }),
    starred_at: '2026-12-30T00:00:00.000Z',
  });
  const page = (list: number[], next: string | null = null) => ({
    items: list.map(item),
    next_cursor: next,
  });
  const shown = (pager: StarredPager) => pager.current.items.map((i) => i.message.seq);

  it('pages, and reloads quietly', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce(page([3, 2], 'c1'))
      .mockResolvedValueOnce(page([2, 1]))
      .mockResolvedValueOnce(page([4, 3]));
    const pager = new StarredPager(agent, list, vi.fn(), () => undefined);
    pager.refresh();
    await settle();
    pager.loadMore();
    pager.loadMore();
    await settle();
    expect(shown(pager)).toEqual([3, 2, 1]);
    expect(list).toHaveBeenCalledTimes(2);
    pager.refresh(false);
    expect(pager.current.refreshing).toBe(false);
    await settle();
    expect(shown(pager)).toEqual([4, 3]);
  });

  it('keeps the older ones on screen when it reloads quietly, and starts over on a pull', async () => {
    const at = (seq: number) => ({ ...item(seq), starred_at: `2026-12-30T00:00:0${seq}.000Z` });
    const paged = (list: number[], next: string | null) => ({
      items: list.map(at),
      next_cursor: next,
    });
    const list = vi
      .fn()
      .mockResolvedValueOnce(paged([6, 5], 'c5'))
      .mockResolvedValueOnce(paged([4, 3], 'c3'))
      .mockResolvedValueOnce(paged([7, 6], 'c6'))
      .mockResolvedValueOnce(paged([2], null))
      .mockResolvedValueOnce(paged([7, 6], 'c6'));
    const pager = new StarredPager(agent, list, vi.fn(), () => undefined);
    pager.refresh();
    await settle();
    pager.loadMore();
    await settle();
    pager.refresh(false);
    await settle();
    expect(shown(pager)).toEqual([7, 6, 5, 4, 3]);
    pager.loadMore();
    await settle();
    expect(list.mock.calls[3]?.[1]).toMatchObject({ cursor: 'c3' });
    expect(shown(pager)).toEqual([7, 6, 5, 4, 3, 2]);
    pager.refresh();
    await settle();
    expect(shown(pager)).toEqual([7, 6]);
  });

  it('hides an unstarred message at once, even from an answer already on its way', async () => {
    let late!: (value: StarredPageResponse) => void;
    const list = vi
      .fn()
      .mockResolvedValueOnce(page([3, 2]))
      .mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
    const pager = new StarredPager(agent, list, () => Promise.resolve(), vi.fn());
    pager.refresh();
    await settle();
    pager.refresh(false);
    const done = pager.unstar(reply(3).id);
    expect(shown(pager)).toEqual([2]);
    await done;
    late(page([3, 2]));
    await settle();
    expect(shown(pager)).toEqual([2]);
  });

  it('puts it back when the server refuses', async () => {
    const pager = new StarredPager(
      agent,
      vi.fn().mockResolvedValue(page([3, 2])),
      () => Promise.reject(new Error('no')),
      vi.fn(),
    );
    pager.refresh();
    await settle();
    await expect(pager.unstar(reply(3).id)).rejects.toThrow('no');
    expect(shown(pager)).toEqual([3, 2]);
  });

  it('says why it could not load, keeps a list on screen, and knows a removed agent', async () => {
    const list = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('network'))
      .mockResolvedValueOnce(page([3]))
      .mockRejectedValueOnce(new ApiError('network'))
      .mockRejectedValueOnce(new ApiError('http', 'not_found', undefined, undefined, 404));
    const pager = new StarredPager(agent, list, vi.fn(), vi.fn());
    const states = [];
    for (let i = 0; i < 4; i++) {
      pager.refresh();
      await settle();
      states.push([pager.current.status, pager.current.items.length]);
    }
    expect(states).toEqual([
      ['error', 0],
      ['ready', 1],
      ['ready', 1],
      ['gone', 0],
    ]);
  });

  it('names what a message without words holds', () => {
    const files = (mime_type: string) => ({ text: '', attachments: [{ mime_type }] });
    expect(starredText(reply(1, files('image/png')))).toBe('Photo');
    expect(starredText(reply(1, files('application/pdf')))).toBe('File');
    expect(starredText(reply(1, { text: '**Hi**\n\nthere' }))).toBe('Hi\nthere');
  });
});

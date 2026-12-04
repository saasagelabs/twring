import type { ThreadMessage } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import { ApiError, type TwringApi } from '../api/client';

vi.mock('./search-store', () => ({
  sqliteSearchStore: () => undefined,
  deleteSearchDatabase: () => Promise.resolve(),
}));
vi.mock('./socket', () => ({
  connectThreadSocket: () => ({
    setFocus: () => undefined,
    close: () => undefined,
    stopped: () => false,
    reconnect: () => undefined,
  }),
}));
vi.mock('expo-router', () => ({ useFocusEffect: () => undefined }));
vi.mock('@react-native-community/netinfo', () => ({
  default: { addEventListener: () => () => undefined },
}));
vi.mock('react-native', () => ({
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('@/api', () => ({ ApiError }));
vi.mock('@/auth', () => ({ addBeforeSignOut: () => undefined, authHeaders: () => ({}) }));
vi.mock('@/config/env', () => ({ mobileEnv: { ok: false } }));
vi.mock('@/hooks/useResource', () => ({ STATUS_POLL_MS: 20_000 }));

import { ChatController } from './chats';

const agent = 'agt_abcdefghij0123456789';
const message = (seq: number): ThreadMessage => ({
  id: `msg_${String(seq).padStart(20, '0')}`,
  agent_id: agent,
  seq,
  rev: seq,
  kind: 'user_text',
  text: 'hello',
  status: 'answered',
  client_id: '123e4567-e89b-42d3-a456-426614174000',
  created_at: '2026-11-24T00:00:00.000Z',
  updated_at: '2026-11-24T00:00:00.000Z',
});
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** A chat of `total` messages: the latest 50 on open, older ones by `beforeSeq`. */
function history(total: number) {
  const listMessages = vi.fn<TwringApi['listMessages']>((_agent, options) => {
    if (options?.afterRev !== undefined) return Promise.resolve({ messages: [], hasMore: false });
    const before = options?.beforeSeq ?? total + 1;
    const limit = options?.limit ?? 50;
    const first = Math.max(1, before - limit);
    const messages = Array.from({ length: before - first }, (_, i) => message(first + i));
    return Promise.resolve({ messages, hasMore: first > 1 });
  });
  const api = {
    listMessages,
    listThreads: vi.fn().mockResolvedValue({ threads: [], files: false }),
    markRead: vi.fn().mockResolvedValue(undefined),
  } as unknown as TwringApi;
  return { api, listMessages };
}

async function opened(total: number) {
  const { api, listMessages } = history(total);
  const controller = new ChatController(api);
  await controller.open(agent);
  await settle();
  return { controller, listMessages };
}

describe('loadUntil (a search hit older than the loaded page)', () => {
  it('needs no request when the message is already loaded', async () => {
    const { controller, listMessages } = await opened(120);
    const calls = listMessages.mock.calls.length;
    expect(await controller.loadUntil(agent, { id: message(100).id, seq: 100 })).toBe('found');
    expect(listMessages.mock.calls.length).toBe(calls);
  });

  it('loads older pages of 100 until the message is in the chat', async () => {
    const { controller, listMessages } = await opened(300);
    expect(controller.getChat(agent).messages[0].seq).toBe(251);
    expect(await controller.loadUntil(agent, { id: message(120).id, seq: 120 })).toBe('found');
    const older = listMessages.mock.calls.filter(([, options]) => options?.beforeSeq !== undefined);
    expect(older.every(([, options]) => options?.limit === 100)).toBe(true);
    expect(controller.getChat(agent).messages.some((entry) => entry.seq === 120)).toBe(true);
  });

  it('stops at ten pages: a hit further back is not found', async () => {
    const { controller, listMessages } = await opened(2000);
    expect(await controller.loadUntil(agent, { id: message(5).id, seq: 5 })).toBe('too_far');
    const older = listMessages.mock.calls.filter(([, options]) => options?.beforeSeq !== undefined);
    expect(older).toHaveLength(10);
  });

  it('stops when the place of the message is passed without it (deleted)', async () => {
    const { controller } = await opened(300);
    expect(await controller.loadUntil(agent, { id: 'msg_gone', seq: 200 })).toBe('too_far');
    expect(controller.getChat(agent).messages[0].seq).toBeLessThanOrEqual(200);
  });

  it('is "error", not a throw, when a page fails to load', async () => {
    const { api } = history(300);
    const failing = {
      ...api,
      listMessages: vi.fn((_agent: string, options?: { beforeSeq?: number }) =>
        options?.beforeSeq === undefined
          ? api.listMessages(_agent, options)
          : Promise.reject(new Error('offline')),
      ),
    } as unknown as TwringApi;
    const controller = new ChatController(failing);
    await controller.open(agent);
    await settle();
    expect(await controller.loadUntil(agent, { id: message(10).id, seq: 10 })).toBe('error');
  });

  it('gives up with "error" when the caller aborts', async () => {
    const { controller } = await opened(300);
    const abort = new AbortController();
    abort.abort();
    expect(await controller.loadUntil(agent, { id: message(10).id, seq: 10 }, abort.signal)).toBe(
      'error',
    );
  });
});

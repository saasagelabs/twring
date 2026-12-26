import type { Task, ThreadSocketFrame } from '@twring/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type TwringApi } from '../api/client';

const sockets = vi.hoisted(
  () => [] as { onState: (state: string) => void; onFrame: (frame: unknown) => void }[],
);
vi.mock('./search-store', () => ({
  sqliteSearchStore: () => undefined,
  deleteSearchDatabase: () => Promise.resolve(),
}));
vi.mock('./socket', () => ({
  connectThreadSocket: (options: (typeof sockets)[number]) => {
    sockets.push(options);
    return { setFocus: () => undefined, close: () => undefined };
  },
}));
vi.mock('./sealed-file-cache', () => ({
  clearSealedFiles: () => Promise.resolve(),
  deviceSealedFiles: {},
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
import { CHANGED_WAIT_MS, RETRY_MS } from './task-store';

const agent = 'agt_abcdefghij0123456789';
const task = (id: string): Task => ({
  id: `tsk_${id.repeat(20)}`,
  agent_id: agent,
  title: `Task ${id}`,
  state: 'working',
  created_at: '2026-12-26T10:00:00.000Z',
  updated_at: '2026-12-26T10:00:00.000Z',
});
const changed: ThreadSocketFrame = { type: 'tasks.changed', agent_id: agent };
const cleared: ThreadSocketFrame = { type: 'thread.cleared', agent_id: agent };
const settle = () => vi.advanceTimersByTimeAsync(0);
const debounce = () => vi.advanceTimersByTimeAsync(CHANGED_WAIT_MS);

let server: Task[];
let listTasks: ReturnType<typeof vi.fn<NonNullable<TwringApi['listTasks']>>>;
let deleteTask: ReturnType<typeof vi.fn<NonNullable<TwringApi['deleteTask']>>>;
let listThreads: ReturnType<typeof vi.fn>;
function controller(threads: object[] = []) {
  listThreads = vi.fn().mockResolvedValue({ threads, files: false });
  return new ChatController(
    {
      listTasks,
      deleteTask,
      listThreads,
      listMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: false }),
      markRead: vi.fn().mockResolvedValue(undefined),
    } as unknown as TwringApi,
    { url: 'wss://x', requireSecureMedia: true },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  sockets.length = 0;
  server = [task('a')];
  listTasks = vi.fn(() => Promise.resolve(server));
  deleteTask = vi.fn(() => Promise.resolve());
});
afterEach(() => vi.useRealTimers());

describe('loading the work list', () => {
  it('loads when a screen starts watching, once the chat list said the chat is not private', async () => {
    const chats = controller();
    chats.watchTasks(agent);
    expect(listTasks).not.toHaveBeenCalled();
    await settle();
    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(chats.getTasks(agent)).toEqual(server);
  });

  it('never asks for a private chat, and shows nothing for one', async () => {
    const chats = controller([{ agent_id: agent, private: true }]);
    chats.watchTasks(agent);
    await settle();
    chats.frame(changed);
    await debounce();
    expect(listTasks).not.toHaveBeenCalled();
    expect(await chats.tasksForExport(agent)).toEqual([]);
    expect(listTasks).not.toHaveBeenCalled();
  });

  it('drops the list of a chat that became private', async () => {
    const chats = controller();
    chats.watchTasks(agent);
    await settle();
    listThreads.mockResolvedValue({
      threads: [{ agent_id: agent, private: true }],
      files: false,
    });
    await chats.refreshList();
    expect(chats.getTasks(agent)).toEqual([]);
  });

  it('loads a watched chat that is private no more', async () => {
    const chats = controller([{ agent_id: agent, private: true }]);
    chats.watchTasks(agent);
    await settle();
    listThreads.mockResolvedValue({ threads: [{ agent_id: agent }], files: false });
    await chats.refreshList();
    await settle();
    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(chats.getTasks(agent)).toEqual(server);
    await chats.refreshList();
    expect(listTasks).toHaveBeenCalledTimes(1);
  });

  it('a cleared list may try once more again', async () => {
    const chats = controller();
    chats.watchTasks(agent);
    await settle();
    listTasks.mockRejectedValue(new ApiError('network'));
    chats.frame(changed);
    await debounce();
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(listTasks).toHaveBeenCalledTimes(3);
    chats.frame(cleared);
    chats.frame(changed);
    await debounce();
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(listTasks).toHaveBeenCalledTimes(5);
  });

  it('an older server (404) means no tasks and no more requests', async () => {
    listTasks.mockRejectedValue(new ApiError('http', undefined, undefined, undefined, 404));
    const chats = controller();
    chats.watchTasks(agent);
    await settle();
    await chats.refreshList();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(chats.getTasks(agent)).toEqual([]);
  });

  it('a failed read is tried once more, not in a loop, and keeps what is shown', async () => {
    const chats = controller();
    chats.watchTasks(agent);
    await settle();
    listTasks.mockRejectedValue(new ApiError('http', 'rate_limited', undefined, undefined, 429));
    chats.frame(changed);
    await debounce();
    expect(listTasks).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(listTasks).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(listTasks).toHaveBeenCalledTimes(3);
    expect(chats.getTasks(agent)).toHaveLength(1);
  });

  it('reads the watched list again when the socket reconnects, not on the first connection', async () => {
    const chats = controller();
    chats.watchTasks(agent);
    await settle();
    sockets[0].onState('connected');
    await settle();
    expect(listTasks).toHaveBeenCalledTimes(1);
    sockets[0].onState('disconnected');
    sockets[0].onState('connected');
    await settle();
    expect(listTasks).toHaveBeenCalledTimes(2);
  });
});

describe('told of a change', () => {
  it('makes one request for two quick frames', async () => {
    const chats = controller();
    chats.watchTasks(agent);
    await settle();
    chats.frame(changed);
    chats.frame(changed);
    await debounce();
    expect(listTasks).toHaveBeenCalledTimes(2);
  });

  it('asks again when the change came while a request was running', async () => {
    const chats = controller();
    chats.watchTasks(agent);
    await settle();
    let answer: (tasks: Task[]) => void = () => undefined;
    listTasks.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    chats.frame(changed);
    await debounce();
    chats.frame(changed);
    await debounce();
    expect(listTasks).toHaveBeenCalledTimes(2);
    server = [task('b')];
    answer([task('a')]);
    await settle();
    expect(listTasks).toHaveBeenCalledTimes(3);
    expect(chats.getTasks(agent)).toEqual([task('b')]);
  });

  it('asks nothing for a list no screen shows', async () => {
    const chats = controller();
    const stop = chats.watchTasks(agent);
    await settle();
    chats.frame(changed);
    stop();
    chats.frame(changed);
    await debounce();
    expect(listTasks).toHaveBeenCalledTimes(1);
  });

  it("reads the list again when a call's card arrives", async () => {
    const chats = controller();
    chats.watchTasks(agent);
    await settle();
    chats.frame({
      type: 'message.upserted',
      message: {
        id: `msg_${'a'.repeat(20)}`,
        agent_id: agent,
        seq: 1,
        rev: 1,
        created_at: '2026-12-26T10:00:00.000Z',
        updated_at: '2026-12-26T10:00:00.000Z',
        kind: 'call',
        call_id: 'call_1',
        duration_s: 60,
        outcome: 'completed',
      },
    });
    await debounce();
    expect(listTasks).toHaveBeenCalledTimes(2);
  });
});

describe('emptying the list', () => {
  const loaded = async () => {
    const chats = controller();
    chats.watchTasks(agent);
    await settle();
    expect(chats.getTasks(agent)).toHaveLength(1);
    return chats;
  };

  it('thread.cleared empties it at once, and an answer asked for before cannot refill it', async () => {
    const chats = await loaded();
    let answer: (tasks: Task[]) => void = () => undefined;
    listTasks.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    chats.frame(changed);
    await debounce();
    chats.frame(cleared);
    expect(chats.getTasks(agent)).toEqual([]);
    answer([task('a')]);
    await settle();
    expect(chats.getTasks(agent)).toEqual([]);
    // The coalesced frame of the clear itself arrives late: the server's list is empty by then.
    server = [];
    chats.frame(changed);
    await debounce();
    expect(chats.getTasks(agent)).toEqual([]);
  });

  it('Clear chat here, a deleted agent and Delete my data empty it', async () => {
    const first = await loaded();
    first.forgetChat(agent);
    expect(first.getTasks(agent)).toEqual([]);
    const second = await loaded();
    void second.forgetAgent(agent);
    expect(second.getTasks(agent)).toEqual([]);
    const third = await loaded();
    void third.forgetSearch();
    expect(third.getTasks(agent)).toEqual([]);
  });

  it('signing out empties it, and nothing late brings it back', async () => {
    const chats = await loaded();
    chats.frame(changed);
    await chats.clear({ forget: true });
    expect(chats.getTasks(agent)).toEqual([]);
    chats.frame(changed);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(chats.getTasks(agent)).toEqual([]);
  });
});

describe('Remove', () => {
  it('takes the task off once the server agreed, and keeps it when it did not', async () => {
    const chats = controller();
    chats.watchTasks(agent);
    await settle();
    deleteTask.mockRejectedValueOnce(new ApiError('network'));
    await expect(chats.removeTask(agent, task('a').id)).rejects.toBeInstanceOf(ApiError);
    expect(chats.getTasks(agent)).toHaveLength(1);
    await chats.removeTask(agent, task('a').id);
    expect(chats.getTasks(agent)).toEqual([]);
  });

  it('is not undone by an answer already on its way', async () => {
    const chats = controller();
    chats.watchTasks(agent);
    await settle();
    let answer: (tasks: Task[]) => void = () => undefined;
    listTasks.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    chats.frame(changed);
    await debounce();
    server = [];
    await chats.removeTask(agent, task('a').id);
    answer([task('a')]);
    await settle();
    expect(chats.getTasks(agent)).toEqual([]);
  });
});

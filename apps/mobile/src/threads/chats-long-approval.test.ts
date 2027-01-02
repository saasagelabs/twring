import type { ThreadMessage } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import { ApiError, type TwringApi } from '../api/client';

const sockets = vi.hoisted(() => [] as { headers: () => Record<string, string> }[]);
vi.mock('./search-store', () => ({
  sqliteSearchStore: () => undefined,
  deleteSearchDatabase: () => Promise.resolve(),
}));
vi.mock('./socket', () => ({
  connectThreadSocket: (options: { headers: () => Record<string, string> }) => {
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
vi.mock('@/api', () => ({ ApiError }));
vi.mock('@/auth', () => ({
  addBeforeSignOut: () => undefined,
  authHeaders: () => ({ authorization: 'Bearer t' }),
}));
vi.mock('@/config/env', () => ({ mobileEnv: { ok: false } }));
vi.mock('@/hooks/useResource', () => ({ STATUS_POLL_MS: 20_000 }));

import { ChatController } from './chats';

const agent = 'agt_abcdefghij0123456789';
const card = (status: 'pending' | 'allowed' | 'denied' = 'pending', rev = 1) =>
  ({
    id: 'msg_aaaaaaaaaaaaaaaaaaaa',
    agent_id: agent,
    seq: 1,
    rev,
    kind: 'approval',
    approval_id: 'approval_1',
    title: 'Run a command',
    status,
    ...(status === 'pending' && { detail_chars: 4 }),
    expires_at: '2026-12-27T10:10:00.000Z',
    created_at: '2026-12-27T10:00:00.000Z',
    updated_at: '2026-12-27T10:00:00.000Z',
  }) as ThreadMessage;
const ID = card().id;
const conflict = (message: ThreadMessage) =>
  new ApiError('http', 'approval_already_decided', undefined, undefined, 409, message);

async function start(more: Partial<TwringApi> = {}) {
  const api = {
    listMessages: vi.fn().mockResolvedValue({ messages: [card()], hasMore: false }),
    listThreads: vi.fn().mockResolvedValue({ threads: [], files: false }),
    markRead: vi.fn().mockResolvedValue(undefined),
    decideChatApproval: vi.fn().mockResolvedValue(card('allowed', 2)),
    approvalDetail: vi.fn().mockResolvedValue('text'),
    ...more,
  } as unknown as TwringApi;
  const controller = new ChatController(api, { url: 'wss://x', requireSecureMedia: true });
  await controller.open(agent);
  return { controller };
}
const status = (controller: ChatController) =>
  (controller.getChat(agent).messages[0] as { status?: string } | undefined)?.status;
const signal = () => new AbortController().signal;

describe('long approvals', () => {
  it('the socket says what the app can show, beside the sign-in', async () => {
    await start();
    expect(sockets.at(-1)?.headers()).toEqual({
      authorization: 'Bearer t',
      'x-twring-features':
        'sealed_chat,approval_detail,office_files,choices,stars,voice_note_empty',
    });
  });

  it('hands the text over and keeps none of it', async () => {
    const { controller } = await start({
      approvalDetail: vi.fn().mockResolvedValue('secret command'),
    });
    await expect(controller.loadApprovalText(agent, ID, signal())).resolves.toBe('secret command');
    expect(JSON.stringify(controller.getChat(agent))).not.toContain('secret command');
  });

  it('a request already over updates its card instead', async () => {
    const { controller } = await start({
      approvalDetail: vi.fn().mockRejectedValue(conflict(card('denied', 2))),
    });
    await expect(controller.loadApprovalText(agent, ID, signal())).resolves.toBeUndefined();
    expect(status(controller)).toBe('denied');
  });

  it('a text that arrives after signing out is dropped, and the chat is empty', async () => {
    let arrive: (text: string) => void = () => undefined;
    const { controller } = await start({
      approvalDetail: () => new Promise((resolve) => (arrive = resolve)),
    });
    const loading = controller.loadApprovalText(agent, ID, signal());
    await controller.clear({ forget: true });
    arrive('text');
    await expect(loading).rejects.toMatchObject({ kind: 'cancelled' });
    expect(controller.getChat(agent).messages).toEqual([]);
  });

  it('sends one Allow while one is on its way, even from a sheet opened again', async () => {
    let answer: (message: ThreadMessage) => void = () => undefined;
    const decideChatApproval = vi.fn(
      () => new Promise<ThreadMessage>((resolve) => (answer = resolve)),
    );
    const { controller } = await start({ decideChatApproval });
    const first = controller.decideApproval(agent, ID, 'approve', true);
    const second = controller.decideApproval(agent, ID, 'approve', true);
    expect(decideChatApproval).toHaveBeenCalledExactlyOnceWith(
      agent,
      ID,
      'approve',
      undefined,
      true,
    );
    answer(card('allowed', 2));
    await expect(first).resolves.toMatchObject({ status: 'allowed' });
    await expect(second).resolves.toMatchObject({ status: 'allowed' });
    expect(status(controller)).toBe('allowed');
  });

  it('a short card is answered exactly as before', async () => {
    const decideChatApproval = vi.fn().mockResolvedValue(card('allowed', 2));
    const { controller } = await start({ decideChatApproval });
    await controller.decideApproval(agent, ID, 'approve');
    expect(decideChatApproval).toHaveBeenCalledExactlyOnceWith(agent, ID, 'approve');
  });

  it('already decided shows the settled card; unread stays an error', async () => {
    const decideChatApproval = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError('http', 'approval_unread', undefined, undefined, 409, undefined),
      )
      .mockRejectedValueOnce(conflict(card('denied', 2)));
    const { controller } = await start({ decideChatApproval });
    await expect(controller.decideApproval(agent, ID, 'approve', true)).rejects.toMatchObject({
      code: 'approval_unread',
    });
    expect(status(controller)).toBe('pending');
    await expect(controller.decideApproval(agent, ID, 'approve', true)).resolves.toMatchObject({
      status: 'denied',
    });
    expect(status(controller)).toBe('denied');
  });
});

describe('questions and commands (ADR-074)', () => {
  const question = (status: string, rev: number) =>
    ({
      ...card(),
      kind: 'choice',
      question: 'Which?',
      options: [],
      status,
      rev,
    }) as unknown as ThreadMessage;

  it('an answer that came too late shows how the question ended; a lost one is not kept', async () => {
    const answerChoice = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('network'))
      .mockRejectedValueOnce(conflict(question('expired', 3)));
    const { controller } = await start({ answerChoice });
    const answer = { option_ids: ['a'] };
    await expect(controller.answerChoice(agent, ID, answer)).rejects.toMatchObject({
      kind: 'network',
    });
    expect(controller.getPending(agent)).toEqual([]);
    expect(answerChoice).toHaveBeenCalledTimes(1);
    await expect(controller.answerChoice(agent, ID, answer)).resolves.toMatchObject({
      status: 'expired',
    });
    expect(status(controller)).toBe('expired');
  });

  it('keeps the last commands on an error, and none after signing out or from an old server', async () => {
    const help = [{ name: 'help', description: '' }];
    const listCommands = vi
      .fn()
      .mockResolvedValueOnce(help)
      .mockRejectedValueOnce(new ApiError('network'))
      .mockRejectedValueOnce(new ApiError('http', 'not_found', undefined, undefined, 404))
      .mockResolvedValueOnce(help);
    const { controller } = await start({ listCommands });
    await controller.loadCommands(agent);
    await controller.loadCommands(agent);
    expect(controller.getCommands(agent)).toEqual(help);
    await controller.loadCommands(agent);
    expect(controller.getCommands(agent)).toEqual([]);
    await controller.loadCommands(agent);
    await controller.clear({ forget: true });
    expect(controller.getCommands(agent)).toEqual([]);
    const old = await start();
    await old.controller.loadCommands(agent);
    expect(old.controller.getCommands(agent)).toEqual([]);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const router = vi.hoisted(() => ({
  canGoBack: vi.fn(),
  back: vi.fn(),
  replace: vi.fn(),
}));
vi.mock('expo-router', () => ({ router }));

import {
  agentOffline,
  hardwareBack,
  jumpOutcome,
  jumpRetry,
  jumpTarget,
  leaveChat,
} from './chat-nav';

beforeEach(() => vi.clearAllMocks());

describe('Back from a chat', () => {
  it('goes back one step when there is history', () => {
    router.canGoBack.mockReturnValue(true);
    leaveChat();
    expect(router.back).toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
    expect(hardwareBack()).toBe(false);
  });

  it('lands on Agents with no history, for the header and the hardware button', () => {
    router.canGoBack.mockReturnValue(false);
    leaveChat();
    expect(router.replace).toHaveBeenCalledWith('/');
    router.replace.mockClear();
    expect(hardwareBack()).toBe(true);
    expect(router.replace).toHaveBeenCalledWith('/');
    expect(router.back).not.toHaveBeenCalled();
  });
});

describe('jumpTarget', () => {
  it('reads a search hit from the route params', () => {
    expect(jumpTarget('msg_1', '42')).toEqual({ id: 'msg_1', seq: 42 });
  });

  it('is not a jump when a param is missing or malformed', () => {
    expect(jumpTarget(undefined, '4')).toBeUndefined();
    expect(jumpTarget('', '4')).toBeUndefined();
    expect(jumpTarget('msg_1', undefined)).toBeUndefined();
    expect(jumpTarget('msg_1', 'x')).toBeUndefined();
    expect(jumpTarget('msg_1', '-1')).toBeUndefined();
    expect(jumpTarget(['a'], '1')).toBeUndefined();
  });
});

describe('agentOffline', () => {
  it('matches the Agents row: computer offline or removed', () => {
    expect(agentOffline({ connector_online: false })).toBe(true);
    expect(agentOffline({ connector_removed: true })).toBe(true);
    expect(agentOffline({ connector_online: true })).toBe(false);
    expect(agentOffline({})).toBe(false);
  });
});

describe('jumpOutcome', () => {
  it('a failed first load is a load error, never too far back', () => {
    expect(jumpOutcome('too_far', { messages: 0, loadFailed: true })).toBe('failed');
  });
  it('too far stays too far when the chat loaded', () => {
    expect(jumpOutcome('too_far', { messages: 0, loadFailed: false })).toBe('too_far');
    expect(jumpOutcome('too_far', { messages: 20, loadFailed: true })).toBe('too_far');
  });
  it('found and error pass through', () => {
    expect(jumpOutcome('found', { messages: 1, loadFailed: false })).toBe('found');
    expect(jumpOutcome('error', { messages: 1, loadFailed: false })).toBe('failed');
  });
});

describe('jumpRetry', () => {
  it('loads the chat again when its first page never loaded', () => {
    expect(jumpRetry({ messages: 0, loadFailed: true })).toBe('reload');
  });
  it('reruns the jump when the chat is there', () => {
    expect(jumpRetry({ messages: 12, loadFailed: false })).toBe('jump');
    expect(jumpRetry({ messages: 12, loadFailed: true })).toBe('jump');
    expect(jumpRetry({ messages: 0, loadFailed: false })).toBe('jump');
  });
});

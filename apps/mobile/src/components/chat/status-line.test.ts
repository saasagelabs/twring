import type { ThreadMessage } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { latestOwn, statusLineContent } from './status-line';

const base = { name: 'Hermes', aiApp: false, working: false };

it('working beats the latest status', () => {
  const content = statusLineContent({
    ...base,
    working: true,
    activity: 'Reading files',
    latest: { status: 'failed' },
  });
  expect(content).toEqual({
    kind: 'working',
    text: 'Working · Reading files',
    label: 'Reading files',
  });
});

it('shows a failed send in danger with a retry', () => {
  const content = statusLineContent({
    ...base,
    pending: { clientId: 'c1', state: 'failed' },
  });
  expect(content).toMatchObject({ kind: 'status', tone: 'danger', retryClientId: 'c1' });
});

it('shows a failed message in danger', () => {
  expect(statusLineContent({ ...base, latest: { status: 'failed' } })).toMatchObject({
    kind: 'status',
    tone: 'danger',
  });
});

it('is empty when there is nothing to say', () => {
  expect(statusLineContent(base)).toEqual({ kind: 'empty' });
});

it('uses the AI app reply copy', () => {
  expect(statusLineContent({ ...base, aiApp: true, latest: { status: 'queued' } })).toMatchObject({
    kind: 'status',
    text: 'Hermes reads this when it checks',
    tone: 'tertiary',
  });
});

it('shows an AI app send that failed in danger with a retry', () => {
  const content = statusLineContent({
    ...base,
    aiApp: true,
    pending: { clientId: 'c2', state: 'failed' },
  });
  expect(content).toMatchObject({
    kind: 'status',
    tone: 'danger',
    retryClientId: 'c2',
    text: "Didn't go through",
  });
});

it('never hides a failed AI app message behind the calm reply copy', () => {
  const content = statusLineContent({
    ...base,
    aiApp: true,
    latest: { status: 'failed', errorCode: 'rate_limited' },
  });
  expect(content).toMatchObject({
    kind: 'status',
    tone: 'danger',
    text: "Didn't go through: too many messages",
  });
});

const sealedMine = (status: string) =>
  ({ id: 'msg_s', kind: 'sealed', author: 'user', status, sealed: [] }) as unknown as ThreadMessage;
const sealedReply = {
  id: 'msg_r',
  kind: 'sealed',
  author: 'agent',
  sealed: [],
} as unknown as ThreadMessage;

it('a private message sent or working shows Working and Stop', () => {
  for (const status of ['sent', 'working']) {
    const latest = latestOwn([sealedMine(status), sealedReply]);
    expect(latest).toMatchObject({ id: 'msg_s', working: true });
    expect(statusLineContent({ ...base, working: latest!.working, latest })).toMatchObject({
      kind: 'working',
    });
  }
});

it('a stopped private message clears the line, and queued is not working', () => {
  const stopped = latestOwn([sealedMine('stopped')]);
  expect(statusLineContent({ ...base, working: stopped!.working, latest: stopped })).toEqual({
    kind: 'empty',
  });
  expect(latestOwn([sealedMine('queued')])).toMatchObject({ working: false });
});

it('a sent plain message is working before its agent shows any sign of it', () => {
  const plain = {
    id: 'msg_p',
    kind: 'user_text',
    status: 'sent',
    text: 'hi',
  } as unknown as ThreadMessage;
  expect(latestOwn([plain])).toEqual({
    id: 'msg_p',
    status: 'sent',
    working: true,
    awaitingReply: true,
  });
  for (const status of ['queued', 'answered', 'stopped', 'interrupted', 'failed'] as const)
    expect(latestOwn([{ ...plain, status } as ThreadMessage])).toMatchObject({ working: false });
});

it('a failure code with its own copy wins over the server text', () => {
  expect(
    statusLineContent({
      ...base,
      pending: {
        clientId: 'c1',
        state: 'failed',
        error: new Error('server text'),
        errorCode: 'private_thread',
      },
    }),
  ).toMatchObject({
    text: "Didn't go through: this chat is private. Record the voice note again.",
  });
});

it('a sealed message failed with computer_update shows the update copy', () => {
  const failed = {
    id: 'msg_s',
    kind: 'sealed',
    author: 'user',
    status: 'failed',
    error_code: 'computer_update',
    sealed: [],
  } as unknown as ThreadMessage;
  const latest = latestOwn([failed]);
  expect(latest).toMatchObject({ errorCode: 'computer_update' });
  expect(statusLineContent({ ...base, latest })).toMatchObject({
    kind: 'status',
    tone: 'danger',
    text: "Didn't go through: update Twring on your computer to send photos and files in a private chat.",
  });
});

it('a failure retrying cannot fix offers Delete; a temporary one offers Retry', () => {
  const line = (pending: Parameters<typeof statusLineContent>[0]['pending']) =>
    statusLineContent({ ...base, pending });
  expect(line({ clientId: 'c1', state: 'failed', errorCode: 'voice_missing' })).toMatchObject({
    deleteClientId: 'c1',
    text: "Didn't go through: this recording is no longer on your phone. Record it again.",
  });
  expect(line({ clientId: 'c1', state: 'failed', errorCode: 'file_missing' })).toMatchObject({
    deleteClientId: 'c1',
  });
  expect(
    line({ clientId: 'c1', state: 'failed', errorCode: 'private_thread', voice: {} }),
  ).toMatchObject({ deleteClientId: 'c1' });
  expect(
    line({
      clientId: 'c1',
      state: 'failed',
      errorCode: 'private_thread',
      voice: { serverReadable: true },
    }),
  ).toMatchObject({ retryClientId: 'c1' });
  const offline = line({ clientId: 'c1', state: 'failed', errorCode: 'agent_offline' });
  expect(offline).toMatchObject({ retryClientId: 'c1' });
  expect(offline).not.toHaveProperty('deleteClientId');
});

it('a private_unsent failure offers Delete in the status line, not Retry', () => {
  const content = statusLineContent({
    ...base,
    pending: { clientId: 'c1', state: 'failed', errorCode: 'private_unsent' },
  });
  expect(content).toMatchObject({ kind: 'status', tone: 'danger', deleteClientId: 'c1' });
  expect(content).not.toHaveProperty('retryClientId');
});

it('a turn that has ended clears the line', () => {
  for (const status of ['sent', 'answered', 'stopped', 'interrupted'] as const) {
    expect(statusLineContent({ ...base, latest: { status } })).toEqual({ kind: 'empty' });
    expect(statusLineContent({ ...base, aiApp: true, latest: { status } })).toEqual({
      kind: 'empty',
    });
  }
});

it('an AI app keeps "reads this when it checks" until its reply arrives', () => {
  for (const status of ['sent', 'answered'] as const) {
    expect(
      statusLineContent({ ...base, aiApp: true, latest: { status, awaitingReply: true } }),
    ).toEqual({ kind: 'status', tone: 'tertiary', text: 'Hermes reads this when it checks' });
    expect(
      statusLineContent({ ...base, aiApp: true, latest: { status, awaitingReply: false } }),
    ).toEqual({ kind: 'empty' });
    expect(statusLineContent({ ...base, latest: { status, awaitingReply: true } })).toEqual({
      kind: 'empty',
    });
  }
});

it('latestOwn says whether a reply has arrived after the newest own message', () => {
  const mine = { kind: 'user_text', id: 'm1', status: 'answered' } as unknown as ThreadMessage;
  const reply = { kind: 'agent_text', id: 'm2' } as unknown as ThreadMessage;
  expect(latestOwn([mine])?.awaitingReply).toBe(true);
  expect(latestOwn([mine, reply])?.awaitingReply).toBe(false);
});

it('queued, expired and failed still show', () => {
  for (const status of ['queued', 'expired'] as const) {
    expect(statusLineContent({ ...base, latest: { status } })).toMatchObject({
      kind: 'status',
      tone: 'tertiary',
    });
  }
  expect(statusLineContent({ ...base, latest: { status: 'failed' } })).toMatchObject({
    kind: 'status',
    tone: 'danger',
  });
});

// A message that failed or expired days ago stayed above the composer through every later call and
// reply (Twring Staging, Hermes chat, 2026-12-13: a 5 Dec agent_timeout under eight days of calls).
it('a failure or expiry clears once anything newer is in the chat', () => {
  for (const status of ['failed', 'expired'] as const) {
    expect(statusLineContent({ ...base, latest: { status, awaitingReply: false } })).toEqual({
      kind: 'empty',
    });
    expect(
      statusLineContent({ ...base, aiApp: true, latest: { status, awaitingReply: false } }),
    ).toEqual({ kind: 'empty' });
    expect(statusLineContent({ ...base, latest: { status, awaitingReply: true } })).toMatchObject({
      kind: 'status',
    });
  }
  // Queued is still on its way, so it shows whatever came after it.
  expect(
    statusLineContent({ ...base, latest: { status: 'queued', awaitingReply: false } }),
  ).toMatchObject({ kind: 'status', tone: 'tertiary' });
});

it('a call after a failed message clears the line', () => {
  const failed = {
    kind: 'user_text',
    id: 'm1',
    status: 'failed',
    error_code: 'agent_timeout',
  } as unknown as ThreadMessage;
  const call = { kind: 'call', id: 'm2' } as unknown as ThreadMessage;
  expect(statusLineContent({ ...base, latest: latestOwn([failed]) })).toMatchObject({
    tone: 'danger',
  });
  expect(statusLineContent({ ...base, latest: latestOwn([failed, call]) })).toEqual({
    kind: 'empty',
  });
});

it('an agent timeout says so', () => {
  expect(
    statusLineContent({ ...base, latest: { status: 'failed', errorCode: 'agent_timeout' } }),
  ).toMatchObject({ text: "Didn't go through: the agent took too long to reply" });
});

describe('while a request waits for Allow or Deny', () => {
  const asking = { ...base, working: true, asking: true, activity: 'terminal' };
  it('says so instead of Working, on its own', () => {
    expect(statusLineContent(asking)).toEqual({
      kind: 'working',
      text: 'Waiting for your OK',
      spoken: 'Hermes is waiting for your OK',
    });
  });
  it('says nothing when no answer runs, as before', () => {
    expect(statusLineContent({ ...asking, working: false })).toEqual({ kind: 'empty' });
  });
});

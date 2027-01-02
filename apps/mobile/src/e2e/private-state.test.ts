import type { ThreadMessage } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import {
  COULDNT_OPEN,
  interruptedNotice,
  labelFor,
  PRIVATE_LABEL,
  PRIVATE_LABEL_EXCEPT,
  SERVER_READABLE_MARK,
  SPEECH_NOTE,
  VOICE_WARNING,
  sealedBubble,
  turnOnPrivate,
  undeliveredIds,
} from './private-state';
import type { TrustedDevice } from './pairing';
import type { OpenedMessage } from './sealed-thread';

const at = '2026-11-25T10:00:00.000Z';
let n = 0;
const base = () => ({
  id: `msg_${String.fromCharCode(97 + (n++ % 26)).repeat(20)}`,
  agent_id: 'agt_aaaaaaaaaaaaaaaaaaaa',
  seq: n,
  rev: n,
  created_at: at,
  updated_at: at,
});
const sealedOk = () =>
  ({ ...base(), kind: 'sealed', author: 'agent', sealed: [] }) as unknown as ThreadMessage;
const voiceNote = () =>
  ({
    ...base(),
    kind: 'user_text',
    text: 'hi',
    status: 'sent',
    voice: { duration_s: 3 },
  }) as unknown as ThreadMessage;
const call = () =>
  ({
    ...base(),
    kind: 'call',
    call_id: 'c',
    duration_s: 5,
    outcome: 'completed',
  }) as unknown as ThreadMessage;

describe('the Private label (Task 24)', () => {
  it('shows the label only when every message is sealed', () => {
    expect(labelFor({ private: true, messages: [sealedOk(), sealedOk()] })!.text).toBe(
      'Private: only your phone and your computer can read this',
    );
    expect(labelFor({ private: true, messages: [sealedOk(), voiceNote()] })!.text).toBe(
      'Private, except messages marked as sent through Twring',
    );
    expect(labelFor({ private: false, messages: [sealedOk()] })).toBeUndefined();
  });

  it('counts readable messages the server reports outside the loaded page', () => {
    const sealedPage = [sealedOk(), sealedOk()];
    expect(labelFor({ private: true, messages: sealedPage, readableMessages: true })!.text).toBe(
      'Private, except messages marked as sent through Twring',
    );
    // An older server leaves the flag out: the loaded page decides, as before.
    expect(labelFor({ private: true, messages: sealedPage })!.text).toBe(
      'Private: only your phone and your computer can read this',
    );
  });

  it('never shows the label for an AI app agent', () => {
    expect(labelFor({ private: false, messages: [] })).toBeUndefined();
  });

  it('a call card does not take the label away; a plain message that slipped in does', () => {
    expect(labelFor({ private: true, messages: [sealedOk(), call()] })!.text).toBe(PRIVATE_LABEL);
    const plain = { ...voiceNote(), voice: undefined } as unknown as ThreadMessage;
    expect(labelFor({ private: true, messages: [plain] })!.text).toBe(PRIVATE_LABEL_EXCEPT);
  });

  it('copy is word for word and has no em dash', () => {
    expect(VOICE_WARNING).toBe(
      "Voice notes are turned into text on Twring's server, so this one won't be private. Send it anyway?",
    );
    expect(SPEECH_NOTE).toBe("Speech goes through Twring's server.");
    expect(COULDNT_OPEN).toBe("Couldn't open this message");
    for (const copy of [PRIVATE_LABEL, PRIVATE_LABEL_EXCEPT, SERVER_READABLE_MARK, VOICE_WARNING])
      expect(copy).not.toContain(String.fromCharCode(0x2014));
  });
});

describe('sealed message bubbles', () => {
  const id = 'msg_' + 'q'.repeat(20);
  const message: ThreadMessage = { ...sealedOk(), id };
  const opened = (entry: OpenedMessage) => new Map([[id, entry]]);

  it('an opened message shows its text, quote and the reply, copy and share choices', () => {
    const bubble = sealedBubble(
      message,
      opened({
        id,
        author: 'agent',
        state: 'ok',
        text: 'hello',
        quote: { message_id: id, text: 'earlier', from: 'owner' },
      }),
      'Claude',
    );
    expect(bubble).toEqual({
      text: 'hello',
      own: false,
      opened: true,
      quote: { from: 'You', text: 'earlier' },
      actions: ['reply', 'copy', 'select', 'share', 'report'],
    });
  });

  it('a message that could not be opened says so and offers nothing to quote', () => {
    const bubble = sealedBubble(
      message,
      opened({ id, author: 'user', state: 'couldnt_open' }),
      'Claude',
    );
    expect(bubble).toEqual({ text: COULDNT_OPEN, own: false, opened: false, actions: [] });
  });

  it('shows the interrupted notice under an own private message', () => {
    const own = { ...message, author: 'user', status: 'interrupted' } as unknown as ThreadMessage;
    const entry = opened({ id, author: 'user', state: 'ok', text: 'do it' });
    const bubble = sealedBubble(own, entry, 'Claude Code')!;
    expect(interruptedNotice(own, bubble, 'Claude Code')).toEqual({
      text: 'Interrupted: Claude Code may have started this. Its answer will appear here if it finishes.',
      draft: 'do it',
    });
    // Not for a sent message, nor for the agent's own message.
    const sent = { ...own, status: 'sent' } as unknown as ThreadMessage;
    expect(interruptedNotice(sent, bubble, 'Claude Code')).toBeUndefined();
    const agent = sealedBubble(
      message,
      opened({ id, author: 'agent', state: 'ok', text: 'x' }),
      'C',
    )!;
    expect(interruptedNotice(own, agent, 'Claude Code')).toBeUndefined();
  });

  it('draws nothing while the keys are still loading', () => {
    expect(sealedBubble(message, undefined, 'Claude')).toBeUndefined();
  });

  it('draws no empty bubble for a reply stopped before the agent said anything', () => {
    for (const text of ['', ' \n '])
      expect(
        sealedBubble(message, opened({ id, author: 'agent', state: 'ok', text }), 'Claude'),
      ).toBeUndefined();
  });
});

describe('turning private on pairs the computer this agent runs on', () => {
  const MINE = 'con_' + 'm'.repeat(20);
  const OTHER = 'con_' + 'o'.repeat(20);
  const endpointUrl = `cord-connector://${MINE}/claude`;
  const computer = (id: string, connector_id?: string): TrustedDevice => ({
    id: 'dev_' + id.repeat(20),
    kind: 'computer',
    name: 'Computer',
    public_key: 'A'.repeat(43),
    verified_at: at,
    ...(connector_id !== undefined && { connector_id }),
  });
  const run = (trusted: TrustedDevice[], url = endpointUrl) => {
    const push = vi.fn();
    const setPrivate = vi.fn().mockResolvedValue(undefined);
    const result = turnOnPrivate({
      agentId: 'a1',
      endpointUrl: url,
      trusted,
      nav: { push },
      api: { setPrivate },
    });
    return { push, setPrivate, result };
  };

  it('pairs when the only trusted computer belongs to another connector', async () => {
    const { push, setPrivate, result } = run([computer('o', OTHER)]);
    expect(await result).toEqual({ status: 'pair' });
    expect(push).toHaveBeenCalledWith('/private/pair?agentId=a1');
    expect(setPrivate).not.toHaveBeenCalled();
  });

  it("turns on when this agent's computer is trusted", async () => {
    const { push, setPrivate, result } = run([computer('o', OTHER), computer('m', MINE)]);
    expect(await result).toEqual({ status: 'on' });
    expect(setPrivate).toHaveBeenCalledWith('a1');
    expect(push).not.toHaveBeenCalled();
  });

  it('treats a legacy computer with no connector as paired while none is bound here', async () => {
    const { setPrivate, result } = run([computer('l')]);
    expect(await result).toEqual({ status: 'on' });
    expect(setPrivate).toHaveBeenCalled();
  });

  it('fails plainly, without pairing, when the agent address is not a computer', async () => {
    const { push, setPrivate, result } = run([computer('m', MINE)], 'https://example.com');
    expect(await result).toEqual({
      status: 'failed',
      message: 'Twring could not find the computer this agent runs on. Try again later.',
    });
    expect(push).not.toHaveBeenCalled();
    expect(setPrivate).not.toHaveBeenCalled();
  });
});

describe('undeliveredIds (finding 14)', () => {
  const msg = (id: string, kind: string, author?: 'user' | 'agent', created_at = at) =>
    ({ ...base(), id, kind, author, sealed: [], text: '', created_at }) as unknown as ThreadMessage;
  const toMe = new Set(['a1']);
  const sealedToMe = (m: { id: string }) => toMe.has(m.id);

  it('marks own messages after the last reply this phone could read, skipping keyless ones', () => {
    const list = [
      msg('u1', 'sealed', 'user'),
      msg('a1', 'sealed', 'agent'),
      msg('u2', 'sealed', 'user'),
      msg('a2', 'sealed', 'agent'),
      msg('u3', 'sealed', 'user'),
    ];
    expect([...undeliveredIds(list, sealedToMe, at)]).toEqual(['u3', 'u2']);
  });

  it('a plain agent reply also counts as an answer', () => {
    const list = [msg('u1', 'sealed', 'user'), msg('t1', 'agent_text')];
    expect(undeliveredIds(list, sealedToMe, at).size).toBe(0);
  });

  it('only marks own messages sent at or after the removal', () => {
    const before = '2026-11-25T09:59:00.000Z';
    const after = '2026-11-25T10:01:00.000Z';
    const list = [msg('u1', 'sealed', 'user', before), msg('u2', 'sealed', 'user', after)];
    expect([...undeliveredIds(list, sealedToMe, at)]).toEqual(['u2']);
  });

  it('an unknown removal time marks nothing', () => {
    const list = [msg('u1', 'sealed', 'user')];
    expect(undeliveredIds(list, sealedToMe, undefined).size).toBe(0);
  });
});

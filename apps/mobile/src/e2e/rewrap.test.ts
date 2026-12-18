/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-member-access -- fake server answers in tests. */
import {
  base64urlEncode,
  deviceIdFor,
  generateSealKeyPair,
  messageAad,
  newMessageKey,
  REWRAP_PAGE_SIZE,
  sealBody,
  wrapKey,
  type SealedEnvelopeV1,
  type SealedKeysUpload,
  type ThreadMessage,
} from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import { DEVICE_KEY_NAME, loadOrCreateDeviceKey, type DeviceKey } from './device-key';
import { LOST_KEYS, NEW_PHONE } from './devices';
import { saveTrusted, type TrustedDevice } from './pairing';
import { PrivateChats } from './private-chats';
import {
  hasRewrapWork,
  MAX_REWRAPS_PER_CHAT,
  queueRewrap,
  queueRewrapCatchUp,
  REWRAP_CATCHUP_KEY,
  REWRAP_READ_GAP_MS,
  REWRAP_READ_PAGES,
  readRewraps,
  REWRAP_JOBS_KEY,
  runRewrapJobs,
  type RewrapDeps,
} from './rewrap';
import {
  createPhoneContext,
  openMessage,
  openMessages,
  type Rewrap,
  type SealedThreadMessage,
} from './sealed-thread';
import { memoryStore } from './test-fixtures';

const ACCOUNT = 'con_' + 'a'.repeat(20);
const AGENT = 'claude';
const ADDRESS = `cord-connector://${ACCOUNT}/${AGENT}`;
const AGENT_ID = 'agt_' + 'a'.repeat(20);
const computer = generateSealKeyPair();
const newPhone = generateSealKeyPair();
const stranger = generateSealKeyPair();
const COMPUTER_ID = deviceIdFor(computer.publicKey);
const NEW_ID = deviceIdFor(newPhone.publicKey);

const device = (
  kind: 'phone' | 'computer',
  publicKey: Uint8Array,
  extra: Partial<TrustedDevice> = {},
): TrustedDevice => ({
  id: deviceIdFor(publicKey),
  kind,
  name: kind === 'phone' ? 'Phone' : 'Computer',
  public_key: base64urlEncode(publicKey),
  verified_at: '2026-11-25T00:00:00.000Z',
  ...(kind === 'computer' && { connector_id: ACCOUNT }),
  ...extra,
});

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const msgId = (n: number) => {
  let out = '';
  for (let v = n, i = 0; i < 20; i++, v = Math.floor(v / 32)) out = B32[v % 32] + out;
  return 'msg_' + out;
};

/** A computer reply to `to` (and nobody else), optionally in chunks sharing one key. */
function reply(
  n: number,
  to: Uint8Array[],
  texts: string[] = [`reply ${n}`],
  chunked = texts.length > 1,
  v2 = false,
): SealedThreadMessage {
  const key = newMessageKey();
  const sealed: SealedEnvelopeV1[] = texts.map((text, index) => {
    const chunk = chunked ? { index, final: index === texts.length - 1 } : undefined;
    const aad = messageAad({
      accountId: ACCOUNT,
      agentId: AGENT,
      senderDevice: COMPUTER_ID,
      senderSeq: n,
      ...(chunk !== undefined && { chunk: chunk.index }),
      ...(chunk !== undefined && v2 && { final: chunk.final }),
    });
    const { nonce, body } = sealBody(key, { text }, aad);
    return {
      v: 1,
      sender_device: COMPUTER_ID,
      sender_seq: n,
      nonce,
      body,
      keys: to.map((pub) => ({
        device: deviceIdFor(pub),
        wrapped: wrapKey(key, computer.privateKey, pub, aad),
      })),
      ...(chunk !== undefined && { chunk }),
    };
  });
  return {
    id: msgId(n),
    kind: 'sealed',
    author: 'agent',
    seq: n,
    sealed,
  } as unknown as SealedThreadMessage;
}

async function approvingPhone() {
  const store = memoryStore();
  const me = await loadOrCreateDeviceKey(store);
  // The approve step trusts the new phone (`approveWaiting`).
  await saveTrusted(store, [
    device('computer', computer.publicKey),
    device('phone', newPhone.publicKey),
  ]);
  return { store, me };
}

function deps(
  store: ReturnType<typeof memoryStore>,
  history: ThreadMessage[],
  upload: RewrapDeps['api']['upload'],
): RewrapDeps {
  // Newest first below `beforeSeq`, two per page, like the server's `before_seq`.
  return {
    store,
    api: { upload },
    privateChats: () => Promise.resolve([{ agentId: AGENT_ID, address: ADDRESS }]),
    messages: (_agent, before) => {
      const below = history
        .filter((m) => before === undefined || m.seq < before)
        .sort((a, b) => b.seq - a.seq);
      return Promise.resolve({ messages: below.slice(0, 100), hasMore: below.length > 100 });
    },
    wait: () => Promise.resolve(),
  };
}

function newPhoneCtx(trusted: TrustedDevice[], rewraps: Map<string, Rewrap>) {
  return createPhoneContext({
    accountId: ACCOUNT,
    agentId: AGENT,
    me: { deviceId: NEW_ID, publicKey: newPhone.publicKey, privateKey: newPhone.privateKey },
    trusted,
    nextSeq: () => 1,
    rewraps,
  });
}

describe('sender and reader bounds agree (R3-7)', () => {
  it('the new phone reads every re-wrap the approving phone may send', () => {
    expect(MAX_REWRAPS_PER_CHAT).toBe(REWRAP_READ_PAGES * REWRAP_PAGE_SIZE);
  });

  it('shares at most the newest MAX_REWRAPS_PER_CHAT messages of a chat', async () => {
    const { store, me } = await approvingPhone();
    const total = MAX_REWRAPS_PER_CHAT + 150;
    const history = Array.from({ length: total }, (_, i) => reply(i + 1, [me.publicKey]));
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    const sent: string[] = [];
    await runRewrapJobs(
      deps(store, history, async (_agent, body) => {
        sent.push(...body.items.map((i) => i.message_id));
        return { status: 204, body: undefined };
      }),
    );
    expect(sent).toHaveLength(MAX_REWRAPS_PER_CHAT);
    expect(sent).toContain(msgId(total));
    expect(sent).not.toContain(msgId(1));
    expect(JSON.parse(store.m.get(REWRAP_JOBS_KEY)!)).toEqual([]);
  }, 60_000);
});

describe('re-wrapping older private messages for an approved phone (C3 #11, Task 28)', () => {
  it('resumes from the last done cursor after a restart, with no duplicates', async () => {
    const { store, me } = await approvingPhone();
    const history = Array.from({ length: 450 }, (_, i) => reply(i + 1, [me.publicKey]));
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    const sent: string[] = [];
    let calls = 0;
    // The first run dies after its first batch was stored (the app was closed).
    const crashing = vi.fn(async (_agent: string, body: SealedKeysUpload) => {
      calls++;
      if (calls === 2) throw new Error('app closed');
      sent.push(...body.items.map((i) => i.message_id));
      expect(body.items.length).toBeLessThanOrEqual(200);
      expect(body).toMatchObject({ device_id: me.deviceId, for: NEW_ID });
      return { status: 204, body: undefined };
    });
    await runRewrapJobs(deps(store, history, crashing));
    expect(sent).toHaveLength(200);
    const resumed = vi.fn(async (_agent: string, body: SealedKeysUpload) => {
      sent.push(...body.items.map((i) => i.message_id));
      return { status: 204, body: undefined };
    });
    await runRewrapJobs(deps(store, history, resumed));
    expect(sent).toHaveLength(450);
    expect(new Set(sent).size).toBe(450);
    // Finished: the job is gone, so the next open does nothing.
    expect(JSON.parse(store.m.get(REWRAP_JOBS_KEY)!)).toEqual([]);
    const again = vi.fn();
    await runRewrapJobs(deps(store, history, again));
    expect(again).not.toHaveBeenCalled();
  });

  it('stops for good on 409 unknown_device', async () => {
    const { store, me } = await approvingPhone();
    const history = Array.from({ length: 300 }, (_, i) => reply(i + 1, [me.publicKey]));
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    const gone = vi.fn(async () => ({
      status: 409,
      body: { error: { code: 'unknown_device' } },
    }));
    await runRewrapJobs(deps(store, history, gone));
    await runRewrapJobs(deps(store, history, gone));
    expect(gone).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.m.get(REWRAP_JOBS_KEY)!)[0]).toMatchObject({ stopped: true });
  });

  it('skips messages it cannot open and re-wraps chunked replies correctly', async () => {
    const { store, me } = await approvingPhone();
    const chunked = reply(1, [me.publicKey], ['Hello, ', 'world', '!']);
    const notMine = reply(2, [stranger.publicKey]);
    const plain = reply(3, [me.publicKey]);
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    let items: SealedKeysUpload['items'] = [];
    await runRewrapJobs(
      deps(store, [chunked, notMine, plain], async (_a, body) => {
        items = body.items;
        return { status: 204, body: undefined };
      }),
    );
    expect(items.map((i) => i.message_id).sort()).toEqual([chunked.id, plain.id].sort());
    const ctx = newPhoneCtx(
      [device('computer', computer.publicKey), device('phone', me.publicKey)],
      new Map(items.map((i) => [i.message_id, { by: me.deviceId, wrapped: i.wrapped }])),
    );
    expect(openMessage(ctx, chunked)).toMatchObject({ state: 'ok', text: 'Hello, world!' });
    expect(openMessage(ctx, plain)).toMatchObject({ state: 'ok', text: 'reply 3' });
  });

  it('re-wraps a reply sealed under the v2 AAD (final flag bound)', async () => {
    const { store, me } = await approvingPhone();
    const chunked = reply(1, [me.publicKey], ['Hello, ', 'world', '!'], true, true);
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    let items: SealedKeysUpload['items'] = [];
    await runRewrapJobs(
      deps(store, [chunked], async (_a, body) => {
        items = body.items;
        return { status: 204, body: undefined };
      }),
    );
    expect(items.map((i) => i.message_id)).toEqual([chunked.id]);
    const ctx = newPhoneCtx(
      [device('computer', computer.publicKey), device('phone', me.publicKey)],
      new Map(items.map((i) => [i.message_id, { by: me.deviceId, wrapped: i.wrapped }])),
    );
    expect(openMessage(ctx, chunked)).toMatchObject({ state: 'ok', text: 'Hello, world!' });
  });
});

describe('the new phone opening re-wraps', () => {
  async function setup() {
    const { store, me } = await approvingPhone();
    const old = reply(7, [me.publicKey]);
    const other = reply(8, [me.publicKey]);
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    const items = new Map<string, string>();
    await runRewrapJobs(
      deps(store, [old, other], async (_a, body) => {
        for (const i of body.items) items.set(i.message_id, i.wrapped);
        return { status: 204, body: undefined };
      }),
    );
    return { me, old, other, items };
  }
  const trustedPhone = (me: DeviceKey) => device('phone', me.publicKey);

  it('opens an old message through a re-wrap from a trusted phone', async () => {
    const { me, old, items } = await setup();
    const ctx = newPhoneCtx(
      [device('computer', computer.publicKey), trustedPhone(me)],
      new Map([[old.id, { by: me.deviceId, wrapped: items.get(old.id)! }]]),
    );
    expect(openMessage(ctx, old)).toMatchObject({ state: 'ok', text: 'reply 7' });
  });

  it('refuses a re-wrap whose by is a computer or an untrusted device', async () => {
    const { me, old, items } = await setup();
    const wrapped = items.get(old.id)!;
    // The same key, claimed by the computer (a phone the server lists as a computer).
    const asComputer = newPhoneCtx(
      [device('computer', computer.publicKey), device('computer', me.publicKey)],
      new Map([[old.id, { by: me.deviceId, wrapped }]]),
    );
    expect(openMessage(asComputer, old).state).toBe('couldnt_open');
    const untrusted = newPhoneCtx(
      [device('computer', computer.publicKey)],
      new Map([[old.id, { by: me.deviceId, wrapped }]]),
    );
    expect(openMessage(untrusted, old).state).toBe('couldnt_open');
    // A wrap the computer made itself is refused too.
    const byComputer = newPhoneCtx(
      [device('computer', computer.publicKey)],
      new Map([[old.id, { by: COMPUTER_ID, wrapped }]]),
    );
    expect(openMessage(byComputer, old).state).toBe('couldnt_open');
  });

  it('refuses a re-wrap moved to another message (AAD)', async () => {
    const { me, old, other, items } = await setup();
    const ctx = newPhoneCtx(
      [device('computer', computer.publicKey), trustedPhone(me)],
      new Map([[other.id, { by: me.deviceId, wrapped: items.get(old.id)! }]]),
    );
    expect(openMessage(ctx, other).state).toBe('couldnt_open');
  });

  it('stops opening a re-wrapped message once the approving phone is removed, after it opened', async () => {
    const { me, old, items } = await setup();
    const ctx = newPhoneCtx(
      [device('computer', computer.publicKey), trustedPhone(me)],
      new Map([[old.id, { by: me.deviceId, wrapped: items.get(old.id)! }]]),
    );
    expect(openMessages(ctx, [old])).toMatchObject([{ state: 'ok', text: 'reply 7' }]);
    // The same chat, opened again after `syncTrusted` dropped the approving phone.
    ctx.trusted = [device('computer', computer.publicKey)];
    expect(openMessages(ctx, [old])).toMatchObject([{ state: 'couldnt_open' }]);
  });

  it('refuses a re-wrap after the approving phone was removed', async () => {
    const { me, old, items } = await setup();
    // Removed: `syncTrusted` dropped it from this phone's list.
    const ctx = newPhoneCtx(
      [device('computer', computer.publicKey)],
      new Map([[old.id, { by: me.deviceId, wrapped: items.get(old.id)! }]]),
    );
    expect(openMessage(ctx, old).state).toBe('couldnt_open');
  });

  it('reads every page of a chat and refuses a bad answer', async () => {
    const id = msgId(1);
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        body: { items: [{ message_id: id, by: NEW_ID, wrapped: 'YQ' }], next: '4' },
      })
      .mockResolvedValueOnce({ status: 200, body: { items: [] } });
    const found = await readRewraps({ read }, AGENT_ID, NEW_ID);
    expect(found?.get(id)).toEqual({ by: NEW_ID, wrapped: 'YQ' });
    expect(read).toHaveBeenLastCalledWith(AGENT_ID, NEW_ID, '4');
    expect(
      await readRewraps(
        { read: async () => ({ status: 200, body: { items: 'x' } }) },
        AGENT_ID,
        NEW_ID,
      ),
    ).toBeUndefined();
  });
});

vi.mock('./pair-api', () => ({
  rewrapApi: () => ({ upload: async () => ({ status: 204, body: undefined }) }),
}));

describe('verification edges (PR #158)', () => {
  it('never wraps for a phone this phone no longer trusts', async () => {
    const { store, me } = await approvingPhone();
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    // The new phone was removed here since: no longer trusted.
    await saveTrusted(store, [device('computer', computer.publicKey)]);
    const upload = vi.fn(async () => ({ status: 204, body: undefined }));
    await runRewrapJobs(deps(store, [reply(1, [me.publicKey])], upload));
    expect(upload).not.toHaveBeenCalled();
    expect(await hasRewrapWork(store)).toBe(false);
  });

  it('never wraps for a trusted id under a key other than the approved one', async () => {
    const { store, me } = await approvingPhone();
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(stranger.publicKey) });
    const upload = vi.fn(async () => ({ status: 204, body: undefined }));
    await runRewrapJobs(deps(store, [reply(1, [me.publicKey])], upload));
    expect(upload).not.toHaveBeenCalled();
  });

  it('keeps the job when a chat address could not be read (offline)', async () => {
    const { store } = await approvingPhone();
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    const { shareHistory } = await import('./share-history');
    const api = {
      getAgent: vi.fn(async () => {
        throw new Error('offline');
      }),
      listMessages: vi.fn(async () => ({ messages: [], hasMore: false })),
    };
    await shareHistory(api, store, [AGENT_ID]);
    expect(await hasRewrapWork(store)).toBe(true);
  });

  it('keeps the share job when the chat list has not loaded', async () => {
    const { store } = await approvingPhone();
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    const { shareHistory } = await import('./share-history');
    const api = {
      getAgent: vi.fn(async () => {
        throw new Error('not reached');
      }),
      listMessages: vi.fn(async () => ({ messages: [], hasMore: false })),
    };
    await shareHistory(api, store, undefined);
    expect(api.getAgent).not.toHaveBeenCalled();
    expect(await hasRewrapWork(store)).toBe(true);
    expect(store.m.get(REWRAP_JOBS_KEY)).toBeDefined();
  });

  it('a re-approve during a run keeps its fresh start, not the old run cursor', async () => {
    const { store, me } = await approvingPhone();
    const history = Array.from({ length: 300 }, (_, i) => reply(i + 1, [me.publicKey]));
    const phone = { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) };
    await queueRewrap(store, phone);
    let again = false;
    const upload = vi.fn(async () => {
      // The same phone is approved again while the first batch goes up.
      if (!again) {
        again = true;
        await queueRewrap(store, phone);
      }
      return { status: 204, body: undefined };
    });
    await runRewrapJobs(deps(store, history, upload));
    // The new approve still has its work to do, from the start, on the next open.
    expect(await hasRewrapWork(store)).toBe(true);
    expect(JSON.parse(store.m.get(REWRAP_JOBS_KEY)!)).toMatchObject([{ for: NEW_ID, chats: {} }]);
  });

  it('a job saved by an older app (no approve mark) still runs to the end', async () => {
    const { store, me } = await approvingPhone();
    await store.setItemAsync(
      REWRAP_JOBS_KEY,
      JSON.stringify([{ for: NEW_ID, public_key: base64urlEncode(newPhone.publicKey), chats: {} }]),
    );
    const upload = vi.fn(async () => ({ status: 204, body: undefined }));
    await runRewrapJobs(deps(store, [reply(1, [me.publicKey])], upload));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(await hasRewrapWork(store)).toBe(false);
  });

  it('one chat that cannot be read does not stop sharing the other chats', async () => {
    const { store, me } = await approvingPhone();
    const BROKEN = 'agt_' + 'b'.repeat(20);
    const base = deps(store, [reply(1, [me.publicKey])], async () => ({
      status: 204,
      body: undefined,
    }));
    const upload = vi.fn(async () => ({ status: 204, body: undefined }));
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    await runRewrapJobs({
      ...base,
      api: { upload },
      privateChats: () =>
        Promise.resolve([
          { agentId: BROKEN, address: `cord-connector://${ACCOUNT}/other` },
          { agentId: AGENT_ID, address: ADDRESS },
        ]),
      messages: (agent, before) =>
        agent === BROKEN ? Promise.reject(new Error('offline')) : base.messages(agent, before),
    });
    expect(upload).toHaveBeenCalledWith(AGENT_ID, expect.objectContaining({ for: NEW_ID }));
    // The unread chat is tried again on the next open.
    expect(await hasRewrapWork(store)).toBe(true);
  });

  async function shared() {
    const { store, me } = await approvingPhone();
    const old = reply(7, [me.publicKey]);
    const chunked = reply(8, [me.publicKey], ['a', 'b']);
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    const items = new Map<string, string>();
    await runRewrapJobs(
      deps(store, [old, chunked], async (_a, body) => {
        for (const i of body.items) items.set(i.message_id, i.wrapped);
        return { status: 204, body: undefined };
      }),
    );
    return { me, old, chunked, items };
  }

  it('refuses a re-wrap whose by is this phone itself', async () => {
    const { old, items } = await shared();
    const ctx = newPhoneCtx(
      [device('computer', computer.publicKey), device('phone', newPhone.publicKey)],
      new Map([[old.id, { by: NEW_ID, wrapped: items.get(old.id)! }]]),
    );
    expect(openMessage(ctx, old).state).toBe('couldnt_open');
  });

  it('refuses a re-wrap moved to another chat, account or chunked message', async () => {
    const { me, old, chunked, items } = await shared();
    const trusted = [device('computer', computer.publicKey), device('phone', me.publicKey)];
    for (const ids of [
      { accountId: ACCOUNT, agentId: 'other-agent' },
      { accountId: 'con_' + 'b'.repeat(20), agentId: AGENT },
    ]) {
      const ctx = createPhoneContext({
        ...ids,
        me: { deviceId: NEW_ID, publicKey: newPhone.publicKey, privateKey: newPhone.privateKey },
        trusted,
        nextSeq: () => 1,
        rewraps: new Map([[old.id, { by: me.deviceId, wrapped: items.get(old.id)! }]]),
      });
      expect(openMessage(ctx, old).state).toBe('couldnt_open');
    }
    const moved = newPhoneCtx(
      trusted,
      new Map([[old.id, { by: me.deviceId, wrapped: items.get(chunked.id)! }]]),
    );
    expect(openMessage(moved, old).state).toBe('couldnt_open');
    const ok = newPhoneCtx(
      trusted,
      new Map([[chunked.id, { by: me.deviceId, wrapped: items.get(chunked.id)! }]]),
    );
    expect(openMessage(ok, chunked)).toMatchObject({ state: 'ok', text: 'ab' });
  });

  async function newPhoneChats(
    trusted: TrustedDevice[],
    read: () => Promise<{ status: number; body: unknown }>,
  ) {
    const store = memoryStore();
    await store.setItemAsync(
      DEVICE_KEY_NAME,
      JSON.stringify({
        v: 1,
        public_key: base64urlEncode(newPhone.publicKey),
        private_key: base64urlEncode(newPhone.privateKey),
      }),
    );
    await saveTrusted(store, trusted);
    return new PrivateChats({
      store,
      replay: {
        load: () => Promise.resolve({}),
        save: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      },
      addressOf: () => Promise.resolve(ADDRESS),
      rewraps: { read },
    });
  }

  it('lost keys notice: re-wrapped messages count as readable', async () => {
    const { me, old, items } = await shared();
    const read = vi.fn(async () => ({
      status: 200,
      body: { items: [{ message_id: old.id, by: me.deviceId, wrapped: items.get(old.id)! }] },
    }));
    const c = await newPhoneChats(
      [device('computer', computer.publicKey), device('phone', me.publicKey)],
      read,
    );
    await c.context(AGENT_ID);
    expect(c.open(AGENT_ID, [old])).toBeUndefined();
    await c.context(AGENT_ID);
    expect(c.open(AGENT_ID, [old])).toMatchObject([{ state: 'ok', text: 'reply 7' }]);
    // Without a computer: pair again, not "keys lost".
    const noComputer = await newPhoneChats([device('phone', me.publicKey)], read);
    await noComputer.context(AGENT_ID);
    noComputer.open(AGENT_ID, [old]);
    await noComputer.context(AGENT_ID);
    noComputer.open(AGENT_ID, [old]);
    expect(noComputer.notice(AGENT_ID)).toBe(NEW_PHONE);
  });

  it('lost keys notice still shows when no re-wrap can be had, and reads only once', async () => {
    const { me, old } = await shared();
    for (const answer of [
      { status: 200, body: { items: [] } },
      { status: 500, body: undefined },
    ]) {
      const read = vi.fn(async () => answer);
      const c = await newPhoneChats([device('phone', me.publicKey)], read);
      await c.context(AGENT_ID);
      c.open(AGENT_ID, [old]);
      await c.context(AGENT_ID);
      c.open(AGENT_ID, [old]);
      expect(c.notice(AGENT_ID)).toBe(LOST_KEYS);
      c.open(AGENT_ID, [old]);
      await c.context(AGENT_ID);
      expect(read).toHaveBeenCalledTimes(1);
    }
  });
});

describe('one-time catch-up for phones approved before the chat-page fix', () => {
  // Before the fix, phones dropped every chat-page query: each "older" page was the newest one,
  // so a job shared only the newest page of each chat, ran to MAX_REWRAPS_PER_CHAT on repeats
  // and was dropped as finished. The catch-up queues every still-trusted phone again, once.
  const job = () => ({ for: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
  const collect = (sent: string[]) =>
    vi.fn(async (_agent: string, body: SealedKeysUpload) => {
      sent.push(...body.items.map((i) => i.message_id));
      return { status: 204, body: undefined };
    });
  const jobs = (store: ReturnType<typeof memoryStore>) =>
    JSON.parse(store.m.get(REWRAP_JOBS_KEY) ?? '[]') as { for: string; stopped?: boolean }[];

  it('shares a whole chat again with a phone whose job finished under the bug', async () => {
    const { store, me } = await approvingPhone();
    const history = Array.from({ length: 450 }, (_, i) => reply(i + 1, [me.publicKey]));
    // The buggy run finished and was dropped: no job is left for the new phone.
    expect(await hasRewrapWork(store)).toBe(false);
    expect(await queueRewrapCatchUp(store)).toBe(true);
    const sent: string[] = [];
    await runRewrapJobs(deps(store, history, collect(sent)));
    expect(sent).toHaveLength(450);
    expect(new Set(sent).size).toBe(450);
    expect(await hasRewrapWork(store)).toBe(false);
  });

  it('runs once: a second call queues nothing and the flag stays', async () => {
    const { store, me } = await approvingPhone();
    expect(await queueRewrapCatchUp(store)).toBe(true);
    expect(store.m.get(REWRAP_CATCHUP_KEY)).toBeDefined();
    await runRewrapJobs(deps(store, [reply(1, [me.publicKey])], collect([])));
    expect(await queueRewrapCatchUp(store)).toBe(false);
    expect(await hasRewrapWork(store)).toBe(false);
  });

  it('starts an unfinished buggy job over, so an inflated count does not cut it short', async () => {
    const { store, me } = await approvingPhone();
    const history = Array.from({ length: 450 }, (_, i) => reply(i + 1, [me.publicKey]));
    await store.setItemAsync(
      REWRAP_JOBS_KEY,
      JSON.stringify([{ ...job(), chats: { [AGENT_ID]: { before: 351, sent: 4900 } } }]),
    );
    await queueRewrapCatchUp(store);
    const sent: string[] = [];
    await runRewrapJobs(deps(store, history, collect(sent)));
    expect(new Set(sent).size).toBe(450);
  });

  it('skips removed phones, computers, this phone itself and phones the server said are gone', async () => {
    const { store, me } = await approvingPhone();
    const other = generateSealKeyPair();
    const otherId = deviceIdFor(other.publicKey);
    await saveTrusted(store, [
      device('computer', computer.publicKey),
      device('phone', me.publicKey),
      device('phone', newPhone.publicKey),
    ]);
    // The new phone's job was stopped by the server (409 unknown_device): it stays stopped.
    await store.setItemAsync(
      REWRAP_JOBS_KEY,
      JSON.stringify([{ ...job(), stopped: true, chats: {} }]),
    );
    expect(await queueRewrapCatchUp(store)).toBe(false);
    expect(jobs(store)).toEqual([{ ...job(), stopped: true, chats: {} }]);
    expect(jobs(store).some((j) => j.for === otherId || j.for === me.deviceId)).toBe(false);
    expect(jobs(store).some((j) => j.for === COMPUTER_ID)).toBe(false);
    const upload = vi.fn(async () => ({ status: 204, body: undefined }));
    await runRewrapJobs(deps(store, [reply(1, [me.publicKey])], upload));
    expect(upload).not.toHaveBeenCalled();
  });

  it('a phone removed after the catch-up was queued is never shared with', async () => {
    const { store, me } = await approvingPhone();
    await queueRewrapCatchUp(store);
    await saveTrusted(store, [device('computer', computer.publicKey)]);
    const upload = vi.fn(async () => ({ status: 204, body: undefined }));
    await runRewrapJobs(deps(store, [reply(1, [me.publicKey])], upload));
    expect(upload).not.toHaveBeenCalled();
  });

  it('waits when this phone has no private-chat key yet, and asks again next time', async () => {
    const store = memoryStore();
    await saveTrusted(store, [device('phone', newPhone.publicKey)]);
    expect(await queueRewrapCatchUp(store)).toBe(false);
    expect(store.m.get(REWRAP_CATCHUP_KEY)).toBeUndefined();
    expect(store.m.get(REWRAP_JOBS_KEY)).toBeUndefined();
  });

  it('runs from shareHistory when the chat list has loaded', async () => {
    const { store } = await approvingPhone();
    const { shareHistory } = await import('./share-history');
    const api = {
      // Offline: the job is queued and waits for the next open.
      getAgent: vi.fn(async () => {
        throw new Error('offline');
      }),
      listMessages: vi.fn(async () => ({ messages: [], hasMore: false })),
    };
    await shareHistory(api, store, undefined);
    expect(store.m.get(REWRAP_CATCHUP_KEY)).toBeUndefined();
    await shareHistory(api, store, [AGENT_ID]);
    expect(store.m.get(REWRAP_CATCHUP_KEY)).toBeDefined();
    expect(jobs(store)).toMatchObject([{ for: NEW_ID }]);
  });
});

describe('re-wrap paging safety', () => {
  it('a page that ignores before_seq stops the chat after one page, not done, no repeats', async () => {
    const { store, me } = await approvingPhone();
    const history = Array.from({ length: 450 }, (_, i) => reply(i + 1, [me.publicKey]));
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    const base = deps(store, history, async () => ({ status: 204, body: undefined }));
    // The pre-fix phone: every page is the newest page.
    const messages = vi.fn((agentId: string) => base.messages(agentId));
    const sent: string[] = [];
    await runRewrapJobs({
      ...base,
      messages,
      api: {
        upload: async (_a, body) => {
          sent.push(...body.items.map((i) => i.message_id));
          return { status: 204, body: undefined };
        },
      },
    });
    expect(messages).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(100);
    expect(new Set(sent).size).toBe(100);
    // Not marked done: a fixed build picks it up from the cursor.
    expect(await hasRewrapWork(store)).toBe(true);
    const rest: string[] = [];
    await runRewrapJobs(
      deps(store, history, async (_a, body) => {
        rest.push(...body.items.map((i) => i.message_id));
        return { status: 204, body: undefined };
      }),
    );
    expect(new Set([...sent, ...rest]).size).toBe(450);
    expect(await hasRewrapWork(store)).toBe(false);
  });

  it('spaces page reads to stay well under the server read limit', async () => {
    // 120 reads a minute per user, shared with the chat screens: re-wraps take at most half.
    expect(60_000 / REWRAP_READ_GAP_MS).toBeLessThanOrEqual(60);
    const { store, me } = await approvingPhone();
    const history = Array.from({ length: 450 }, (_, i) => reply(i + 1, [me.publicKey]));
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    const base = deps(store, history, async () => ({ status: 204, body: undefined }));
    const order: string[] = [];
    await runRewrapJobs({
      ...base,
      messages: (agentId, before) => {
        order.push('read');
        return base.messages(agentId, before);
      },
      wait: async (ms) => {
        order.push(`wait ${ms}`);
      },
    });
    const gap = `wait ${REWRAP_READ_GAP_MS}`;
    expect(order).toEqual(['read', gap, 'read', gap, 'read', gap, 'read', gap, 'read']);
  });

  it('does not upload a key the other phone already holds', async () => {
    const { store, me } = await approvingPhone();
    const both = reply(1, [me.publicKey, newPhone.publicKey]);
    const mineOnly = reply(2, [me.publicKey]);
    await queueRewrap(store, { id: NEW_ID, public_key: base64urlEncode(newPhone.publicKey) });
    const sent: string[] = [];
    await runRewrapJobs(
      deps(store, [both, mineOnly], async (_a, body) => {
        sent.push(...body.items.map((i) => i.message_id));
        return { status: 204, body: undefined };
      }),
    );
    expect(sent).toEqual([mineOnly.id]);
  });
});

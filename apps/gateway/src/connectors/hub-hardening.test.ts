import { EventEmitter } from 'node:events';

import {
  NATIVE_PROTOCOL,
  RELAY_CLOSE,
  RELAY_PROTOCOL,
  SEALED_CHAT_FEATURE,
  type LocalAgent,
} from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import type WebSocket from 'ws';

import {
  ConnectorHub,
  MAX_HELLOS_PER_MINUTE,
  MAX_PENDING_FRAMES,
  type SealedReplyListener,
} from './hub';
import { FAKE_AGENTS } from './testing';

/** Hub hardening: frames during the hello, repeated hellos, stale sockets. */

const CONNECTOR = `con_${'b'.repeat(20)}`;
const IDENTITY = { connectorId: CONNECTOR, userId: 'alice', name: 'Laptop' };
const TURN = `msg_${'a'.repeat(20)}`;

class ScriptedSocket extends EventEmitter {
  readonly sent: Record<string, unknown>[] = [];
  closedWith: number | undefined;
  closeReason: string | undefined;
  terminated = false;
  /** When false, `close` never reaches the close event (a peer that never answers). */
  closes = true;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code: number, reason?: string): void {
    if (this.closedWith !== undefined || this.terminated) return;
    this.closedWith = code;
    this.closeReason = reason;
    if (this.closes) queueMicrotask(() => this.emit('close', code));
  }
  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    queueMicrotask(() => this.emit('close', 1006));
  }
  ping(): void {
    // Nothing.
  }
  frame(message: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(message)), false);
  }
  hello(agents: LocalAgent[] = FAKE_AGENTS, features: string[] = [SEALED_CHAT_FEATURE]): void {
    this.frame({
      type: 'connector.hello',
      protocol: RELAY_PROTOCOL,
      agent_protocol: NATIVE_PROTOCOL,
      agents,
      features,
    });
  }
  working(): void {
    this.frame({ type: 'sealed.working', agent: 'claude-code', turn_id: TURN });
  }
  types(): unknown[] {
    return this.sent.map((m) => m.type);
  }
}

const asWs = (socket: ScriptedSocket) => socket as unknown as WebSocket;
const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const hubs: ConnectorHub[] = [];
function hub(options: ConstructorParameters<typeof ConnectorHub>[0] = {}) {
  const h = new ConnectorHub(options);
  hubs.push(h);
  return h;
}
afterEach(() => {
  for (const h of hubs.splice(0)) h.closeAll();
});

function listen(h: ConnectorHub, order: string[]) {
  const listener: SealedReplyListener = (_from, frame) => order.push(frame.type);
  h.setSealedReplyListener(listener);
}

describe('connector hub: frames during the hello', () => {
  it('keeps frames sent before the hello finished and acts on them after connector.ready', async () => {
    const gate = deferred<boolean>();
    const order: string[] = [];
    const h = hub({ onHello: () => gate.promise });
    listen(h, order);
    const ws = new ScriptedSocket();
    h.accept(asWs(ws), IDENTITY);
    ws.hello();
    ws.working();
    ws.working();
    await tick();
    expect(ws.closedWith).toBeUndefined();
    expect(order).toEqual([]);
    gate.resolve(true);
    await tick();
    expect(ws.types()).toEqual(['connector.ready']);
    expect(order).toEqual(['sealed.working', 'sealed.working']);
    expect(h.isOnline('alice', CONNECTOR)).toBe(true);
  });

  it('still refuses a frame before any hello', async () => {
    const h = hub();
    const ws = new ScriptedSocket();
    h.accept(asWs(ws), IDENTITY);
    ws.working();
    await tick();
    expect(ws.closedWith).toBe(RELAY_CLOSE.protocolError);
  });

  it(`closes as a protocol error past ${MAX_PENDING_FRAMES} waiting frames`, async () => {
    const gate = deferred<boolean>();
    const h = hub({ onHello: () => gate.promise });
    const ws = new ScriptedSocket();
    h.accept(asWs(ws), IDENTITY);
    ws.hello();
    for (let i = 0; i < MAX_PENDING_FRAMES; i++) ws.working();
    expect(ws.closedWith).toBeUndefined();
    ws.working();
    expect(ws.closedWith).toBe(RELAY_CLOSE.protocolError);
    gate.resolve(true);
    await tick();
    expect(ws.types()).not.toContain('connector.ready');
  });

  it('drops the waiting frames when the hello is refused', async () => {
    const gate = deferred<boolean>();
    const order: string[] = [];
    const h = hub({ onHello: () => gate.promise });
    listen(h, order);
    const ws = new ScriptedSocket();
    h.accept(asWs(ws), IDENTITY);
    ws.hello();
    ws.working();
    gate.resolve(false);
    await tick();
    expect(ws.closedWith).toBe(RELAY_CLOSE.revoked);
    expect(order).toEqual([]);
  });

  it('a second hello while greeting wins: its agents and features apply once ready', async () => {
    const gate = deferred<boolean>();
    const h = hub({ onHello: () => gate.promise });
    const ws = new ScriptedSocket();
    h.accept(asWs(ws), IDENTITY);
    ws.hello(FAKE_AGENTS, []);
    ws.hello([FAKE_AGENTS[0]!], [SEALED_CHAT_FEATURE]);
    gate.resolve(true);
    await tick();
    expect(ws.closedWith).toBeUndefined();
    expect(h.supports(CONNECTOR, SEALED_CHAT_FEATURE)).toBe(true);
    expect(h.agentStatus('alice', CONNECTOR, FAKE_AGENTS[0]!.id)).toBe('online');
    if (FAKE_AGENTS[1] !== undefined) {
      expect(h.agentStatus('alice', CONNECTOR, FAKE_AGENTS[1].id)).toBe('agent_missing');
    }
  });
});

describe('connector hub: repeated hellos', () => {
  it('skips the store write when the agent list is unchanged, but applies features at once', async () => {
    let writes = 0;
    const h = hub({
      onHello: () => {
        writes += 1;
        return Promise.resolve(true);
      },
    });
    const ws = new ScriptedSocket();
    h.accept(asWs(ws), IDENTITY);
    ws.hello(FAKE_AGENTS, []);
    await tick();
    expect(writes).toBe(1);
    ws.hello(FAKE_AGENTS, [SEALED_CHAT_FEATURE]);
    await tick();
    expect(writes).toBe(1);
    expect(h.supports(CONNECTOR, SEALED_CHAT_FEATURE)).toBe(true);
  });

  it('writes at most once at a time, keeping only the latest waiting list', async () => {
    const gates: ReturnType<typeof deferred<boolean>>[] = [];
    const written: string[] = [];
    let first = true;
    const h = hub({
      onHello: (_id, agents) => {
        if (first) {
          first = false;
          return Promise.resolve(true);
        }
        written.push(agents.map((agent) => agent.id).join(','));
        const gate = deferred<boolean>();
        gates.push(gate);
        return gate.promise;
      },
    });
    const ws = new ScriptedSocket();
    h.accept(asWs(ws), IDENTITY);
    ws.hello(FAKE_AGENTS);
    await tick();
    const one = [FAKE_AGENTS[0]!];
    ws.hello(one);
    ws.hello(FAKE_AGENTS);
    ws.hello(one);
    ws.hello([FAKE_AGENTS[1]!]);
    await tick();
    expect(written).toEqual(['claude-code']);
    gates[0]!.resolve(true);
    await tick();
    expect(written).toEqual(['claude-code', 'gemini']);
    gates[1]!.resolve(true);
    await tick();
    expect(written).toEqual(['claude-code', 'gemini']);
    expect(ws.closedWith).toBeUndefined();
  });

  it('a revoked connector is still closed by a repeated hello with new agents', async () => {
    let calls = 0;
    const h = hub({ onHello: () => Promise.resolve(++calls === 1) });
    const ws = new ScriptedSocket();
    h.accept(asWs(ws), IDENTITY);
    ws.hello(FAKE_AGENTS);
    await tick();
    ws.hello([FAKE_AGENTS[0]!]);
    await tick();
    expect(ws.closedWith).toBe(RELAY_CLOSE.revoked);
  });

  it(`closes a socket that says hello more than ${MAX_HELLOS_PER_MINUTE} times a minute`, async () => {
    const h = hub();
    const ws = new ScriptedSocket();
    h.accept(asWs(ws), IDENTITY);
    for (let i = 0; i < MAX_HELLOS_PER_MINUTE; i++) {
      ws.hello();
      await tick();
    }
    expect(ws.closedWith).toBeUndefined();
    // Other frames are never rate limited.
    for (let i = 0; i < 500; i++) ws.working();
    expect(ws.closedWith).toBeUndefined();
    ws.hello();
    expect(ws.closedWith).toBe(RELAY_CLOSE.protocolError);
  });
});

describe('connector hub: stale sockets', () => {
  it('ignores frames from a replaced socket that has not closed yet', async () => {
    const order: string[] = [];
    const h = hub();
    listen(h, order);
    const a = new ScriptedSocket();
    a.closes = false;
    h.accept(asWs(a), IDENTITY);
    a.hello();
    await tick();
    const b = new ScriptedSocket();
    h.accept(asWs(b), IDENTITY);
    expect(a.closedWith).toBe(RELAY_CLOSE.replaced);
    a.working();
    a.hello();
    await tick();
    expect(order).toEqual([]);
    expect(b.closedWith).toBeUndefined();
  });

  it('terminates a socket that has not closed soon after the server closed it', async () => {
    const h = hub({ closeTimeoutMs: 20 });
    const ws = new ScriptedSocket();
    ws.closes = false;
    h.accept(asWs(ws), IDENTITY);
    ws.hello();
    await tick();
    h.disconnect(CONNECTOR);
    expect(ws.terminated).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(ws.terminated).toBe(true);
  });
});

describe('an agent list the store failed to write', () => {
  const settle = async () => {
    for (let i = 0; i < 5; i++) await tick();
  };

  it('is written by the next hello when the first one failed', async () => {
    let calls = 0;
    const h = hub({
      onHello: () => (++calls === 1 ? Promise.reject(new Error('disk')) : Promise.resolve(true)),
    });
    const socket = new ScriptedSocket();
    h.accept(asWs(socket), IDENTITY);
    socket.hello();
    await settle();
    socket.hello();
    await settle();
    expect(calls).toBe(2);
  });

  it('is written again when the same list was said during the failing write', async () => {
    const lists: number[] = [];
    let fail: (error: Error) => void = () => undefined;
    const h = hub({
      onHello: (_id, agents) => {
        lists.push(agents.length);
        if (lists.length === 2)
          return new Promise<boolean>((_, reject) => {
            fail = reject;
          });
        return Promise.resolve(true);
      },
    });
    const socket = new ScriptedSocket();
    h.accept(asWs(socket), IDENTITY);
    socket.hello();
    await settle();
    const one = FAKE_AGENTS.slice(0, 1);
    socket.hello(one);
    socket.hello(one);
    fail(new Error('disk'));
    await settle();
    expect(lists.slice(1)).toEqual([1, 1]);
  });
});

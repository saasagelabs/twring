import { randomBytes, randomUUID } from 'node:crypto';

import type { TwringAgentAdapter } from '@twring/agent-adapter';
import {
  CHOICES_FEATURE,
  type AgentCommand,
  type AgentEvent,
  type ChoiceAnswer,
  type ThreadMessage,
  type ThreadSocketFrame,
  type UserTurn,
} from '@twring/contracts';
import type { PushPayload } from '@twring/push';

import { recordingLogger } from '../calls/testing';
import { systemScheduler } from '../calls/scheduler';
import { RingService } from '../ring/service';
import { DeviceRepository, InviteRepository, RingSettingsRepository } from '../ring/store';
import { CredentialCipher, messageKeys } from '../store/cipher';
import { MemoryCollection } from '../store/collection';
import type { AgentRecord } from '../store/repositories';
import type { ChoiceCard } from './choice-cards';
import { ThreadService } from './service';
import { SqliteThreadStore } from './store';

export const A = `agt_${'a'.repeat(20)}`;
const record: AgentRecord = {
  id: A,
  user_id: 'u1',
  name: 'Hermes',
  protocol: 'cord-connector',
  endpoint_url: 'cord-connector://con_1/hermes',
  voice_id: 'flux-aura-en',
  status: 'ready',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

/** An agent driven by the test, which hears answers only while its turn is up. */
export class AskingAgent implements TwringAgentAdapter {
  readonly name = 'asking';
  readonly capabilities = {
    streamingText: true,
    cancellation: true,
    resumableStream: false,
    activityEvents: true,
    toolEvents: true,
    approvals: true,
    conversationResume: true,
    serverInitiatedCalls: false,
  };
  readonly turns: UserTurn[] = [];
  readonly answers: { id: string; answer: ChoiceAnswer }[] = [];
  readonly cancelled: string[] = [];
  up = false;
  private readonly queue: (AgentEvent | Error)[] = [];
  private wake?: () => void;

  constructor(
    readonly sent: { turn: UserTurn; adapter: AskingAgent }[] = [],
    private readonly heard?: (id: string, answer: ChoiceAnswer) => void,
  ) {}

  push(type: string, fields: object = {}): void {
    this.queue.push({ type, event_id: randomUUID(), turn_id: 't', ...fields } as AgentEvent);
    this.wake?.();
  }
  ask(id: string, fields: object = {}): void {
    this.push('choice.required', {
      choice_id: id,
      question: 'Which city?',
      options: [
        { id: 'c1', label: 'Chennai' },
        { id: 'c2', label: 'Pune' },
      ],
      ...fields,
    });
  }
  /** The link drops: the turn fails as the relay fails it. */
  drop(): void {
    this.up = false;
    this.queue.push(new Error('connection_lost'));
    this.wake?.();
  }
  connect = () => Promise.resolve();
  async *sendTurn(turn: UserTurn, signal: AbortSignal): AsyncIterable<AgentEvent> {
    this.turns.push(turn);
    this.sent.push({ turn, adapter: this });
    this.up = true;
    try {
      while (!signal.aborted) {
        const item = this.queue.shift();
        if (item instanceof Error) throw item;
        if (item) {
          if (item.type === 'done') this.up = false;
          yield item;
        } else
          await new Promise<void>((resolve) => {
            this.wake = resolve;
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
      }
    } finally {
      this.up = false;
    }
  }
  answerChoice = (_turn: string, id: string, answer: ChoiceAnswer): Promise<boolean> => {
    if (!this.up) return Promise.resolve(false);
    this.answers.push({ id, answer });
    this.heard?.(id, answer);
    return Promise.resolve(true);
  };
  cancelChoice = (_turn: string, id: string): Promise<void> => {
    if (this.up) this.cancelled.push(id);
    return Promise.resolve();
  };
  cancelTurn = () => {
    this.up = false;
    return Promise.resolve();
  };
  decideApproval = () => Promise.resolve();
  close = () => {
    this.up = false;
    return Promise.resolve();
  };
}

/** The chat service over the real store and ring service; pushes and frames are recorded. */
export function choiceSetup(options: { choices?: boolean; computer?: string[] } = {}) {
  const state = {
    focused: false,
    call: false,
    online: true,
    commands: [] as AgentCommand[],
    heard: undefined as ((id: string, answer: ChoiceAnswer) => void) | undefined,
  };
  const store = new SqliteThreadStore(
    ':memory:',
    new CredentialCipher(
      messageKeys({ currentVersion: 1, keys: new Map([[1, randomBytes(32).toString('base64')]]) }),
    ),
  );
  store.setAppFeatures('u1', [CHOICES_FEATURE]);
  const pushes: PushPayload[] = [];
  const frames: ThreadSocketFrame[] = [];
  const logger = recordingLogger();
  const sent: { turn: UserTurn; adapter: AskingAgent }[] = [];
  const adapters: AskingAgent[] = [];
  const build = () => {
    const ring: RingService = new RingService({
      stores: {
        devices: new DeviceRepository(new MemoryCollection()),
        settings: new RingSettingsRepository(new MemoryCollection()),
        invites: new InviteRepository(new MemoryCollection()),
      },
      phones: () =>
        Promise.resolve([
          { target: { token: 'tok', platform: 'android' }, forget: () => Promise.resolve() },
        ]),
      push: {
        send: (_target, data) => {
          pushes.push(data);
          return Promise.resolve('sent');
        },
      },
      inCall: () => false,
      noMinutes: () => Promise.resolve(false),
      scheduler: systemScheduler,
      logger,
      privateChat: () => Promise.resolve(false),
      onSettled: async (invite) => {
        if (invite.status === 'pending') return;
        await service.recordRing({ ...invite, status: invite.status });
      },
    });
    const service: ThreadService = new ThreadService({
      store,
      agents: { get: () => Promise.resolve(record) },
      agentFactory: () => () => {
        const adapter = new AskingAgent(sent, (id, answer) => state.heard?.(id, answer));
        adapters.push(adapter);
        return Promise.resolve(adapter);
      },
      agentStatus: () => (state.online ? 'online' : 'offline'),
      computerSupports: (_record, feature) =>
        (options.computer ?? [CHOICES_FEATURE]).includes(feature),
      controlCommands: () => new Set(['stop']),
      commands: () => state.commands,
      ...(options.choices !== undefined && { choices: options.choices }),
      hasLiveCallToAgent: () => state.call,
      ring,
      isFocused: () => state.focused,
      notify: (_userId, frame) => frames.push(frame),
      log: logger,
    });
    return { ring, service };
  };
  const t = {
    ...build(),
    store,
    state,
    pushes,
    frames,
    logger,
    sent,
    adapters,
    build,
    send: (text: string, extra: object = {}) =>
      t.service.send('u1', A, { clientId: randomUUID(), text, ...extra }),
    /** Oldest first. */
    messages: async (): Promise<ThreadMessage[]> =>
      (await store.listMessages('u1', A, { limit: 100 })).messages.sort((a, b) => a.seq - b.seq),
    cards: async (): Promise<ChoiceCard[]> =>
      (await t.messages()).filter((message): message is ChoiceCard => message.kind === 'choice'),
    close: async () => {
      t.service.stop();
      t.ring.close();
      await store.close();
    },
  };
  return t;
}
export type ChoiceSetup = ReturnType<typeof choiceSetup>;

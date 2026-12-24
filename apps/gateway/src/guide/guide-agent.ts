import Anthropic from '@anthropic-ai/sdk';
import type {
  MessageParam,
  MessageStreamEvent,
  MessageStreamParams,
} from '@anthropic-ai/sdk/resources/messages/messages';
import {
  AdapterError,
  AgentStreamGuard,
  type AgentConnectionContext,
  type TwringAgentAdapter,
} from '@twring/agent-adapter';
import {
  MAX_AGENT_DELTA_CHARS,
  type AdapterCapabilities,
  type AgentEvent,
  type UserTurn,
} from '@twring/contracts';

import {
  GUIDE_LAST_MINUTE_NOTE,
  GUIDE_REFUSAL_LINE,
  guideSystemPrompt,
  type GuidePricingPhase,
} from './knowledge';

export const DEFAULT_GUIDE_MODEL = 'claude-haiku-5-5';
/** Messages kept for one call; the oldest pairs drop first. */
export const GUIDE_HISTORY_MAX = 30;
const GUIDE_MAX_TOKENS = 400;

/** The slice of the Anthropic client the guide uses, so tests can stream without the network. */
export interface GuideClient {
  messages: {
    stream(
      params: MessageStreamParams,
      options?: { signal?: AbortSignal },
    ): AsyncIterable<MessageStreamEvent>;
  };
}

export interface GuideAgentOptions {
  /** Server-side only: never sent to the phone, never logged. */
  apiKey: string;
  model?: string;
  /** The call's length cap: in its last minute the guide is told to wrap up. */
  maxDurationS?: number;
  /** What the guide says about price (GUIDE_PRICING_PHASE, or live once billing is enforced). */
  pricingPhase?: GuidePricingPhase;
  /** Injected in tests. */
  client?: GuideClient;
  now?: () => number;
}

/** How long before the cap the guide starts wrapping up. */
export const GUIDE_WRAP_UP_MS = 60_000;

/** Maps an SDK failure to an adapter error. Never carries the provider's message text. */
export function guideError(error: unknown): AdapterError {
  if (error instanceof Anthropic.APIConnectionTimeoutError) return new AdapterError('timeout');
  if (error instanceof Anthropic.APIConnectionError) return new AdapterError('connection_failed');
  if (error instanceof Anthropic.APIError) {
    const raw: unknown = error.status;
    const status = typeof raw === 'number' ? raw : undefined;
    if (status === 401 || status === 403)
      return new AdapterError('auth_failed', { retryable: false, httpStatus: status });
    if (status === 408) return new AdapterError('timeout', { httpStatus: status });
    const retryable = status === 429 || (status !== undefined && status >= 500);
    return new AdapterError('agent_error', {
      retryable,
      ...(status !== undefined && { httpStatus: status }),
    });
  }
  return new AdapterError('agent_error', { retryable: false });
}

/**
 * The Twring guide (ADR-052): Twring's own agent on the demo line. Claude Haiku answers from a
 * fixed prompt about Twring. It has no tools, so Twring still calls no agent tools (rule 2).
 * History lives in memory for this call only.
 */
export class GuideAgent implements TwringAgentAdapter {
  readonly name = 'twring-guide';
  readonly capabilities: AdapterCapabilities = {
    streamingText: true,
    cancellation: true,
    resumableStream: false,
    activityEvents: false,
    toolEvents: false,
    approvals: false,
    conversationResume: false,
    serverInitiatedCalls: false,
  };
  private readonly client: GuideClient;
  private readonly model: string;
  private readonly history: MessageParam[] = [];
  /** Puts the running turn's answer so far in the history (sendTurn). */
  private rememberAnswer?: () => void;
  private connected = false;
  private closed = false;
  private readonly now: () => number;
  private readonly maxDurationMs: number | undefined;
  private readonly systemPrompt: string;
  private startedAt = 0;

  constructor(options: GuideAgentOptions) {
    this.client = options.client ?? new Anthropic({ apiKey: options.apiKey });
    this.model = options.model ?? DEFAULT_GUIDE_MODEL;
    this.now = options.now ?? Date.now;
    this.systemPrompt = guideSystemPrompt(options.pricingPhase ?? 'today');
    this.maxDurationMs =
      options.maxDurationS === undefined ? undefined : options.maxDurationS * 1000;
  }

  /** A copy of the call's history, for tests. */
  get messages(): readonly MessageParam[] {
    return [...this.history];
  }

  connect(_context: AgentConnectionContext, signal: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(new AdapterError('not_connected'));
    if (signal.aborted) return Promise.reject(signal.reason as Error);
    this.connected = true;
    this.startedAt = this.now();
    return Promise.resolve();
  }

  async *sendTurn(turn: UserTurn, signal: AbortSignal): AsyncIterable<AgentEvent> {
    if (this.closed || !this.connected) throw new AdapterError('not_connected');
    if (signal.aborted) return;
    // An answer the caller cut has not unwound yet: what it said goes before their next words.
    this.rememberAnswer?.();
    this.history.push({ role: 'user', content: turn.text });
    this.trim();
    const guard = new AgentStreamGuard(turn.turnId);
    const messageId = `msg_${turn.turnId}`;
    let seq = 0;
    const next = () => ({ turn_id: turn.turnId, event_id: `guide_${++seq}`, seq });
    let started = false;
    let text = '';
    // Once per turn, and before `done`: a question that waited for this answer is sent inside that
    // event, and must find the answer in the history.
    let remembered = false;
    const remember = () => {
      if (remembered || text === '') return;
      remembered = true;
      this.history.push({ role: 'assistant', content: text });
    };
    this.rememberAnswer = remember;
    const emit = function* (chunk: string): Generator<AgentEvent> {
      if (!started) {
        started = true;
        yield { ...next(), type: 'text.start', message_id: messageId };
      }
      text += chunk;
      for (let from = 0; from < chunk.length; from += MAX_AGENT_DELTA_CHARS) {
        const result = guard.accept({
          ...next(),
          type: 'text.delta',
          message_id: messageId,
          delta: chunk.slice(from, from + MAX_AGENT_DELTA_CHARS),
        });
        if (result.kind === 'violation')
          throw new AdapterError('protocol_violation', { retryable: false });
        if (result.kind === 'event') yield result.event;
      }
    };
    try {
      const stream = this.client.messages.stream(
        {
          model: this.model,
          max_tokens: GUIDE_MAX_TOKENS,
          thinking: { type: 'disabled' },
          output_config: { effort: 'low' },
          system: [{ type: 'text', text: this.systemPrompt, cache_control: { type: 'ephemeral' } }],
          messages: this.lastMinute()
            ? [
                ...this.history.slice(0, -1),
                {
                  role: 'user',
                  content: `${turn.text}

[Twring note: ${GUIDE_LAST_MINUTE_NOTE}]`,
                },
              ]
            : [...this.history],
        },
        { signal },
      );
      let refused = false;
      for await (const event of stream) {
        if (signal.aborted) return;
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          if (event.delta.text) yield* emit(event.delta.text);
        } else if (event.type === 'message_delta' && event.delta.stop_reason === 'refusal') {
          refused = true;
        }
      }
      if (signal.aborted) return;
      if (refused) yield* emit(`${text === '' ? '' : ' '}${GUIDE_REFUSAL_LINE}`);
      if (started) yield { ...next(), type: 'text.end', message_id: messageId };
      remember();
      yield { ...next(), type: 'done', status: 'completed' };
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof AdapterError) throw error;
      throw guideError(error);
    } finally {
      // Whatever was said stays in history, even when the caller cut in.
      remember();
    }
  }

  /** The call is in its last minute. The note is sent with the turn, never kept in history. */
  private lastMinute(): boolean {
    return (
      this.maxDurationMs !== undefined &&
      this.now() - this.startedAt >= this.maxDurationMs - GUIDE_WRAP_UP_MS
    );
  }

  /** Keeps at most GUIDE_HISTORY_MAX messages, dropping the oldest; the first stays a user turn. */
  private trim(): void {
    while (this.history.length > GUIDE_HISTORY_MAX) this.history.splice(0, 2);
    while (this.history.length > 0 && this.history[0]?.role !== 'user') this.history.shift();
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

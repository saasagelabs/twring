import type { SpeakerLanguage } from '@twring/contracts';
import { z } from 'zod';

import { CARTESIA_API_VERSION } from './cartesia-tts';
import { handshakeStatus } from './deepgram-stt';
import { waitForOpen, wsSocketFactory, type ProviderSocket, type SocketFactory } from './socket';
import {
  VoiceProviderError,
  closeError,
  type SttEvent,
  type SttProvider,
  type SttSession,
  type VoiceError,
} from './types';

/**
 * Cartesia streaming STT (`ink-2` on the Auto endpoint), the last fallback for hearing (ADR-056).
 * Protocol facts, from https://docs.cartesia.ai/api-reference/stt/turns/websocket:
 * `wss://api.cartesia.ai/stt/turns/websocket` with `model`, `encoding`, `sample_rate`,
 * `cartesia_version` (only `2026-08-14`) and turn query parameters, and the `X-API-Key` header;
 * binary PCM frames in, `{"type":"close"}` to finish; `connected`, `turn.start`, `turn.update`,
 * `turn.eager_end`, `turn.resume`, `turn.end` and `error` messages out. Turn text is final and
 * cumulative within a turn.
 *
 * Cartesia's turn events are the turn signal: `turn.start` starts a turn, `turn.update` gives its
 * text, `turn.end` ends it. Twring's own timer is only a safety net: if no `turn.start`, new text or
 * `turn.resume` arrives for SAFETY_NET_MS in a turn (Cartesia should already have ended it after
 * TURN_END_TIMEOUT_MS without new text), Twring ends the turn with the text so far and ignores the
 * rest of Cartesia's turn.
 *
 * ink-2 hears CARTESIA_STT_LANGUAGES and detects which one itself: it refuses `language_hint`, which
 * only ink-preview takes. Without the hint ink-preview guesses, and guesses wrong on accents.
 * Keyterms go in the URL, one `keyterm` parameter each
 * (https://docs.cartesia.ai/use-the-api/stt/keyterms), within KEYTERM_LIMITS.
 */
export const CARTESIA_STT_MODEL = 'ink-2';
/**
 * Cartesia's preview model on the same endpoint, used only for Indonesian (ADR-059), which ink-2
 * does not hear. Cartesia may change it without notice.
 */
export const CARTESIA_PREVIEW_STT_MODEL = 'ink-preview';
/** The languages ink-2 hears (https://docs.cartesia.ai/use-the-api/stt/compare-endpoints). */
export const CARTESIA_STT_LANGUAGES: readonly SpeakerLanguage[] = ['en', 'es', 'fr', 'hi', 'ja'];
/** Most keyterms, and characters of them in all, each model takes. */
const KEYTERM_LIMITS = {
  [CARTESIA_STT_MODEL]: { terms: 100, chars: 1_200 },
  [CARTESIA_PREVIEW_STT_MODEL]: { terms: 500, chars: 5_000 },
} as const;
const SAMPLE_RATE = 16_000;
/**
 * Cartesia ends a turn this long after the last new words (`turn_end_timeout_ms`, 640 to 11200,
 * default 5600; the docs advise 2000 or more), so steady noise cannot hold a turn open for long.
 */
export const TURN_END_TIMEOUT_MS = 2000;
/** Twring ends the turn itself when Cartesia sends nothing new for this long. */
export const SAFETY_NET_MS = TURN_END_TIMEOUT_MS + 1500;
const CLOSE_TIMEOUT_MS = 1000;

const transcript = z.string().max(20_000).catch('');
const turnId = z.string().max(200).optional().catch(undefined);
const messageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('connected') }),
  z.object({ type: z.literal('turn.start'), turn_id: turnId }),
  z.object({ type: z.literal('turn.update'), turn_id: turnId, transcript }),
  z.object({ type: z.literal('turn.eager_end'), turn_id: turnId, transcript }),
  z.object({ type: z.literal('turn.resume'), turn_id: turnId }),
  z.object({ type: z.literal('turn.end'), turn_id: turnId, transcript }),
  z.object({ type: z.literal('error'), status_code: z.number().optional().catch(undefined) }),
]);

type Timer = (callback: () => void, ms: number) => () => void;

const realTimer: Timer = (callback, ms) => {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
};

type CartesiaSttModel = typeof CARTESIA_STT_MODEL | typeof CARTESIA_PREVIEW_STT_MODEL;

export interface CartesiaSttOptions {
  apiKey: string;
  /** ink-2 unless set; `ink-preview` only for Indonesian (ADR-059). */
  model?: CartesiaSttModel;
  /** The language to expect, `ink-preview` only: ink-2 answers a hint with an error. */
  languageHint?: string;
  /** Words or phrases to favour (names, places). */
  keyterms?: readonly string[];
  socketFactory?: SocketFactory;
  /** Override for tests; production always uses Cartesia's endpoint. */
  baseUrl?: string;
  /** Injectable timer for the safety net and the close wait; returns a cancel function. */
  setTimeout?: Timer;
}

/** True when ink-2 hears this language; English when unset (ADR-036). */
export function cartesiaHears(language: SpeakerLanguage | undefined): boolean {
  return CARTESIA_STT_LANGUAGES.includes(language ?? 'en');
}

/**
 * The keyterms that fit the model's limits, in order. The longest go first when there are too many
 * characters: Twring's own terms (names, "stop") are short and must stay.
 */
export function cartesiaKeyterms(terms: readonly string[], model: CartesiaSttModel): string[] {
  const limit = KEYTERM_LIMITS[model];
  const kept = terms.slice(0, limit.terms);
  let chars = kept.reduce((sum, term) => sum + term.length, 0);
  while (chars > limit.chars) {
    const longest = kept.reduce((at, term, i) => (term.length > kept[at]!.length ? i : at), 0);
    chars -= kept[longest]!.length;
    kept.splice(longest, 1);
  }
  return kept;
}

/** A Cartesia status as a Twring error: 401/403 refuse the key, 402/429 are this account's. */
export function cartesiaSttError(status: number | undefined): VoiceError {
  const withStatus = {
    provider: 'cartesia' as const,
    ...(status !== undefined && { providerStatus: status }),
  };
  if (status === 401 || status === 403)
    return { code: 'auth_failed', recoverable: false, ...withStatus };
  if (status === 402 || status === 429)
    return { code: 'provider_error', recoverable: true, ...withStatus };
  return { code: 'connection_lost', recoverable: true, ...withStatus };
}

export function createCartesiaStt(options: CartesiaSttOptions): SttProvider {
  const connect = options.socketFactory ?? wsSocketFactory;
  const base = options.baseUrl ?? 'wss://api.cartesia.ai/stt/turns/websocket';
  const model = options.model ?? CARTESIA_STT_MODEL;
  return {
    name: `cartesia-${model}`,
    async open(onEvent, signal) {
      const url = new URL(base);
      url.searchParams.set('model', model);
      url.searchParams.set('encoding', 'pcm_s16le');
      url.searchParams.set('sample_rate', String(SAMPLE_RATE));
      url.searchParams.set('cartesia_version', CARTESIA_API_VERSION);
      url.searchParams.set('turn_end_timeout_ms', String(TURN_END_TIMEOUT_MS));
      if (options.languageHint !== undefined && model === CARTESIA_PREVIEW_STT_MODEL)
        url.searchParams.set('language_hint', options.languageHint);
      for (const term of cartesiaKeyterms(options.keyterms ?? [], model))
        url.searchParams.append('keyterm', term);
      const socket = connect(url.toString(), { 'X-API-Key': options.apiKey });
      try {
        await waitForOpen(socket, signal);
      } catch (error) {
        throw new VoiceProviderError({
          ...cartesiaSttError(handshakeStatus(error)),
          reason: 'connect_failed',
        });
      }
      return new CartesiaSttSession(socket, onEvent, options.setTimeout ?? realTimer);
    },
  };
}

/** `ended`: Twring's safety net ended Cartesia's turn; its late events are ignored until the next. */
type TurnState = 'idle' | 'speaking' | 'ended';

class CartesiaSttSession implements SttSession {
  private state: TurnState = 'idle';
  private turnIndex = 0;
  /** The turn's text so far: Cartesia's is final and cumulative, so the latest replaces it. */
  private text = '';
  private closing: Promise<void> | undefined;
  private errored = false;
  private finished: (() => void) | undefined;
  private cancelSafetyNet: () => void = noop;

  constructor(
    private readonly socket: ProviderSocket,
    private readonly onEvent: (event: SttEvent) => void,
    private readonly timer: Timer,
  ) {
    socket.onMessage((data) => {
      if (typeof data === 'string') this.handleMessage(data);
    });
    socket.onClose((code) => {
      this.finished?.();
      this.cancelSafetyNet();
      if (this.closing === undefined && !this.errored) {
        this.errored = true;
        this.onEvent({ type: 'error', error: closeError(code, 'cartesia') });
      }
    });
    socket.onError(() => {
      // A close event always follows; it carries the classification.
    });
  }

  sendAudio(samples: Int16Array): void {
    if (this.closing !== undefined || this.errored || !this.socket.isOpen) return;
    this.socket.send(
      new Uint8Array(
        samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.byteLength),
      ),
    );
  }

  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.cancelSafetyNet();
    if (!this.socket.isOpen) {
      this.closing = Promise.resolve();
      return this.closing;
    }
    // Cartesia sends no ack for `close`: it turns buffered audio into events and closes the socket.
    this.closing = new Promise<void>((resolve) => {
      const cancel = this.timer(() => this.finished?.(), CLOSE_TIMEOUT_MS);
      this.finished = () => {
        this.finished = undefined;
        cancel();
        if (this.socket.isOpen) this.socket.close(1000);
        resolve();
      };
    });
    this.socket.send(JSON.stringify({ type: 'close' }));
    return this.closing;
  }

  private armSafetyNet(): void {
    this.cancelSafetyNet();
    this.cancelSafetyNet = this.timer(() => {
      this.endTurn(this.text);
      this.state = 'ended';
    }, SAFETY_NET_MS);
  }

  private startTurn(): void {
    this.state = 'speaking';
    this.onEvent({ type: 'speech_started', turnIndex: this.turnIndex });
    this.armSafetyNet();
  }

  private update(text: string): void {
    if (text === '' || text === this.text) return;
    this.text = text;
    this.armSafetyNet();
    this.onEvent({ type: 'partial', turnIndex: this.turnIndex, text });
  }

  private endTurn(text: string): void {
    this.cancelSafetyNet();
    this.onEvent(
      text === ''
        ? { type: 'speech_discarded', turnIndex: this.turnIndex }
        : { type: 'turn_ended', turnIndex: this.turnIndex, text },
    );
    this.turnIndex += 1;
    this.state = 'idle';
    this.text = '';
  }

  private handleMessage(raw: string): void {
    if (this.closing !== undefined || this.errored) return;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      this.onEvent({
        type: 'error',
        error: {
          code: 'protocol_error',
          recoverable: true,
          provider: 'cartesia',
          reason: 'malformed_message',
        },
      });
      return;
    }
    const parsed = messageSchema.safeParse(json);
    if (!parsed.success) return; // Future message types are ignored.
    const message = parsed.data;
    switch (message.type) {
      case 'connected':
        return;
      case 'turn.start':
        // A new turn while one is open (a lost turn.end) ends the open one first.
        if (this.state === 'speaking') this.endTurn(this.text);
        this.startTurn();
        return;
      case 'turn.update':
      case 'turn.eager_end':
        if (this.state === 'ended') return;
        if (this.state === 'idle') {
          if (message.transcript.trim() === '') return;
          this.startTurn();
        }
        this.update(message.transcript.trim());
        return;
      case 'turn.resume':
        if (this.state === 'speaking') this.armSafetyNet();
        return;
      case 'turn.end': {
        if (this.state === 'ended') {
          this.state = 'idle';
          return;
        }
        const text = message.transcript.trim() || this.text;
        if (this.state === 'idle') {
          if (text === '') return;
          this.onEvent({ type: 'speech_started', turnIndex: this.turnIndex });
        }
        this.endTurn(text);
        return;
      }
      case 'error':
        this.errored = true;
        this.cancelSafetyNet();
        this.onEvent({
          type: 'error',
          error: { ...cartesiaSttError(message.status_code), reason: 'error_frame' },
        });
        return;
      default: {
        const never: never = message;
        return never;
      }
    }
  }
}

function noop(): void {
  // Nothing armed.
}

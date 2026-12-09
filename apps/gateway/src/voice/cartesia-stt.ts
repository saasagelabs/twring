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
 * Cartesia streaming STT (`ink-whisper`), the last fallback for hearing (ADR-056). Protocol facts,
 * from https://docs.cartesia.ai/api-reference/stt/stt: `wss://api.cartesia.ai/stt/websocket` with
 * `model`, `encoding`, `sample_rate`, `language` and `cartesia_version` query parameters and the
 * `X-API-Key` header; binary PCM frames in; the text frames `finalize` and `close`; `transcript`
 * (`is_final`, `text`), `flush_done`, `done` and `error` messages out.
 *
 * ink-whisper has no end-of-turn model, so Twring ends the turn itself: ENDPOINT_MS without voiced
 * audio, or NO_TEXT_MS without new words (steady noise), sends `finalize`; the finals heard so far
 * become the turn on `flush_done`, or after FLUSH_TIMEOUT_MS. Keyterms are not supported.
 */
export const CARTESIA_STT_MODEL = 'ink-whisper';
const SAMPLE_RATE = 16_000;
/** Silence after speech that ends a turn. */
export const ENDPOINT_MS = 600;
/** No new words for this long while speaking ends a turn, even if the audio stays loud. */
export const NO_TEXT_MS = 1500;
/** Longest wait for `flush_done` after `finalize`. */
export const FLUSH_TIMEOUT_MS = 1500;
const CLOSE_TIMEOUT_MS = 1000;
/** Frame RMS (16-bit) at or above which audio counts as voiced. Silence keepalives are zeros. */
export const VOICED_RMS = 500;

const messageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('transcript'),
    is_final: z.boolean().catch(false),
    text: z.string().max(20_000).catch(''),
  }),
  z.object({ type: z.literal('flush_done') }),
  z.object({ type: z.literal('done') }),
  z.object({ type: z.literal('error'), status_code: z.number().optional().catch(undefined) }),
]);

type Timer = (callback: () => void, ms: number) => () => void;

const realTimer: Timer = (callback, ms) => {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
};

export interface CartesiaSttOptions {
  apiKey: string;
  /** The language the person speaks (ADR-036); always sent, as a missing one may translate. */
  language?: SpeakerLanguage;
  socketFactory?: SocketFactory;
  /** Override for tests; production always uses Cartesia's endpoint. */
  baseUrl?: string;
  /** Injectable timer for endpointing and the flush and close waits; returns a cancel function. */
  setTimeout?: Timer;
}

/** A Cartesia status as a Twring error: 401/403 refuse the key, 402/429 are this account's. */
export function cartesiaSttError(status: number | undefined): VoiceError {
  const withStatus = status === undefined ? {} : { providerStatus: status };
  if (status === 401 || status === 403)
    return { code: 'auth_failed', recoverable: false, ...withStatus };
  if (status === 402 || status === 429)
    return { code: 'provider_error', recoverable: true, ...withStatus };
  return { code: 'connection_lost', recoverable: true, ...withStatus };
}

/** True when a frame's RMS reaches VOICED_RMS. */
export function isVoiced(samples: Int16Array): boolean {
  if (samples.length === 0) return false;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length) >= VOICED_RMS;
}

export function createCartesiaStt(options: CartesiaSttOptions): SttProvider {
  const connect = options.socketFactory ?? wsSocketFactory;
  const base = options.baseUrl ?? 'wss://api.cartesia.ai/stt/websocket';
  return {
    name: 'cartesia-ink-whisper',
    async open(onEvent, signal) {
      const url = new URL(base);
      url.searchParams.set('model', CARTESIA_STT_MODEL);
      url.searchParams.set('encoding', 'pcm_s16le');
      url.searchParams.set('sample_rate', String(SAMPLE_RATE));
      url.searchParams.set('language', options.language ?? 'en');
      url.searchParams.set('cartesia_version', CARTESIA_API_VERSION);
      const socket = connect(url.toString(), { 'X-API-Key': options.apiKey });
      try {
        await waitForOpen(socket, signal);
      } catch (error) {
        throw new VoiceProviderError(cartesiaSttError(handshakeStatus(error)));
      }
      return new CartesiaSttSession(socket, onEvent, options.setTimeout ?? realTimer);
    },
  };
}

type TurnState = 'idle' | 'speaking' | 'finalizing';

class CartesiaSttSession implements SttSession {
  private state: TurnState = 'idle';
  private turnIndex = 0;
  private finals = '';
  private interim = '';
  private lastPartial = '';
  private closing: Promise<void> | undefined;
  private errored = false;
  private finished: (() => void) | undefined;
  private cancelEndpoint: () => void = noop;
  private cancelNoText: () => void = noop;
  private cancelFlush: () => void = noop;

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
      this.stopTimers();
      if (this.closing === undefined && !this.errored) {
        this.errored = true;
        this.onEvent({ type: 'error', error: closeError(code) });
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
    if (this.state === 'speaking' && isVoiced(samples)) this.armEndpoint();
  }

  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.stopTimers();
    if (!this.socket.isOpen) {
      this.closing = Promise.resolve();
      return this.closing;
    }
    this.closing = new Promise<void>((resolve) => {
      const cancel = this.timer(() => this.finished?.(), CLOSE_TIMEOUT_MS);
      this.finished = () => {
        this.finished = undefined;
        cancel();
        if (this.socket.isOpen) this.socket.close(1000);
        resolve();
      };
    });
    this.socket.send('close');
    return this.closing;
  }

  private stopTimers(): void {
    this.cancelEndpoint();
    this.cancelNoText();
    this.cancelFlush();
  }

  private armEndpoint(): void {
    this.cancelEndpoint();
    this.cancelEndpoint = this.timer(() => this.finalize(), ENDPOINT_MS);
  }

  private armNoText(): void {
    this.cancelNoText();
    this.cancelNoText = this.timer(() => this.finalize(), NO_TEXT_MS);
  }

  private finalize(): void {
    if (this.state !== 'speaking' || this.closing !== undefined || this.errored) return;
    this.state = 'finalizing';
    this.cancelEndpoint();
    this.cancelNoText();
    if (this.socket.isOpen) this.socket.send('finalize');
    this.cancelFlush = this.timer(() => this.endTurn(), FLUSH_TIMEOUT_MS);
  }

  private endTurn(): void {
    if (this.state !== 'finalizing') return;
    this.cancelFlush();
    const text = join(this.finals, this.interim).trim();
    this.onEvent(
      text === ''
        ? { type: 'speech_discarded', turnIndex: this.turnIndex }
        : { type: 'turn_ended', turnIndex: this.turnIndex, text },
    );
    this.turnIndex += 1;
    this.state = 'idle';
    this.finals = '';
    this.interim = '';
    this.lastPartial = '';
  }

  private handleMessage(text: string): void {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.onEvent({ type: 'error', error: { code: 'protocol_error', recoverable: true } });
      return;
    }
    const parsed = messageSchema.safeParse(json);
    if (!parsed.success) return; // Future message types are ignored.
    const message = parsed.data;
    switch (message.type) {
      case 'transcript':
        this.handleTranscript(message.text.trim(), message.is_final);
        return;
      case 'flush_done':
        this.endTurn();
        return;
      case 'done':
        this.finished?.();
        return;
      case 'error':
        if (this.errored || this.closing !== undefined) return;
        this.errored = true;
        this.stopTimers();
        this.onEvent({ type: 'error', error: cartesiaSttError(message.status_code) });
        return;
      default: {
        const never: never = message;
        return never;
      }
    }
  }

  private handleTranscript(piece: string, isFinal: boolean): void {
    if (piece === '' && this.state === 'idle') return;
    if (this.state === 'idle') {
      this.state = 'speaking';
      this.onEvent({ type: 'speech_started', turnIndex: this.turnIndex });
      this.armEndpoint();
    }
    if (isFinal) {
      this.finals = join(this.finals, piece);
      this.interim = '';
    } else {
      this.interim = piece;
    }
    if (this.state === 'speaking' && piece !== '') this.armNoText();
    const shown = join(this.finals, this.interim);
    if (shown === '' || shown === this.lastPartial) return;
    this.lastPartial = shown;
    this.onEvent({ type: 'partial', turnIndex: this.turnIndex, text: shown });
  }
}

function noop(): void {
  // Nothing armed.
}

function join(a: string, b: string): string {
  return a === '' ? b : b === '' ? a : `${a} ${b}`;
}

import { z } from 'zod';

import {
  VoiceProviderError,
  closeError,
  type SttEvent,
  type TurnConfidence,
  type TurnLanguages,
  type SttProvider,
  type SttSession,
  type VoiceError,
  type VoiceProviderSlug,
  providerCodeOf,
  type EarlyEnd,
} from './types';
import { isKeyRefusal } from './key-refusal';
import {
  HandshakeRefusedError,
  waitForOpen,
  wsSocketFactory,
  type ProviderSocket,
  type SocketFactory,
} from './socket';

/** Flux needs 16 kHz linear16; ~80 ms chunks are its recommended latency/efficiency balance. */
export const STT_SAMPLE_RATE = 16_000;
const CHUNK_SAMPLES = (STT_SAMPLE_RATE * 80) / 1000;

const turnInfoSchema = z.object({
  type: z.literal('TurnInfo'),
  event: z.enum(['StartOfTurn', 'Update', 'EagerEndOfTurn', 'TurnResumed', 'EndOfTurn']),
  turn_index: z.number().int().nonnegative(),
  transcript: z.string().max(20_000),
  // Optional and lenient: a missing or odd `words` list never drops the turn, and an odd
  // confidence drops only that word. Each Flux turn is summarised on its own turn_committed line.
  words: z
    .array(
      z
        .object({
          confidence: z.number().min(0).max(1).optional().catch(undefined),
          word: z.string().optional().catch(undefined),
          language: z.string().optional().catch(undefined),
        })
        .loose(),
    )
    .max(5_000)
    .optional()
    .catch(undefined),
  // Sent by the many-language models only (ADR-068); as lenient as `words`.
  languages: z.array(z.unknown()).max(100).optional().catch(undefined),
});
/** A word below this confidence counts as a low-confidence word. */
const LOW_CONFIDENCE = 0.5;
const errorSchema = z.object({ type: z.literal('Error'), code: z.unknown().optional() });

const malformed: VoiceError = {
  code: 'protocol_error',
  recoverable: true,
  provider: 'deepgram',
  reason: 'malformed_message',
};

export interface DeepgramSttOptions {
  apiKey: string;
  model: string;
  /** The provider name in logs; `deepgram-flux` unless a caller names the model (ADR-059). */
  name?: string;
  /** `flux-general-multi` only: bias recognition toward these languages. */
  languageHints?: readonly string[];
  /** Words or phrases to favour (names, places). */
  keyterms?: readonly string[];
  /** Flux `eot_threshold` (0.5–1.0): end-of-turn confidence; unset keeps Flux's default. */
  eotThreshold?: number;
  /**
   * Flux `eager_eot_threshold` (0.3 to 0.9, not above `eot_threshold`): also sends an early "probably
   * done", which is only measured (ADR-080). Unset: Flux sends none.
   */
  eagerEotThreshold?: number;
  /** Clock for that measurement. */
  now?: () => number;
  /** Flux `eot_timeout_ms`: silence before a forced end of turn; unset keeps Flux's default. */
  eotTimeoutMs?: number;
  socketFactory?: SocketFactory;
  /** Override for tests; production always uses Deepgram's v2 endpoint. */
  baseUrl?: string;
}

/** Handshake failures surface as errors like "Unexpected server response: 401". */
export function connectError(error: unknown, provider?: VoiceProviderSlug): VoiceError {
  const status = handshakeStatus(error);
  const withStatus = {
    reason: 'connect_failed' as const,
    ...(provider && { provider }),
    ...(status !== undefined && { providerStatus: status }),
  };
  if (isKeyRefusal(status)) return { code: 'auth_failed', recoverable: false, ...withStatus };
  return { code: 'connection_lost', recoverable: true, ...withStatus };
}

/** The HTTP status a refused handshake answered with, so 402 and 429 stay apart. */
export function handshakeStatus(error: unknown): number | undefined {
  if (error instanceof HandshakeRefusedError) return error.status;
  const message = error instanceof Error ? error.message : '';
  const match = /\bUnexpected server response: (\d{3})\b/.exec(message)?.[1];
  return match === undefined ? undefined : Number(match);
}

/**
 * Deepgram Flux conversational STT (`/v2/listen`). Flux decides turn boundaries itself, so
 * `EndOfTurn` maps straight to a Twring `turn_ended`. Only confirmed end-of-turn text is final;
 * everything else is display-only partial text.
 */
export function createDeepgramStt(options: DeepgramSttOptions): SttProvider {
  const connect = options.socketFactory ?? wsSocketFactory;
  const base = options.baseUrl ?? 'wss://api.deepgram.com/v2/listen';
  return {
    name: options.name ?? 'deepgram-flux',
    async open(onEvent, signal) {
      const url = new URL(base);
      url.searchParams.set('model', options.model);
      url.searchParams.set('encoding', 'linear16');
      url.searchParams.set('sample_rate', String(STT_SAMPLE_RATE));
      // Keep call audio out of Deepgram's Model Improvement Program (no model training).
      url.searchParams.set('mip_opt_out', 'true');
      for (const hint of options.languageHints ?? [])
        url.searchParams.append('language_hint', hint);
      for (const term of options.keyterms ?? []) url.searchParams.append('keyterm', term);
      if (options.eotThreshold !== undefined)
        url.searchParams.set('eot_threshold', String(options.eotThreshold));
      if (options.eagerEotThreshold !== undefined)
        url.searchParams.set('eager_eot_threshold', String(options.eagerEotThreshold));
      if (options.eotTimeoutMs !== undefined)
        url.searchParams.set('eot_timeout_ms', String(options.eotTimeoutMs));
      const socket = connect(url.toString(), { Authorization: `Token ${options.apiKey}` });
      try {
        await waitForOpen(socket, signal);
      } catch (error) {
        throw new VoiceProviderError(connectError(error, 'deepgram'));
      }
      return new DeepgramSttSession(socket, onEvent, options.now ?? (() => performance.now()));
    },
  };
}

class DeepgramSttSession implements SttSession {
  private buffer = new Int16Array(CHUNK_SAMPLES);
  private buffered = 0;
  private closing = false;
  private lastPartial = '';
  private early: { sent: number; takenBack: number; last?: { at: number; text: string } } = {
    sent: 0,
    takenBack: 0,
  };

  constructor(
    private readonly socket: ProviderSocket,
    private readonly onEvent: (event: SttEvent) => void,
    private readonly now: () => number,
  ) {
    socket.onMessage((data) => {
      if (typeof data === 'string') this.handleMessage(data);
    });
    socket.onClose((code) => {
      if (!this.closing) this.onEvent({ type: 'error', error: closeError(code, 'deepgram') });
    });
    socket.onError(() => {
      // A close event always follows; it carries the classification.
    });
  }

  sendAudio(samples: Int16Array): void {
    if (this.closing || !this.socket.isOpen) return;
    let offset = 0;
    while (offset < samples.length) {
      const take = Math.min(samples.length - offset, CHUNK_SAMPLES - this.buffered);
      this.buffer.set(samples.subarray(offset, offset + take), this.buffered);
      this.buffered += take;
      offset += take;
      if (this.buffered === CHUNK_SAMPLES) {
        this.socket.send(new Uint8Array(this.buffer.buffer.slice(0)));
        this.buffered = 0;
      }
    }
  }

  /** Flux `Configure`: the list replaces the active one; a refused list keeps the old one. */
  updateKeyterms(keyterms: readonly string[]): void {
    if (this.closing || !this.socket.isOpen) return;
    this.socket.send(JSON.stringify({ type: 'Configure', keyterms }));
  }

  updateLanguageHints(hints: readonly string[]): void {
    if (this.closing || !this.socket.isOpen) return;
    this.socket.send(JSON.stringify({ type: 'Configure', language_hints: hints }));
  }

  close(): Promise<void> {
    if (this.closing) return Promise.resolve();
    this.closing = true;
    if (this.socket.isOpen) {
      this.socket.send(JSON.stringify({ type: 'CloseStream' }));
      this.socket.close(1000);
    }
    return Promise.resolve();
  }

  private handleMessage(text: string): void {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.onEvent({ type: 'error', error: malformed });
      return;
    }
    const failure = errorSchema.safeParse(json);
    if (failure.success) {
      const providerCode = providerCodeOf(failure.data.code);
      this.onEvent({
        type: 'error',
        error: {
          code: 'provider_error',
          recoverable: true,
          provider: 'deepgram',
          reason: 'error_frame',
          ...(providerCode !== undefined && { providerCode }),
        },
      });
      return;
    }
    const turn = turnInfoSchema.safeParse(json);
    if (!turn.success) return; // Connected, metadata, and future message types are ignored.
    const { event, turn_index: turnIndex, transcript, words, languages } = turn.data;
    const partial = () =>
      this.emitPartial(turnIndex, transcript, () => ({
        ...turnLanguages(languages, words),
        ...wordConfidences(words),
      }));
    switch (event) {
      case 'StartOfTurn':
        this.lastPartial = '';
        this.early = { sent: 0, takenBack: 0 };
        this.onEvent({ type: 'speech_started', turnIndex });
        if (transcript !== '') partial();
        return;
      case 'EagerEndOfTurn':
        this.early.sent += 1;
        this.early.last = { at: this.now(), text: transcript };
        if (transcript !== '') partial();
        return;
      case 'TurnResumed':
        if (this.early.last !== undefined) this.early.takenBack += 1;
        delete this.early.last;
        if (transcript !== '') partial();
        return;
      case 'Update':
        if (transcript !== '') partial();
        return;
      case 'EndOfTurn': {
        this.lastPartial = '';
        const early = this.earlyEnd(transcript);
        this.onEvent(
          transcript.trim() === ''
            ? { type: 'speech_discarded', turnIndex, ...early }
            : {
                type: 'turn_ended',
                turnIndex,
                text: transcript,
                ...wordConfidence(words),
                ...turnLanguages(languages, words),
                ...wordConfidences(words),
                ...early,
              },
        );
        return;
      }
    }
  }

  private earlyEnd(text: string): { early?: EarlyEnd } {
    const { sent, takenBack, last } = this.early;
    this.early = { sent: 0, takenBack: 0 };
    if (sent === 0) return {};
    return {
      early: {
        sent,
        takenBack,
        ...(last !== undefined && { leadMs: this.now() - last.at, same: last.text === text }),
      },
    };
  }

  /** Flux repeats unchanged transcripts every ~250 ms; only changes are worth forwarding. */
  private emitPartial(
    turnIndex: number,
    text: string,
    about: () => { languages?: TurnLanguages; wordConfidences?: readonly number[] },
  ): void {
    if (text === this.lastPartial) return;
    this.lastPartial = text;
    this.onEvent({ type: 'partial', turnIndex, text, ...about() });
  }
}

/** Word confidence summary for diagnostics; absent when Flux sent no per-word confidence. */
export function wordConfidence(words: readonly { confidence?: number | undefined }[] | undefined): {
  confidence?: TurnConfidence;
} {
  let sum = 0;
  let count = 0;
  let min = 1;
  let low = 0;
  for (const word of words ?? []) {
    if (word.confidence === undefined) continue;
    sum += word.confidence;
    count += 1;
    if (word.confidence < min) min = word.confidence;
    if (word.confidence < LOW_CONFIDENCE) low += 1;
  }
  if (count === 0) return {};
  return { confidence: { mean: sum / count, min, lowWords: low } };
}

/** Each word's confidence, only when every word has one. */
function wordConfidences(words: readonly { confidence?: number | undefined }[] | undefined): {
  wordConfidences?: readonly number[];
} {
  const known = (words ?? []).flatMap(({ confidence }) => confidence ?? []);
  return known.length > 0 && known.length === words?.length ? { wordConfidences: known } : {};
}

const LANGUAGE_CODE = /^([a-z]{2,3})(?:[-_][a-z0-9]{2,8})*$/i;

/** A provider's language tag as its plain code (`en-US` is `en`); undefined for anything else. */
function languageCode(value: unknown): string | undefined {
  return typeof value === 'string' ? LANGUAGE_CODE.exec(value)?.[1]?.toLowerCase() : undefined;
}

/** The turn's language tags as counts; absent when the model sent none that can be read. */
export function turnLanguages(
  languages: readonly unknown[] | undefined,
  words: readonly { word?: string | undefined; language?: string | undefined }[] | undefined,
): { languages?: TurnLanguages } {
  const codes = (languages ?? []).flatMap((tag) => languageCode(tag) ?? []);
  const byCode: Record<string, number> = {};
  let count = 0;
  for (const { word, language } of words ?? []) {
    // Flux lists a bare "--" as a word.
    if (word !== undefined && !/[\p{L}\p{N}]/u.test(word)) continue;
    count += 1;
    const code = languageCode(language);
    if (code !== undefined) byCode[code] = (byCode[code] ?? 0) + 1;
  }
  if (codes.length === 0 && Object.keys(byCode).length === 0) return {};
  return { languages: { codes, words: count, byCode } };
}

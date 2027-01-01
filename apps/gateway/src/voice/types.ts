import type { SpeakerLanguage } from '@twring/contracts';

/**
 * Twring-normalized speech provider contracts (VOICE_ARCHITECTURE §18). Provider event shapes never
 * leave the adapter files; the runtime and UI only see these.
 */

/** Stable machine codes for provider failures. Provider text stays in server logs only. */
export type VoiceErrorCode =
  | 'auth_failed' // key rejected: not recoverable by retrying
  | 'connection_lost' // socket dropped or failed to open: retry
  | 'protocol_error' // unexpected or malformed provider message
  | 'provider_error'; // provider reported a failure

export interface VoiceError {
  code: VoiceErrorCode;
  recoverable: boolean;
  /**
   * The provider's own status code for the failure (e.g. 400, 429, 500), when it sent one. Safe to
   * log: it says why (bad request, rate limit, outage) without the provider's message text.
   */
  providerStatus?: number;
  /** Which provider failed, when the adapter knows. Diagnostics only. */
  provider?: VoiceProviderSlug;
  /** Where the failure was detected, so a log line says why without provider text. */
  reason?: VoiceErrorReason;
  /**
   * The provider's own short machine code (e.g. a Deepgram `err_code`), when it sent one. Only
   * codes that pass `providerCodeOf` are kept: never message text.
   */
  providerCode?: string;
  /** The WebSocket close code, when the failure was a socket close. */
  closeCode?: number;
}

/** Provider slugs carried on `VoiceError.provider`. */
export type VoiceProviderSlug = 'deepgram' | 'cartesia' | 'xai';

/** Fixed slugs for where a voice failure was detected (logged as `reason`). */
export type VoiceErrorReason =
  | 'connect_failed' // the socket or handshake did not open
  | 'connect_timeout' // the socket opened but the session never became ready
  | 'socket_close' // the provider closed an open socket
  | 'error_frame' // the provider sent an error message
  | 'malformed_message' // a message did not parse or match its schema
  | 'interrupt_ack_timeout' // an Interrupt was not acknowledged in time
  | 'watchdog' // the pipeline saw no audio for a generation in time
  | 'failover_exhausted'; // every voice in a failover chain failed

const PROVIDER_CODE = /^[A-Za-z0-9_.-]{1,32}$/;

/** A provider's short machine code, or undefined when it looks like anything else (e.g. text). */
export function providerCodeOf(value: unknown): string | undefined {
  return typeof value === 'string' && PROVIDER_CODE.test(value) ? value : undefined;
}

/** Per-word recognition confidence over a turn (diagnostics only; never drives behavior). */
export interface TurnConfidence {
  mean: number;
  min: number;
  /** Words under 0.5. */
  lowWords: number;
}

/**
 * The languages a many-language model tagged in a turn (codes and counts, never words). Diagnostics
 * for language detection (ADR-068); absent from models that tag none.
 */
export interface TurnLanguages {
  /** The provider's own list for the turn. */
  codes: readonly string[];
  /** Words in the turn, without bare punctuation. */
  words: number;
  /** Words per language code; words the provider did not tag are in none. */
  byCode: Readonly<Record<string, number>>;
}

/** What the provider's early "probably done" said about a turn. Measured only (ADR-080). */
export interface EarlyEnd {
  /** How often it was sent, and how often it was taken back because the caller went on. */
  sent: number;
  takenBack: number;
  /** The last one that was not taken back: how long before the real end, and with the same words. */
  leadMs?: number;
  same?: boolean;
}

export type SttEvent =
  /** The provider is confident a new user turn has begun (Flux StartOfTurn). */
  | { type: 'speech_started'; turnIndex: number }
  /** A started turn ended with no words (noise): nothing to commit. */
  | { type: 'speech_discarded'; turnIndex: number; early?: EarlyEnd }
  /** Interim text for the current turn. Display only; never drives agent work. */
  | {
      type: 'partial';
      turnIndex: number;
      text: string;
      languages?: TurnLanguages;
      wordConfidences?: readonly number[];
    }
  /** The user has yielded the floor; `text` is final for this turn. */
  | {
      type: 'turn_ended';
      turnIndex: number;
      text: string;
      confidence?: TurnConfidence;
      languages?: TurnLanguages;
      /** One for each word, when the provider sent all of them. Never logged. */
      wordConfidences?: readonly number[];
      early?: EarlyEnd;
    }
  | { type: 'error'; error: VoiceError };

export interface SttSession {
  /** One chunk of 16 kHz mono 16-bit audio. Chunks may be any length. */
  sendAudio(samples: Int16Array): void;
  /**
   * Replaces the words recognition favours, mid-stream. Absent when the provider cannot: the new
   * words then apply from the next session.
   */
  updateKeyterms?(keyterms: readonly string[]): void;
  /** Tells recognition mid-stream which languages to expect. Absent when the provider cannot. */
  updateLanguageHints?(hints: readonly string[]): void;
  /** Stops recognition and closes the connection. Idempotent. */
  close(): Promise<void>;
}

/** What a provider that watches the call itself may ask of it (language detection, ADR-068). */
export interface SttCall {
  callId: string;
  agentAudible(): boolean;
  /**
   * The caller speaks this language: Twring's lines and voice move to it now (ADR-069). It throws
   * when they cannot, and then nothing changed. Absent when this call has no voice for it.
   */
  onLanguage?(language: SpeakerLanguage): void;
  /**
   * The switch was wrong: lines and voice go back to what they were. False when there is nothing to
   * undo any more (the new voice had failed, or the call is over).
   */
  undoLanguage?(tapped: boolean): boolean;
  /** Whether these finished words are the agent's own voice, picked up by the caller's phone. */
  ownVoice?(text: string): boolean;
  /**
   * What the second listener hears beside the call's hearing (ADR-015 loudspeaker hold), live
   * detection only (ADR-068). Its turns are numbered on their own.
   */
  besideHeard?(event: Exclude<SttEvent, { type: 'error' }>): void;
  /** That second listener is gone, or is the call's hearing now; a new one numbers from the start. */
  besideGone?(): void;
}

export interface AttachedStt {
  detectAudioMs(): number | undefined;
  /**
   * The caller says that the switch to `language` was wrong: as `SttCall.undoLanguage`, and the call
   * never switches to it by itself again. False when it is not in that language any more.
   */
  takeBack?(language: SpeakerLanguage): boolean;
}

export interface SttProvider {
  readonly name: string;
  /**
   * Names the call before its first `open`. Only a provider that listens for the language has it;
   * the answer reads the audio it sent to its second listener so far, undefined when none started.
   */
  attachCall?(call: SttCall): AttachedStt;
  open(onEvent: (event: SttEvent) => void, signal: AbortSignal): Promise<SttSession>;
}

export type TtsEvent =
  /** 48 kHz mono linear16 bytes for `generationId`. */
  | { type: 'audio'; generationId: string; bytes: Uint8Array }
  /** Every byte of `generationId` has been delivered. */
  | { type: 'done'; generationId: string }
  /**
   * The session is broken (auth, socket close, protocol): the pipeline reopens it or ends the call.
   * The generation it names, if any, cannot complete either.
   */
  | { type: 'error'; generationId?: string; error: VoiceError }
  /**
   * Only `generationId` failed (e.g. a 429 or rejected request for that one answer); the session
   * is fine and keeps serving later generations (ADR-022).
   */
  | { type: 'generation_error'; generationId: string; error: VoiceError };

/**
 * One speech generation at a time: `speak` appends text to the active generation, `flush` ends it,
 * `cancel` abandons it. Audio for a cancelled generation is never delivered, even if it was
 * already in flight (VOICE_ARCHITECTURE §14).
 */
export interface TtsSession {
  speak(generationId: string, text: string): void;
  flush(generationId: string): void;
  cancel(generationId: string): void;
  close(): Promise<void>;
  /**
   * The pipeline's watchdog saw no audio for `generationId` in time. True when the session took
   * the answer over (a failover voice speaking it on its backup); otherwise the pipeline treats it
   * as a failed generation. Sessions without another voice leave this out.
   */
  stalled?(generationId: string): boolean;
}

export interface TtsProvider {
  readonly name: string;
  open(onEvent: (event: TtsEvent) => void, signal: AbortSignal): Promise<TtsSession>;
}

/** Maps a WebSocket close to a Twring error. 1008/4001-4003 are auth/policy rejections. */
export function closeError(code: number, provider?: VoiceProviderSlug): VoiceError {
  const detail = {
    reason: 'socket_close' as const,
    closeCode: code,
    ...(provider && { provider }),
  };
  if (code === 1008 || (code >= 4001 && code <= 4003)) {
    return { code: 'auth_failed', recoverable: false, ...detail };
  }
  return { code: 'connection_lost', recoverable: true, ...detail };
}

/** Thrown by `open()` when a provider session cannot be established. */
export class VoiceProviderError extends Error {
  /** Which side failed, when the pipeline knows (set as `start` rejects). */
  side?: 'stt' | 'tts';
  constructor(readonly error: VoiceError) {
    super(`voice provider ${error.code}`);
    this.name = 'VoiceProviderError';
  }
}

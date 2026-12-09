import type { SpeakerLanguage } from '@twring/contracts';

import { PrerecordedTranscriptionError } from './deepgram-prerecorded';
import type { SttHealth, SttLinkId } from './stt-health';

/** A voice note transcriber, as createPrerecordedTranscriber returns it. */
export type TranscribeVoiceNote = (
  audio: Uint8Array,
  contentType: string,
  signal?: AbortSignal,
  keyterms?: readonly string[],
  key?: string,
  language?: SpeakerLanguage,
) => Promise<string>;

export interface PrerecordedFallbackOptions {
  /** Deepgram prerecorded, on whichever key it is given. */
  primary: TranscribeVoiceNote;
  /** Twring's Deepgram key: any other key is a person's own and never falls back. */
  serverKey: string;
  /** DEEPGRAM_BACKUP_API_KEY. */
  backupKey?: string;
  /** Cartesia batch transcription, when STT_FALLBACK=cartesia. */
  cartesia?: TranscribeVoiceNote;
  health?: SttHealth;
  onFailover(from: SttLinkId, to: SttLinkId, reason: string): void;
}

/** A key or account problem on this key: the backup key may still work. */
function keyProblem(error: unknown): boolean {
  if (!(error instanceof PrerecordedTranscriptionError)) return false;
  const status = error.status;
  return status === 401 || status === 402 || status === 403 || status === 429;
}

/** Deepgram itself failed (after its own retry): only another vendor helps. */
function outage(error: unknown): boolean {
  return (
    error instanceof PrerecordedTranscriptionError &&
    (error.code === 'timeout' || error.code === 'provider_failure')
  );
}

function reasonCode(error: unknown): string {
  if (!(error instanceof PrerecordedTranscriptionError)) return 'open_connection_lost';
  if (error.code === 'timeout') return 'open_timeout';
  const status = error.status;
  if (status === 401 || status === 402 || status === 403 || status === 429) return `open_${status}`;
  if (status !== undefined && status >= 500) return 'open_5xx';
  return 'open_connection_lost';
}

/**
 * Voice notes heard in the same order as calls (ADR-056): Deepgram on Twring's key, then on the
 * backup key for a key problem, then Cartesia. A person's own key, an empty note and a cancelled
 * request never fall back. Same signature as the transcriber it wraps.
 */
export function withPrerecordedFallback(options: PrerecordedFallbackOptions): TranscribeVoiceNote {
  const { primary, serverKey, backupKey, cartesia, health } = options;
  return async (audio, contentType, signal, keyterms = [], key = serverKey, language = 'en') => {
    if (key !== serverKey) return primary(audio, contentType, signal, keyterms, key, language);
    let last: Error | undefined;
    let from: SttLinkId | undefined;
    const fail = (id: SttLinkId, error: unknown) => {
      last = error instanceof Error ? error : new PrerecordedTranscriptionError('provider_failure');
      from = id;
      if (keyProblem(error)) health?.markDown(id, 'key', reasonCode(error));
    };
    const deepgramDown = health !== undefined && !health.usable('deepgram');
    if (!deepgramDown) {
      try {
        return await primary(audio, contentType, signal, keyterms, serverKey, language);
      } catch (error) {
        if (signal?.aborted || !(keyProblem(error) || outage(error))) throw error;
        fail('deepgram', error);
      }
    }
    const tryBackup =
      backupKey !== undefined &&
      (last === undefined || keyProblem(last)) &&
      !(health !== undefined && !health.usable('deepgram_backup'));
    if (tryBackup) {
      if (from !== undefined) options.onFailover(from, 'deepgram_backup', reasonCode(last));
      try {
        return await primary(audio, contentType, signal, keyterms, backupKey, language);
      } catch (error) {
        if (signal?.aborted || !(keyProblem(error) || outage(error))) throw error;
        fail('deepgram_backup', error);
      }
    }
    if (cartesia === undefined) {
      if (last !== undefined) throw last;
      // Every Deepgram key is down for now: try the server key anyway.
      return primary(audio, contentType, signal, keyterms, serverKey, language);
    }
    if (from !== undefined) options.onFailover(from, 'cartesia', reasonCode(last));
    return cartesia(audio, contentType, signal, [], undefined, language);
  };
}

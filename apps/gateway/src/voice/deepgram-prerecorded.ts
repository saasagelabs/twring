import type { SpeakerLanguage } from '@twring/contracts';
import { z } from 'zod';

const responseSchema = z.object({
  results: z.object({
    channels: z.array(
      z.object({
        alternatives: z.array(
          z.object({
            transcript: z.string(),
            /** How sure Deepgram is, 0 to 1. Missing reads as sure. */
            confidence: z.number().optional().catch(undefined),
          }),
        ),
      }),
    ),
  }),
});

export class PrerecordedTranscriptionError extends Error {
  constructor(
    readonly code: 'timeout' | 'provider_failure' | 'empty',
    /** The provider's HTTP status, when it answered with one. */
    readonly status?: number,
  ) {
    super(code);
    this.name = 'PrerecordedTranscriptionError';
  }
}

import { isKeyRefusal } from './key-refusal';

export { isKeyRefusal };

/** A brief provider failure (5xx, a dropped connection) is retried once after this long. */
export const TRANSCRIBE_RETRY_MS = 500;

/**
 * Someone who speaks another language than the chosen one (English until they choose) is heard as
 * nothing, or as a few wrong words the model is unsure of. Below this confidence the note is heard
 * again in `SECOND_HEARINGS`. Measured 2 Jan 2027 on synthetic speech: the right language scored 0.94 or
 * more, a wrong one 0.00 to 1.00 and mostly under 0.93.
 */
export const SURE_CONFIDENCE = 0.95;
/** A second hearing counts only from here: a wrong model scores under it, and an agent acts on words. */
export const SECOND_HEARING_CONFIDENCE = 0.9;
/** Many languages at once, and Tamil, which `multi` does not know. */
const SECOND_HEARINGS = ['multi', 'ta'] as const;
const FIRST_TIMEOUT_MS = 30_000;
/** Short: the phone stops waiting at 45 s, and the first hearing may have used 30. */
const SECOND_TIMEOUT_MS = 10_000;

/** A second hearing was needed. Never the words. */
export interface HeardAgain {
  /** The language the note was first heard in. */
  first: SpeakerLanguage;
  /** Whether the first hearing had any words. */
  firstEmpty: boolean;
  /** The hearing that was used; `first` when none was better. */
  used: 'first' | (typeof SECOND_HEARINGS)[number];
}

interface Hearing {
  transcript: string;
  confidence: number;
}

export function createPrerecordedTranscriber(
  apiKey: string,
  doFetch: typeof fetch = fetch,
  retryMs = TRANSCRIBE_RETRY_MS,
  /** The provider refused the word list (a 4xx): the note went again without it. */
  onKeytermsRefused?: (status: number) => void,
  onHeardAgain?: (result: HeardAgain) => void,
) {
  const listen = async (
    audio: Uint8Array,
    contentType: string,
    signal: AbortSignal | undefined,
    keyterms: readonly string[],
    key: string,
    language: SpeakerLanguage | 'multi',
    timeoutMs: number,
  ): Promise<Hearing> => {
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    if (signal?.aborted) controller.abort();
    try {
      // nova-3 hears every speaker language (ADR-036); English is sent exactly as before.
      const query = new URLSearchParams({
        model: 'nova-3',
        smart_format: 'true',
        language,
        // Keep voice notes out of Deepgram's Model Improvement Program (no model training).
        mip_opt_out: 'true',
      });
      for (const term of keyterms) query.append('keyterm', term);
      const response = await doFetch(`https://api.deepgram.com/v1/listen?${query.toString()}`, {
        method: 'POST',
        headers: { Authorization: `Token ${key}`, 'Content-Type': contentType },
        body: Buffer.from(audio),
        signal: controller.signal,
      });
      if (!response.ok)
        throw new PrerecordedTranscriptionError('provider_failure', response.status);
      const parsed = responseSchema.safeParse(await response.json());
      if (!parsed.success) throw new PrerecordedTranscriptionError('provider_failure');
      const best = parsed.data.results.channels[0]?.alternatives[0];
      const transcript = best?.transcript.trim() ?? '';
      return { transcript, confidence: transcript ? (best?.confidence ?? 1) : 0 };
    } catch (error) {
      if (error instanceof PrerecordedTranscriptionError) throw error;
      throw new PrerecordedTranscriptionError(timedOut ? 'timeout' : 'provider_failure');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  };
  const attempt: TranscribeAttempt = async (
    audio,
    contentType,
    signal,
    keyterms,
    key,
    language,
  ) => {
    const first = await listen(
      audio,
      contentType,
      signal,
      keyterms,
      key,
      language,
      FIRST_TIMEOUT_MS,
    );
    if (first.confidence >= SURE_CONFIDENCE) return first.transcript;
    // A hearing that fails only loses the second chance, never what was heard first.
    const again = await Promise.all(
      SECOND_HEARINGS.filter((other) => other !== language).map(async (other) => ({
        used: other,
        ...(await listen(audio, contentType, signal, [], key, other, SECOND_TIMEOUT_MS).catch(
          (): Hearing => ({ transcript: '', confidence: 0 }),
        )),
      })),
    );
    let best: Hearing & { used: HeardAgain['used'] } = { used: 'first', ...first };
    for (const hearing of again)
      if (hearing.confidence >= SECOND_HEARING_CONFIDENCE && hearing.confidence > best.confidence)
        best = hearing;
    onHeardAgain?.({ first: language, firstEmpty: !first.transcript, used: best.used });
    if (!best.transcript) throw new PrerecordedTranscriptionError('empty');
    return best.transcript;
  };
  return withTranscribeRetry(attempt, apiKey, retryMs, onKeytermsRefused);
}

/** One transcription attempt: no retry inside. */
export type TranscribeAttempt = (
  audio: Uint8Array,
  contentType: string,
  signal: AbortSignal | undefined,
  keyterms: readonly string[],
  key: string,
  language: SpeakerLanguage,
) => Promise<string>;

/**
 * The voice note retry policy, whichever provider hears the note: a refused key is final; a
 * refused word list goes again at once without it; a provider failure goes again once.
 */
export function withTranscribeRetry(
  attempt: TranscribeAttempt,
  apiKey: string,
  retryMs = TRANSCRIBE_RETRY_MS,
  onKeytermsRefused?: (status: number) => void,
) {
  return async function transcribeVoiceNote(
    audio: Uint8Array,
    contentType: string,
    signal?: AbortSignal,
    /** Words to listen for (the agent's list and names), as on its calls. */
    keyterms: readonly string[] = [],
    /** This note's key (a person's own); the server key when absent. */
    key: string = apiKey,
    /** The language the person speaks (ADR-036). */
    language: SpeakerLanguage = 'en',
  ): Promise<string> {
    try {
      return await attempt(audio, contentType, signal, keyterms, key, language);
    } catch (error) {
      // A refused key (401/403) is final: going again would only be refused again.
      if (error instanceof PrerecordedTranscriptionError && isKeyRefusal(error.status)) throw error;
      // A word list the provider refuses must never cost the note: go again at once without it.
      if (
        keyterms.length > 0 &&
        error instanceof PrerecordedTranscriptionError &&
        error.status !== undefined &&
        error.status >= 400 &&
        error.status < 500 &&
        !signal?.aborted
      ) {
        onKeytermsRefused?.(error.status);
        return transcribeVoiceNote(audio, contentType, signal, [], key, language);
      }
      // Only a provider failure is retried: an empty note stays empty, and a 30 s timeout has
      // already used the owner's patience.
      const retryable =
        error instanceof PrerecordedTranscriptionError && error.code === 'provider_failure';
      if (!retryable || signal?.aborted) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryMs));
      if (signal?.aborted) throw error;
      return attempt(audio, contentType, signal, keyterms, key, language);
    }
  };
}

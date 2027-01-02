import type { SpeakerLanguage } from '@twring/contracts';
import { z } from 'zod';

import {
  chooseHearing,
  needsSecondHearing,
  NOT_HEARD,
  type Hearing,
  type HearingName,
} from './note-hearings';

const responseSchema = z.object({
  /** How long the recording is, in seconds. */
  metadata: z.object({ duration: z.number() }).optional().catch(undefined),
  results: z.object({
    channels: z.array(
      z.object({
        alternatives: z.array(
          z.object({
            transcript: z.string(),
            /** How sure Deepgram is, 0 to 1. Missing reads as sure. */
            confidence: z.number().optional().catch(undefined),
            /** With `language=multi`: the languages it heard. */
            languages: z.array(z.string()).optional().catch(undefined),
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

const FIRST_TIMEOUT_MS = 30_000;
/** Short: the phone stops waiting at 45 s, and the first hearing may have used 30. */
const SECOND_TIMEOUT_MS = 10_000;

/** A second hearing was needed. Numbers and codes only, never the words. */
export interface HeardAgain {
  /** The language the note was first heard in. */
  first: SpeakerLanguage;
  /** Whether the first hearing had any words. */
  firstEmpty: boolean;
  /** The hearing that was used; `first` when none was better. */
  used: HearingName;
  /** How sure each hearing was, 0 to 1. */
  confidence: Partial<Record<HearingName, number>>;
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
      return {
        transcript,
        confidence: transcript ? (best?.confidence ?? 1) : 0,
        languages: best?.languages ?? [],
        seconds: parsed.data.metadata?.duration ?? 0,
      };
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
    if (!needsSecondHearing(first)) return first.transcript;
    // A hearing that fails only loses the second chance, never what was heard first.
    // Many languages at once, and Tamil, which `multi` often does not know.
    const again = (other: 'multi' | 'ta'): Promise<Hearing> =>
      other === language
        ? Promise.resolve(NOT_HEARD)
        : listen(audio, contentType, signal, [], key, other, SECOND_TIMEOUT_MS).catch(
            () => NOT_HEARD,
          );
    const [multi, ta] = await Promise.all([again('multi'), again('ta')]);
    const hearings = { first, multi, ta };
    const used = chooseHearing(language, hearings);
    onHeardAgain?.({
      first: language,
      firstEmpty: !first.transcript,
      used,
      confidence: {
        first: first.confidence,
        multi: multi.confidence,
        ...(language !== 'ta' && { ta: ta.confidence }),
      },
    });
    const { transcript } = hearings[used];
    if (!transcript) throw new PrerecordedTranscriptionError('empty');
    return transcript;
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

import type { SpeakerLanguage } from '@twring/contracts';
import { z } from 'zod';

import { CARTESIA_API_VERSION } from './cartesia-tts';
import {
  PrerecordedTranscriptionError,
  TRANSCRIBE_RETRY_MS,
  withTranscribeRetry,
} from './deepgram-prerecorded';

/**
 * Cartesia batch STT (`POST /stt`) supports only ink-whisper, not ink-2
 * (https://docs.cartesia.ai/use-the-api/stt/compare-endpoints), so voice notes keep ink-whisper
 * while calls hear on ink-2 (ADR-056).
 */
export const CARTESIA_BATCH_STT_MODEL = 'ink-whisper';
const responseSchema = z.object({ text: z.string().max(200_000) });
const TIMEOUT_MS = 30_000;

/** The file extension Cartesia reads the format from, by content type. */
function extensionFor(contentType: string): string {
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  const known: Record<string, string> = {
    'audio/mp4': 'm4a',
    'audio/m4a': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'audio/webm': 'webm',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/flac': 'flac',
  };
  return known[type] ?? 'bin';
}

/**
 * Cartesia batch transcription (`POST /stt`, CARTESIA_BATCH_STT_MODEL), the last fallback for voice notes
 * (ADR-056). The language is always sent: the docs warn a missing one may translate. Keyterms are
 * not supported by ink-whisper, so none are sent.
 */
export function createCartesiaTranscriber(
  apiKey: string,
  doFetch: typeof fetch = fetch,
  retryMs = TRANSCRIBE_RETRY_MS,
) {
  return withTranscribeRetry(
    async (
      audio: Uint8Array,
      contentType: string,
      signal: AbortSignal | undefined,
      _keyterms: readonly string[],
      key: string,
      language: SpeakerLanguage,
    ): Promise<string> => {
      const controller = new AbortController();
      let timedOut = false;
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, TIMEOUT_MS);
      try {
        const form = new FormData();
        form.append(
          'file',
          new Blob([Buffer.from(audio)], { type: contentType }),
          `note.${extensionFor(contentType)}`,
        );
        form.append('model', CARTESIA_BATCH_STT_MODEL);
        form.append('language', language);
        const response = await doFetch('https://api.cartesia.ai/stt', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Cartesia-Version': CARTESIA_API_VERSION },
          body: form,
          redirect: 'error',
          signal: controller.signal,
        });
        if (!response.ok)
          throw new PrerecordedTranscriptionError('provider_failure', response.status);
        const parsed = responseSchema.safeParse(await response.json());
        if (!parsed.success) throw new PrerecordedTranscriptionError('provider_failure');
        const transcript = parsed.data.text.trim();
        if (!transcript) throw new PrerecordedTranscriptionError('empty');
        return transcript;
      } catch (error) {
        if (error instanceof PrerecordedTranscriptionError) throw error;
        throw new PrerecordedTranscriptionError(timedOut ? 'timeout' : 'provider_failure');
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
    },
    apiKey,
    retryMs,
  );
}

import type { AccountKeyterms, DeepgramConfig } from '@twring/config/gateway';

import { cartesiaHears, createCartesiaStt, type CartesiaSttOptions } from './cartesia-stt';
import { createDeepgramStt, type DeepgramSttOptions } from './deepgram-stt';
import { createFailoverStt, type SttLink } from './failover-stt';
import type { ResolvedSpeech } from './speech-resolver';
import type { SttHealth, SttLinkId } from './stt-health';
import type { SttProvider, VoiceError } from './types';
import { createXaiStt, type XaiSttOptions } from './xai-stt';

export interface CallSttOptions {
  deepgram: Pick<
    DeepgramConfig,
    'apiKey' | 'sttModel' | 'sttLanguageHints' | 'sttEotThreshold' | 'sttEotTimeoutMs'
  >;
  /** XAI_STT_* settings, used only when a person listens on their own xAI key. */
  xai: { endpointingMs: number; smartTurn?: number; smartTurnTimeoutMs?: number };
  /** Merges an agent's terms with the server's; both providers get the same list. */
  keyterms: (
    agentTerms: readonly string[],
    agentName?: string,
    account?: AccountKeyterms,
  ) => string[];
  /** Hearing's fallback chain (ADR-056); absent means Deepgram alone, as before. */
  fallback?: SttFallback;
  createDeepgram?: (options: DeepgramSttOptions) => SttProvider;
  createXai?: (options: XaiSttOptions) => SttProvider;
  createCartesia?: (options: CartesiaSttOptions) => SttProvider;
}

export interface SttFallbackLogger {
  warn(fields: Record<string, unknown>, message?: string): void;
  error(fields: Record<string, unknown>, message?: string): void;
}

export interface SttFallback {
  /** DEEPGRAM_BACKUP_API_KEY: only Twring's own key ever moves to it. */
  deepgramBackupApiKey?: string;
  /** The server's Cartesia key, when STT_FALLBACK=cartesia. */
  cartesia?: { apiKey: string };
  /** Shared by every call on Twring's keys. */
  health: SttHealth;
  logger: SttFallbackLogger;
}

/** Deepgram Flux model that hears the non-English languages (ADR-036). */
export const MULTILINGUAL_STT_MODEL = 'flux-general-multi';

/** A call's STT: the resolved listening provider, xAI only on the person's own xAI key. */
export function createCallStt(
  options: CallSttOptions,
): (
  agentTerms: readonly string[],
  agentName?: string,
  speech?: ResolvedSpeech,
  account?: AccountKeyterms,
) => SttProvider {
  const deepgram = options.createDeepgram ?? createDeepgramStt;
  const xai = options.createXai ?? createXaiStt;
  const cartesia = options.createCartesia ?? createCartesiaStt;
  return (agentTerms, agentName, speech, account) => {
    const keyterms = options.keyterms(agentTerms, agentName, account);
    const listening = speech?.xai === undefined ? 'deepgram' : (speech.listening ?? 'deepgram');
    switch (listening) {
      case 'xai':
        return xai({
          apiKey: speech!.xai!.apiKey,
          keyterms,
          endpointingMs: options.xai.endpointingMs,
          ...(speech?.language !== undefined && { language: speech.language }),
          ...(options.xai.smartTurn !== undefined && { smartTurn: options.xai.smartTurn }),
          ...(options.xai.smartTurnTimeoutMs !== undefined && {
            smartTurnTimeoutMs: options.xai.smartTurnTimeoutMs,
          }),
        });
      case 'deepgram': {
        const config = options.deepgram;
        // A non-English speaker is heard by the multilingual model with their language as the
        // hint (ADR-036); English keeps the configured model and hints exactly.
        const language = speech?.language;
        const ownKey = speech?.deepgram?.source === 'own';
        const deepgramOn = (apiKey: string) =>
          deepgram({
            apiKey,
            model: language === undefined ? config.sttModel : MULTILINGUAL_STT_MODEL,
            languageHints: language === undefined ? config.sttLanguageHints : [language],
            keyterms,
            ...(config.sttEotThreshold !== undefined && { eotThreshold: config.sttEotThreshold }),
            ...(config.sttEotTimeoutMs !== undefined && { eotTimeoutMs: config.sttEotTimeoutMs }),
          });
        const primary = deepgramOn(speech?.deepgram?.apiKey ?? config.apiKey);
        const fallback = options.fallback;
        if (fallback === undefined) return primary;
        const links: SttLink[] = [{ id: 'deepgram', vendor: 'deepgram', provider: primary }];
        // A person's own key never moves to Twring's backup Deepgram key (ADR-037, ADR-056).
        if (!ownKey && fallback.deepgramBackupApiKey !== undefined)
          links.push({
            id: 'deepgram_backup',
            vendor: 'deepgram',
            provider: deepgramOn(fallback.deepgramBackupApiKey),
          });
        const cartesiaKey =
          ownKey && speech?.cartesia?.source === 'own'
            ? speech.cartesia.apiKey
            : fallback.cartesia?.apiKey;
        // ink-2 hears five of Twring's languages; for the others the chain ends at Deepgram, as
        // a fallback that mishears is worse than none.
        if (cartesiaKey !== undefined && cartesiaHears(language))
          links.push({
            id: 'cartesia',
            vendor: 'cartesia',
            provider: cartesia({ apiKey: cartesiaKey }),
          });
        if (links.length === 1) return primary;
        return createFailoverStt(links, {
          ...(ownKey
            ? { failsOver: (error: VoiceError) => error.code !== 'auth_failed' }
            : { health: fallback.health }),
          onFailover: (from: SttLinkId, to: SttLinkId, reason: string) =>
            fallback.logger.warn(
              {
                event: 'stt_failover',
                scope: 'call',
                from,
                to,
                reason_code: reason,
                own_key: ownKey,
              },
              'hearing provider failover',
            ),
          onAllFailed: (tried) =>
            fallback.logger.error(
              { event: 'stt_all_failed', scope: 'call', tried, own_key: ownKey },
              'no hearing provider could be opened',
            ),
        });
      }
      default: {
        const never: never = listening;
        return never;
      }
    }
  };
}

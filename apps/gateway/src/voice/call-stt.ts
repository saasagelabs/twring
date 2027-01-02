import type { AccountKeyterms, DeepgramConfig } from '@twring/config/gateway';
import type { SpeakerLanguage, SwitchLanguage } from '@twring/contracts';

import {
  CARTESIA_PREVIEW_STT_MODEL,
  cartesiaHears,
  createCartesiaStt,
  type CartesiaSttOptions,
} from './cartesia-stt';
import {
  createDetectingStt,
  type LanguageDetectGate,
  type LanguageDetectLogger,
} from './detecting-stt';
import { createDeepgramStt, type DeepgramSttOptions } from './deepgram-stt';
import { createFailoverStt, type SttLink } from './failover-stt';
import type { Scheduler } from '../calls/scheduler';
import type { ResolvedSpeech } from './speech-resolver';
import type { SttHealth, SttLinkId } from './stt-health';
import type { SttProvider, VoiceError } from './types';
import { createXaiStt, type XaiSttOptions } from './xai-stt';

export interface CallSttOptions {
  deepgram: Pick<
    DeepgramConfig,
    | 'apiKey'
    | 'sttModel'
    | 'sttLanguageHints'
    | 'sttEotThreshold'
    | 'sttEagerEotThreshold'
    | 'sttEotTimeoutMs'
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
  /**
   * The Indonesian trial's hearing (ADR-059), set only while the trial is on: which service hears
   * Indonesian first, and the server's Cartesia key (ink-preview), whatever STT_FALLBACK says.
   */
  indonesian?: { first: 'cartesia' | 'deepgram'; cartesia?: { apiKey: string } };
  /**
   * LANGUAGE_DETECT (ADR-068); absent means no second listener is ever built. `live` lets it switch
   * the call (ADR-069).
   */
  detect?: {
    gate: LanguageDetectGate;
    scheduler: Scheduler;
    logger: LanguageDetectLogger;
    live?: boolean;
    /** What a live call may switch to; Tamil alone when absent. */
    languages?: readonly SwitchLanguage[];
  };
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
/**
 * Deepgram Flux model that hears Indonesian (ADR-059); the `flux-general-multi` alias refuses the
 * `id` hint.
 */
export const INDONESIAN_STT_MODEL = 'flux-general-multi-v1.5';
/** Deepgram Flux model that names the language of each word (ADR-068). */
export const LANGUAGE_DETECT_STT_MODEL = 'flux-general-multi-v1.5';
/**
 * Its end-of-turn confidence on a live server, and in a call that switched (ADR-069): at the English
 * setting of 0.85 Tamil turns ended 1.0 to 2.2 s after the speech, at 0.7 in 0.5 to 0.9 s.
 */
export const LIVE_EOT_THRESHOLD = 0.7;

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
  const sttFor: ReturnType<typeof createCallStt> = (agentTerms, agentName, speech, account) => {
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
        const indonesian = language === 'id';
        // Tamil callers mix in English, and a call that switched by itself may go back (ADR-069).
        const tamil = language === 'ta';
        const switchedTo = speech?.detectLanguage === true ? language : undefined;
        // Hindi callers do the same: with Hindi alone as the hint, English comes out in Hindi letters.
        const withEnglish = tamil || language === 'hi' || switchedTo !== undefined;
        const model = indonesian
          ? INDONESIAN_STT_MODEL
          : tamil
            ? LANGUAGE_DETECT_STT_MODEL
            : MULTILINGUAL_STT_MODEL;
        const eotThreshold =
          tamil || switchedTo !== undefined ? LIVE_EOT_THRESHOLD : config.sttEotThreshold;
        const deepgramOn = (apiKey: string) =>
          deepgram({
            apiKey,
            model: language === undefined ? config.sttModel : model,
            ...((indonesian || tamil) && { name: `deepgram-${model}` }),
            languageHints:
              language === undefined
                ? config.sttLanguageHints
                : withEnglish
                  ? ['en', language]
                  : [language],
            keyterms,
            ...(eotThreshold !== undefined && { eotThreshold }),
            // Measured on the English model only (ADR-080).
            ...(config.sttEagerEotThreshold !== undefined &&
              language === undefined &&
              config.sttModel.endsWith('-en') && {
                eagerEotThreshold: config.sttEagerEotThreshold,
              }),
            ...(config.sttEotTimeoutMs !== undefined && { eotTimeoutMs: config.sttEotTimeoutMs }),
          });
        const primary = deepgramOn(speech?.deepgram?.apiKey ?? config.apiKey);
        const fallback = options.fallback;
        const detect = options.detect;
        /** Adds the second listener for a person who chose no language, or English (ADR-068). */
        const listeningAlong = (hearing: SttProvider): SttProvider =>
          detect === undefined ||
          speech?.detectLanguage !== true ||
          speech.deepgram?.source !== 'twring' ||
          language !== undefined ||
          // Its answers are compared with an English model's.
          !config.sttModel.endsWith('-en')
            ? hearing
            : createDetectingStt({
                ...detect,
                english: hearing,
                detector: deepgram({
                  apiKey: speech.deepgram.apiKey,
                  model: LANGUAGE_DETECT_STT_MODEL,
                  name: `deepgram-${LANGUAGE_DETECT_STT_MODEL}`,
                  keyterms,
                  ...(detect.live === true
                    ? { eotThreshold: LIVE_EOT_THRESHOLD }
                    : config.sttEotThreshold !== undefined && {
                        eotThreshold: config.sttEotThreshold,
                      }),
                  ...(config.sttEotTimeoutMs !== undefined && {
                    eotTimeoutMs: config.sttEotTimeoutMs,
                  }),
                }),
                onMainKey: () => fallback?.health.isDown('deepgram') !== true,
                ...(detect.live === true && {
                  hearingIn: (to: SpeakerLanguage) =>
                    sttFor(agentTerms, agentName, { ...speech, language: to }, account),
                }),
              });
        if (fallback === undefined) return listeningAlong(primary);
        // Indonesian has its own health links: a v1.5 or id-hint refusal must not take every
        // other caller's Deepgram link down (ADR-059). So does a call that switched to Tamil.
        const links: SttLink[] = [
          {
            id: indonesian ? 'deepgram_id' : tamil ? 'deepgram_v15' : 'deepgram',
            vendor: 'deepgram',
            provider: primary,
          },
        ];
        // A person's own key never moves to Twring's backup Deepgram key (ADR-037, ADR-056).
        if (!ownKey && fallback.deepgramBackupApiKey !== undefined)
          links.push({
            id: indonesian
              ? 'deepgram_id_backup'
              : tamil
                ? 'deepgram_v15_backup'
                : 'deepgram_backup',
            vendor: 'deepgram',
            provider: deepgramOn(fallback.deepgramBackupApiKey),
          });
        const serverCartesia = indonesian
          ? (options.indonesian?.cartesia ?? fallback.cartesia)
          : fallback.cartesia;
        const cartesiaKey =
          ownKey && speech?.cartesia?.source === 'own'
            ? speech.cartesia.apiKey
            : serverCartesia?.apiKey;
        // ink-2 hears five of Twring's languages; for the others the chain ends at Deepgram, as
        // a fallback that mishears is worse than none. Indonesian is heard by ink-preview, first
        // when TRIAL_ID_STT=cartesia, except on the person's own Deepgram key: Twring's Cartesia
        // key never takes over their hearing unasked, only an outage moves it (ADR-056, ADR-059).
        if (cartesiaKey !== undefined && indonesian && options.indonesian !== undefined) {
          const link: SttLink = {
            id: 'cartesia_preview',
            vendor: 'cartesia',
            provider: cartesia({
              apiKey: cartesiaKey,
              model: CARTESIA_PREVIEW_STT_MODEL,
              languageHint: 'id',
              keyterms,
            }),
          };
          if (options.indonesian.first === 'cartesia' && !ownKey) links.unshift(link);
          else links.push(link);
        } else if (cartesiaKey !== undefined && cartesiaHears(language))
          links.push({
            id: 'cartesia',
            vendor: 'cartesia',
            provider: cartesia({ apiKey: cartesiaKey, keyterms }),
          });
        if (links.length === 1) return listeningAlong(links[0]!.provider);
        const chain = createFailoverStt(links, {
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
        return listeningAlong(chain);
      }
      default: {
        const never: never = listening;
        return never;
      }
    }
  };
  return sttFor;
}

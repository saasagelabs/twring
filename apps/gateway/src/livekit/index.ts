import { dispose } from '@livekit/rtc-node';

import type { GatewayEnv } from '@twring/config/gateway';

import { CallRegistry, type CallRegistryOptions } from '../calls/registry';
import type { CallLogger } from '../calls/runtime';

import type { RoomService } from './rooms';
import { LiveKitRtcTransport } from './rtc-transport';
import { callAudioFor, type CallAudioSource } from './select-audio';
import { isLiveKitCloud, loadVoiceIsolation, type VoiceIsolationProvider } from './voice-isolation';

export type { CallAudioSource } from './select-audio';

/** Isolation takes about 5% of a core a call. */
const DEFAULT_MAX_ISOLATED_CALLS = 4;

export interface LiveKitCalls {
  registry: CallRegistry;
  /** The server's own LiveKit, for /health/ready; absent with Twring-run audio. */
  rooms?: RoomService;
}

/** Assembles the production call stack on LiveKit. Everything LiveKit-specific enters here. */
export function createLiveKitCalls(
  source: CallAudioSource,
  options: {
    env: CallRegistryOptions['env'] & Pick<GatewayEnv, 'VOICE_ISOLATION_MAX_CALLS'>;
  } & Pick<
    CallRegistryOptions,
    | 'scheduler'
    | 'logger'
    | 'voice'
    | 'createAgent'
    | 'ttsForVoice'
    | 'sttForKeyterms'
    | 'speaksServerXai'
    | 'history'
    | 'onCallFinished'
    | 'onRoomUsage'
    | 'onCallOver'
    | 'speechDetector'
  >,
): LiveKitCalls {
  const { audio, rooms } = callAudioFor(source);
  const isolation = voiceIsolationFor(source, options);
  const registry = new CallRegistry({
    ...options,
    audio,
    transports: (params) => new LiveKitRtcTransport(params, isolation()),
  });
  return { registry, ...(rooms && { rooms }) };
}

/**
 * Voice isolation (ADR-067), loaded in the background like the speech gate: calls placed before it
 * loads run without it. Only on hosted Twring's own LiveKit Cloud.
 */
function voiceIsolationFor(
  source: CallAudioSource,
  {
    env,
    logger,
  }: {
    env: Pick<GatewayEnv, 'VOICE_ISOLATION' | 'VOICE_ISOLATION_MAX_CALLS'>;
    logger: CallLogger;
  },
): () => VoiceIsolationProvider | undefined {
  let provider: VoiceIsolationProvider | undefined;
  if (env.VOICE_ISOLATION === undefined || env.VOICE_ISOLATION === 'off') return () => undefined;
  if (source.kind !== 'own' || source.selfhost || !isLiveKitCloud(source.config.url)) {
    logger.warn(
      { event: 'isolation_off', reason: 'not_cloud' },
      'voice isolation needs LiveKit Cloud',
    );
    return () => undefined;
  }
  void loadVoiceIsolation({
    maxCalls: env.VOICE_ISOLATION_MAX_CALLS ?? DEFAULT_MAX_ISOLATED_CALLS,
    logger,
  }).then((loaded) => {
    provider = loaded;
  });
  return () => provider;
}

/** Releases the native WebRTC runtime. Call once, after every call has ended. */
export async function disposeLiveKit(): Promise<void> {
  await dispose();
}

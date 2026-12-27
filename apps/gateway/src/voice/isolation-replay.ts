import { FRAME_MS } from '../audio/pcm';
import type { AudioRoute } from '@twring/contracts';

import { DuckDetector } from './duck';
import { VoiceIsolation, type IsolationEvent, type IsolationSummary } from './isolation';

/**
 * Drives `VoiceIsolation` from recorded levels, without audio (scripts/isolation-replay.ts and
 * isolation.replay.test.ts; never part of a call). The recordings are synthetic voices sent through
 * a real LiveKit room twice, plain and isolated.
 */

/** One clip: per 20 ms frame, levels in dBFS and the speech model's probability on plain audio. */
export interface Envelope {
  name: string;
  plainRms: number[];
  plainPeak: number[];
  cleanRms: number[];
  speech: number[];
}

/** An envelope as strings: levels in two base-36 digits (0.1 dB steps), probability in one. */
export type PackedEnvelope = Record<keyof Omit<Envelope, 'name'>, string>;

const packLevels = (levels: readonly number[]) =>
  levels
    .map((db) =>
      Math.round(-db * 10 + 0)
        .toString(36)
        .padStart(2, '0'),
    )
    .join('');
const unpackLevels = (packed: string) =>
  (packed.match(/../g) ?? []).map((pair) => -parseInt(pair, 36) / 10);

export function packEnvelope(clip: Envelope): PackedEnvelope {
  return {
    plainRms: packLevels(clip.plainRms),
    plainPeak: packLevels(clip.plainPeak),
    cleanRms: packLevels(clip.cleanRms),
    speech: clip.speech.map((p) => Math.round(p * 35).toString(36)).join(''),
  };
}

export function unpackEnvelope(name: string, packed: PackedEnvelope): Envelope {
  return {
    name,
    plainRms: unpackLevels(packed.plainRms),
    plainPeak: unpackLevels(packed.plainPeak),
    cleanRms: unpackLevels(packed.cleanRms),
    speech: [...packed.speech].map((digit) => parseInt(digit, 36) / 35),
  };
}

/** A 16 kHz frame with this RMS level. */
export function frameAt(dbfs: number): Int16Array {
  return new Int16Array(320).fill(Math.round(32_768 * 10 ** (dbfs / 20)));
}

export interface ReplayResult {
  events: (IsolationEvent & { at: number })[];
  summary: IsolationSummary;
}

/** One clip through the controller at 20 ms, on one route. `agentSpeaking`: over the agent's voice. */
export function replayEnvelope(
  clip: Envelope,
  route: AudioRoute,
  options: { agentSpeaking?: boolean } = {},
): ReplayResult {
  const events: ReplayResult['events'] = [];
  const duck = new DuckDetector();
  let now = 0;
  const isolation = new VoiceIsolation({
    mode: 'on',
    startedAt: 0,
    route,
    onEvent: (event) => events.push({ ...event, at: now }),
  });
  const frames = Math.min(clip.plainRms.length, clip.cleanRms.length);
  for (let i = 0; i < frames; i += 1) {
    now = i * FRAME_MS;
    if (options.agentSpeaking === true) duck.agentFrame(now);
    duck.callerFrame(now, clip.plainPeak[i]!);
    isolation.plainFrame(now, frameAt(clip.plainRms[i]!), {
      overEchoBar: duck.lastFrameLoud(),
      callerActive: duck.callerActive(),
      speechProb: clip.speech[i],
      agentAudible: duck.agentAudible(now),
    });
    isolation.cleanFrame(now, frameAt(clip.cleanRms[i]!));
  }
  return { events, summary: isolation.summary(now) };
}

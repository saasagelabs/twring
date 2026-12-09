import { failoverName } from './failover-tts';
import { SttBacklog } from './stt-backlog';
import type { SttFailureClass, SttHealth, SttLinkId } from './stt-health';
import {
  VoiceProviderError,
  type SttEvent,
  type SttProvider,
  type SttSession,
  type VoiceError,
} from './types';

export interface SttLink {
  id: SttLinkId;
  vendor: 'deepgram' | 'cartesia';
  provider: SttProvider;
}

export interface FailoverSttOptions {
  /**
   * Whether a failure may move the call on; every key problem and outage does when absent. A
   * person's own key keeps its refusals, so the phone can say the key was refused (ADR-037).
   */
  failsOver?(error: VoiceError): boolean;
  /** The call moved to the next link; `reason` is a code, never text. */
  onFailover(from: SttLinkId, to: SttLinkId, reason: string): void;
  /** No link could be opened; the pipeline retries the chain, then ends the call. */
  onAllFailed?(tried: readonly SttLinkId[]): void;
  /** Shared health of Twring's keys; absent for a person's own key. */
  health?: SttHealth;
}

/**
 * Recoverable session drops in a row with no finished turn, after which the link counts as an
 * outage (the same as failover-tts, and pipecat marking a service unusable).
 */
export const MAX_LINK_DROPS = 3;

/** Audio of an unfinished turn replayed to the next link after a mid-turn move. */
export const REPLAY_SAMPLES = 16_000 * 1.5;

/** What a failure says about the link: its key or account, the vendor, or nothing (stay). */
export function classifySttFailure(
  error: VoiceError,
  phase: 'open' | 'session',
): SttFailureClass | 'stay' {
  if (error.providerStatus === 402 || error.providerStatus === 429) return 'key';
  switch (error.code) {
    case 'auth_failed':
      return 'key';
    case 'connection_lost':
    case 'protocol_error':
    case 'provider_error':
      if (phase === 'open') return 'outage';
      return error.providerStatus !== undefined && error.providerStatus >= 500 ? 'outage' : 'stay';
    default: {
      const never: never = error.code;
      return never;
    }
  }
}

/** The logged reason for a move: a fixed code, never provider text. */
export function sttReasonCode(error: VoiceError, phase: 'open' | 'session', drops = false): string {
  if (drops) return 'session_drops';
  const status = error.providerStatus;
  if (phase === 'open') {
    if (status === 401 || status === 402 || status === 403 || status === 429)
      return `open_${status}`;
    if (status !== undefined && status >= 500) return 'open_5xx';
    if (error.code === 'auth_failed') return 'open_401';
    return 'open_connection_lost';
  }
  if (status === 402 || status === 429) return `session_${status}`;
  if (error.code === 'auth_failed') return 'session_auth_failed';
  return 'session_drops';
}

/**
 * One call's hearing over an ordered chain of links (ADR-056), modelled on livekit/agents
 * `stt/fallback_adapter.py` and pipecat `service_switcher.py`:
 *
 * - A key problem (401, 402, 403, 429) moves to the next link, the backup Deepgram key included.
 *   An outage (no connection, 5xx, or MAX_LINK_DROPS drops with no finished turn) moves to the
 *   next link of another vendor. One dropped session is reopened on the same link, as before.
 * - At open, the next link is opened at once. Mid-call, the error is re-emitted as a recoverable
 *   lost connection, so the pipeline reconnects and this open() returns the next link.
 * - A call never moves back to an earlier link.
 */
export function createFailoverStt(
  links: readonly SttLink[],
  options: FailoverSttOptions,
): SttProvider {
  if (links.length === 0) throw new Error('createFailoverStt needs a link');
  let active = 0;
  let drops = 0;
  /** Audio of the turn that was unfinished when the call moved, for the next session. */
  let replay: Int16Array[] | undefined;
  const failsOver = (error: VoiceError) => options.failsOver?.(error) ?? true;

  /** The link after `index` for this kind of failure, or undefined when none is left. */
  const nextIndex = (index: number, cls: SttFailureClass): number | undefined => {
    for (let i = index + 1; i < links.length; i += 1) {
      if (cls === 'key' || links[i]!.vendor !== links[index]!.vendor) return i;
    }
    return undefined;
  };

  const probe = (link: SttLink) => async () => {
    const controller = new AbortController();
    const session = await link.provider.open(() => undefined, controller.signal);
    session.sendAudio(new Int16Array(16_000 / 2));
    await session.close();
  };

  /** First link from `from` that health allows; `from` itself when none is (try them all). */
  const firstUsable = (from: number): number => {
    const health = options.health;
    if (health === undefined) return from;
    for (let i = from; i < links.length; i += 1) {
      if (health.usable(links[i]!.id, probe(links[i]!))) return i;
    }
    return from;
  };

  const openLink = async (
    index: number,
    onEvent: (event: SttEvent) => void,
    signal: AbortSignal,
  ): Promise<SttSession> => {
    const link = links[index]!;
    const ring = new SttBacklog(REPLAY_SAMPLES);
    let inTurn = false;
    let moved = false;
    const session = await link.provider.open((event) => {
      if (moved) return;
      switch (event.type) {
        case 'speech_started':
        case 'partial':
          inTurn = true;
          break;
        case 'turn_ended':
          drops = 0;
          inTurn = false;
          ring.clear();
          break;
        case 'speech_discarded':
          inTurn = false;
          ring.clear();
          break;
        case 'error': {
          let cls = classifySttFailure(event.error, 'session');
          let dropped = false;
          if (cls === 'stay' && event.error.recoverable) {
            drops += 1;
            if (drops >= MAX_LINK_DROPS) {
              cls = 'outage';
              dropped = true;
            }
          }
          if (cls === 'stay' || !failsOver(event.error)) break;
          const next = nextIndex(index, cls);
          if (next === undefined) break;
          moved = true;
          active = next;
          drops = 0;
          const reason = sttReasonCode(event.error, 'session', dropped);
          options.health?.markDown(link.id, cls, reason);
          options.onFailover(link.id, links[next]!.id, reason);
          if (inTurn) {
            const held: Int16Array[] = [];
            ring.drain((samples) => held.push(samples.slice()));
            replay = held;
          }
          onEvent({
            type: 'error',
            error: {
              code: 'connection_lost',
              recoverable: true,
              ...(event.error.providerStatus !== undefined && {
                providerStatus: event.error.providerStatus,
              }),
            },
          });
          return;
        }
      }
      onEvent(event);
    }, signal);
    if (signal.aborted) {
      await session.close();
      throw signal.reason;
    }
    const held = replay;
    replay = undefined;
    for (const samples of held ?? []) session.sendAudio(samples);
    return {
      sendAudio(samples) {
        ring.push(samples);
        session.sendAudio(samples);
      },
      ...(session.updateKeyterms !== undefined && {
        updateKeyterms: (keyterms: readonly string[]) => session.updateKeyterms?.(keyterms),
      }),
      close: () => session.close(),
    };
  };

  return {
    get name() {
      const first = links[0]!.provider.name;
      return active === 0 ? first : failoverName(first, links[active]!.provider.name);
    },
    async open(onEvent, signal) {
      if (signal.aborted) throw signal.reason;
      const start = active;
      let index: number | undefined = firstUsable(active);
      active = index;
      const tried: SttLinkId[] = [];
      while (index !== undefined) {
        tried.push(links[index]!.id);
        try {
          return await openLink(index, onEvent, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          const reason: VoiceError =
            error instanceof VoiceProviderError
              ? error.error
              : { code: 'connection_lost', recoverable: true };
          if (!failsOver(reason)) throw error;
          const cls = classifySttFailure(reason, 'open');
          if (cls === 'stay') throw error;
          const code = sttReasonCode(reason, 'open');
          const link = links[index]!;
          options.health?.markDown(link.id, cls, code);
          const next = nextIndex(index, cls);
          if (next === undefined) break;
          options.onFailover(link.id, links[next]!.id, code);
          active = next;
          index = next;
        }
      }
      // Every link failed: the next attempt starts from where this one did.
      active = start;
      options.onAllFailed?.(tried);
      throw new VoiceProviderError({ code: 'connection_lost', recoverable: true });
    },
  };
}

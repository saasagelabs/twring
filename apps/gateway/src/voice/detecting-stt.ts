import type { Scheduler } from '../calls/scheduler';

import { sttReasonCode } from './failover-stt';
import { DECIDER, LanguageDecider, type Decision, type DetectorTurn } from './language-decider';
import { STT_SAMPLE_RATE } from './deepgram-stt';
import { SttBacklog } from './stt-backlog';
import {
  VoiceProviderError,
  type SttCall,
  type SttEvent,
  type SttProvider,
  type SttSession,
  type VoiceError,
} from './types';

/** Calls that may have a second listener at once. */
export const MAX_DETECTING_CALLS = 6;
export const DETECTOR_OPEN_TIMEOUT_MS = 3_000;
/** The listening window: this long, or this many turns long and clear enough to count. */
export const DETECT_WINDOW_MS = 120_000;
export const DETECT_WINDOW_TURNS = 8;
/** Audio kept while the second listener opens. */
const RING_SAMPLES = (STT_SAMPLE_RATE * DETECTOR_OPEN_TIMEOUT_MS) / 1000;
const BREAKER_FAILURES = 3;
const BREAKER_MS = 10 * 60_000;

export interface LanguageDetectLogger {
  info(fields: Record<string, unknown>, message?: string): void;
}

/** The process-wide limits: how many calls listen along, and a pause after failures. */
export class LanguageDetectGate {
  private live = 0;
  private failures: number[] = [];
  private pausedUntil = Number.NEGATIVE_INFINITY;

  constructor(private readonly now: () => number) {}

  /** A place for one call and how to give it back (once), or why there is none. */
  enter(): { leave: () => void } | { refused: 'breaker' | 'cap' } {
    if (this.now() < this.pausedUntil) return { refused: 'breaker' };
    if (this.live >= MAX_DETECTING_CALLS) return { refused: 'cap' };
    this.live += 1;
    let held = true;
    return {
      leave: () => {
        if (held) this.live -= 1;
        held = false;
      },
    };
  }

  /** The second listener failed; a 402 or 429 pauses at once, as the real calls share the key. */
  failed(providerStatus?: number): void {
    const now = this.now();
    this.failures = [...this.failures.filter((at) => now - at < BREAKER_MS), now];
    if (providerStatus !== 402 && providerStatus !== 429 && this.failures.length < BREAKER_FAILURES)
      return;
    this.failures = [];
    this.pausedUntil = now + BREAKER_MS;
  }
}

export interface DetectingSttOptions {
  /** The call's hearing, exactly as without detection. */
  english: SttProvider;
  /** A many-language session with no language hint. */
  detector: SttProvider;
  /** Whether the English chain is on Twring's main Deepgram key now. */
  onMainKey: () => boolean;
  gate: LanguageDetectGate;
  scheduler: Scheduler;
  logger: LanguageDetectLogger;
}

/**
 * Language detection, listen and count only (ADR-068). The pipeline gets the English session's
 * events and nothing else. The second listener is opened once per call, behind the first English
 * session, and whatever happens to it only ends the detection.
 */
export function createDetectingStt(options: DetectingSttOptions): SttProvider {
  const { english, gate, logger } = options;
  let call: SttCall | undefined;
  let tried = false;
  let detection: Detection | undefined;
  return {
    get name() {
      return english.name;
    },
    attachCall(attached) {
      call = attached;
      return { detectAudioMs: () => detection?.audioMs };
    },
    async open(onEvent, signal) {
      let lost = false;
      let along: Detection | undefined;
      const session = await english.open((event) => {
        if (event.type === 'error') lost = true;
        onEvent(event);
        if (event.type === 'error') along?.stop('english_ended');
        else along?.english(event);
      }, signal);
      if (call === undefined || tried || lost || signal.aborted) return session;
      tried = true;
      const place = options.onMainKey() ? gate.enter() : { refused: 'link_down' as const };
      if ('refused' in place) {
        logger.info({
          event: 'lang_detect_off',
          call_id: call.callId,
          reason_code: place.refused,
        });
        return session;
      }
      const listening = new Detection(options, call, place.leave, signal);
      detection = along = listening;
      return {
        sendAudio(samples) {
          session.sendAudio(samples);
          listening.audio(samples);
        },
        ...(session.updateKeyterms !== undefined && {
          updateKeyterms(keyterms: readonly string[]) {
            session.updateKeyterms?.(keyterms);
            listening.keyterms(keyterms);
          },
        }),
        close() {
          listening.stop(lost ? 'english_ended' : 'call_ended');
          return session.close();
        },
      };
    },
  };
}

/** One call's second listener, from its opening to its decision or end. Nothing in it throws. */
class Detection {
  private readonly decider: LanguageDecider;
  private readonly ring = new SttBacklog(RING_SAMPLES);
  private readonly controller = new AbortController();
  private readonly timers = new Set<() => void>();
  /** Finished turns waiting for the English model to catch up. */
  private readonly pending = new Set<DetectorTurn>();
  private readonly startedAt: number;
  private session: SttSession | undefined;
  private newKeyterms: readonly string[] | undefined;
  private samples = 0;
  private turns = 0;
  private counted = 0;
  private done = false;
  private readonly onAbort = () => this.stop('call_ended');

  constructor(
    private readonly options: DetectingSttOptions,
    private readonly call: SttCall,
    private readonly leave: () => void,
    private readonly signal: AbortSignal,
  ) {
    const { scheduler } = options;
    this.startedAt = scheduler.now();
    this.decider = new LanguageDecider(() => scheduler.now());
    signal.addEventListener('abort', this.onAbort, { once: true });
    this.after(DETECT_WINDOW_MS, () => this.windowEnd());
    this.open();
  }

  /** Audio sent to the second listener, in ms. */
  get audioMs(): number {
    return (this.samples / STT_SAMPLE_RATE) * 1000;
  }

  english(event: SttEvent): void {
    this.guard(() => this.decider.english(event));
  }

  audio(samples: Int16Array): void {
    this.guard(() => {
      if (this.session === undefined) this.ring.push(samples);
      else this.send(this.session, samples);
    });
  }

  keyterms(keyterms: readonly string[]): void {
    this.guard(() => {
      this.newKeyterms = keyterms;
      this.session?.updateKeyterms?.(keyterms);
    });
  }

  /** The call or its English session ended: a turn still waiting is judged now, for the log. */
  stop(reason: 'call_ended' | 'english_ended'): void {
    this.guard(() => {
      this.judgePending();
      if (!this.done) this.off(reason);
    });
  }

  private open(): void {
    const cancelTimeout = this.after(DETECTOR_OPEN_TIMEOUT_MS, () => this.fail('open_timeout'));
    // The promise also turns a provider that throws at once into a plain failure.
    void new Promise<SttSession>((resolve) =>
      resolve(
        this.options.detector.open(
          (event) => this.guard(() => this.onDetector(event)),
          this.controller.signal,
        ),
      ),
    ).then(
      (session) => {
        if (this.done) {
          closeQuietly(session);
          return;
        }
        this.guard(() => {
          cancelTimeout();
          this.session = session;
          this.log('lang_detect_started', { open_ms: this.elapsed() });
          if (this.newKeyterms !== undefined) session.updateKeyterms?.(this.newKeyterms);
          this.ring.drain((samples) => this.send(session, samples));
          this.decider.replayed(this.audioMs);
        });
      },
      (error: unknown) => this.guard(() => this.failWith(errorOf(error), 'open')),
    );
  }

  private send(session: SttSession, samples: Int16Array): void {
    session.sendAudio(samples);
    this.samples += samples.length;
  }

  private onDetector(event: SttEvent): void {
    if (event.type === 'error') {
      this.failWith(event.error, 'session');
      return;
    }
    const turn = this.decider.detector(event, () => this.call.agentAudible());
    if (turn === undefined) return;
    this.pending.add(turn);
    this.after(DECIDER.spanMs, () => this.judge(turn));
  }

  private judge(turn: DetectorTurn): void {
    if (this.done || !this.pending.delete(turn)) return;
    this.turns += 1;
    const judged = this.decider.judge(turn);
    if (judged.countable) this.counted += 1;
    this.log('lang_turn', {
      turn: this.turns,
      words: turn.words,
      langs: turn.listed.join(','),
      lang_words: turn.byCode,
      ...(turn.confidence !== undefined && { conf_mean: round2(turn.confidence) }),
      english_words: judged.englishWords,
      ...(judged.englishConfidence !== undefined && {
        english_conf_mean: round2(judged.englishConfidence),
      }),
      english_pending: judged.englishPending,
      countable: judged.countable,
      foreign_strong: judged.foreign !== undefined,
      english_strong: judged.english,
      agent_audible: turn.agentAudible,
    });
    if (judged.decision !== undefined) this.decided(judged.decision);
    else if (this.counted >= DETECT_WINDOW_TURNS) this.decided(this.decider.windowEnd());
  }

  private judgePending(): void {
    for (const turn of [...this.pending]) this.judge(turn);
  }

  private windowEnd(): void {
    this.judgePending();
    if (!this.done) this.decided(this.decider.windowEnd());
  }

  /** What a live switch would have done; in shadow it is only logged. */
  private decided({ type, language }: Decision): void {
    this.release();
    this.log('lang_decision', {
      type,
      ...(language !== undefined && { language }),
      ...this.tally(),
      shadow: true,
    });
  }

  private failWith(error: VoiceError, phase: 'open' | 'session'): void {
    this.fail(sttReasonCode(error, phase), error.providerStatus);
  }

  private fail(reason: string, providerStatus?: number): void {
    this.options.gate.failed(providerStatus);
    this.off(reason);
  }

  private off(reason: string): void {
    this.release();
    this.log('lang_detect_off', { reason_code: reason, ...this.tally() });
  }

  private tally(): Record<string, number> {
    return {
      turns: this.turns,
      foreign_turns: this.decider.foreignTurns,
      english_turns: this.decider.englishTurnsHeard,
      at_ms: this.elapsed(),
    };
  }

  /** Closes everything, once: the socket, the timers and the call's place under the cap. */
  private release(): void {
    this.done = true;
    this.leave();
    for (const cancel of this.timers) cancel();
    this.timers.clear();
    this.pending.clear();
    this.ring.clear();
    this.signal.removeEventListener('abort', this.onAbort);
    this.controller.abort();
    const session = this.session;
    this.session = undefined;
    if (session !== undefined) closeQuietly(session);
  }

  private after(ms: number, work: () => void): () => void {
    const cancel = this.options.scheduler.setTimeout(() => {
      this.timers.delete(cancel);
      this.guard(work);
    }, ms);
    this.timers.add(cancel);
    return () => {
      cancel();
      this.timers.delete(cancel);
    };
  }

  /** Runs `work` while detection is on; an exception in it ends the detection, never the call. */
  private guard(work: () => void): void {
    if (this.done) return;
    try {
      work();
    } catch {
      try {
        if (!this.done) this.fail('exception');
      } catch {
        // Only the log line is lost: everything is closed before it is written.
      }
    }
  }

  private elapsed(): number {
    return Math.round(this.options.scheduler.now() - this.startedAt);
  }

  private log(event: string, fields: Record<string, unknown>): void {
    this.options.logger.info({ event, call_id: this.call.callId, ...fields });
  }
}

function closeQuietly(session: SttSession): void {
  try {
    session.close().catch(() => undefined);
  } catch {
    // It is gone either way.
  }
}

function errorOf(error: unknown): VoiceError {
  return error instanceof VoiceProviderError
    ? error.error
    : { code: 'connection_lost', recoverable: true };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

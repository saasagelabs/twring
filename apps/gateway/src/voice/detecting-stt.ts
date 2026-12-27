import type { SpeakerLanguage } from '@twring/contracts';

import type { Scheduler } from '../calls/scheduler';

import { sttReasonCode } from './failover-stt';
import {
  DECIDER,
  LanguageDecider,
  SwitchWatch,
  scriptShare,
  type Decision,
  type DetectorTurn,
} from './language-decider';
import { LiveRoute } from './live-route';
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
/** The shadow's listening window: this long, or this many turns long and clear enough to count. */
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
  /**
   * `live` (ADR-069): the hearing a switched call reopens on after a drop. Absent in shadow, which
   * only listens.
   */
  hearingIn?: (language: SpeakerLanguage) => SttProvider;
}

/** Finished turns of the second listener kept, in memory, in case the English model joined them. */
const MAX_EARLIER_TURNS = 4;

/**
 * Language detection (ADR-068). The pipeline gets the English session's events and nothing else.
 * The second listener is opened once per call, behind the first English session, and whatever
 * happens to it only ends the detection.
 *
 * Live (ADR-069), and only on a call that has a voice for it (`onLanguage`), one clear sentence in
 * another language makes the second listener the call's hearing: the English session is closed, and
 * its unfinished turn is replaced by the sentence as it was really said. A wrong switch is undone once
 * (`SwitchWatch`), and nothing listens for a language after that. The English chain then hears the
 * call again (`SwitchedHearing`): the many-language model may write accented English in Tamil letters.
 */
export function createDetectingStt(options: DetectingSttOptions): SttProvider {
  const { english, gate, logger } = options;
  let call: SttCall | undefined;
  let tried = false;
  let detection: Detection | undefined;
  /** The call's hearing once it switched. */
  let switched:
    | {
        hearing: SttProvider;
        route: LiveRoute;
        failures: number;
        at: number;
        /** Until the switch was undone, or could not be any more. */
        watch?: SwitchWatch;
        undone: boolean;
        /** The many-language session of now, and the way back from it. */
        session?: SwitchedHearing;
        /** The English chain hears the call again. */
        english: boolean;
      }
    | undefined;

  /** After the switch: undoes it just before the turn that shows it was wrong goes out. */
  function checkSwitch(event: SttEvent): void {
    const state = switched;
    if (state === undefined || event.type !== 'turn_ended') return;
    const { watch } = state;
    if (watch === undefined) return;
    try {
      logger.info({
        event: 'lang_turn_after',
        call_id: call?.callId,
        words: event.languages?.words ?? 0,
        lang_words: event.languages?.byCode ?? {},
        own_letters: round2(scriptShare(event.text, 'ta')),
      });
      const reason = watch.turn(event, () => call?.ownVoice?.(event.text) === true);
      if (reason === undefined) return;
      state.watch = undefined;
      // Hearing goes back whatever the voice does: the Tamil one may have failed and gone before.
      let undone = false;
      try {
        undone = call?.undoLanguage?.() === true;
      } finally {
        state.undone = true;
        state.session?.goBack();
      }
      if (!undone) return;
      logger.info({
        event: 'lang_reverted',
        call_id: call?.callId,
        language: watch.language,
        reason_code: reason,
        turns: watch.turns,
        english_turns: watch.englishTurns,
        confirmed: watch.confirmed,
        after_ms: Math.round(options.scheduler.now() - state.at),
      });
    } catch {
      // The turn goes out whatever became of the undo.
      state.watch = undefined;
      logger.info({ event: 'lang_revert_failed', call_id: call?.callId });
    }
  }

  /** Hearing on the many-language session after the switch, which can go back to English. */
  function switchedHearing(
    many: SttSession,
    route: LiveRoute,
    onEvent: (event: SttEvent) => void,
    signal: AbortSignal,
    keyterms?: readonly string[],
  ): SwitchedHearing {
    return new SwitchedHearing(many, english, signal, keyterms, {
      emit: onEvent,
      nextTurn: () => route.nextTurn,
      sent: (turnIndex) => {
        route.nextTurn = Math.max(route.nextTurn, turnIndex + 1);
      },
      back(error) {
        if (error === undefined) {
          route.left = true;
          switched!.english = true;
        }
        logger.info({
          event: error === undefined ? 'lang_hearing_back' : 'lang_hearing_back_failed',
          call_id: call?.callId,
          ...(error !== undefined && { reason_code: sttReasonCode(error, 'open') }),
        });
      },
    });
  }

  /** A session after the switch, its turns numbered on from the last ones. */
  async function reopen(
    onEvent: (event: SttEvent) => void,
    signal: AbortSignal,
  ): Promise<SttSession> {
    const state = switched!;
    const { route } = state;
    const base = route.nextTurn;
    let hearing: SwitchedHearing | undefined;
    const emit = (event: SttEvent) => {
      if (hearing?.isBack) return;
      if (event.type === 'error') return onEvent(event);
      const turnIndex = base + event.turnIndex;
      route.nextTurn = Math.max(route.nextTurn, turnIndex + 1);
      const numbered = { ...event, turnIndex };
      checkSwitch(numbered);
      onEvent(numbered);
      hearing?.sent(numbered);
    };
    state.session = undefined;
    if (state.undone) {
      state.english = true;
      return english.open(emit, signal);
    }
    try {
      const session = await state.hearing.open(emit, signal);
      state.failures = 0;
      hearing = switchedHearing(session, route, onEvent, signal);
      state.session = hearing;
      return hearing;
    } catch (error) {
      if (signal.aborted) throw error;
      state.failures += 1;
      // One hiccup is the pipeline's to retry. After that English hearing beats a lost call.
      if (errorOf(error).recoverable && state.failures < 2) throw error;
      logger.info({ event: 'lang_hearing_fallback', call_id: call?.callId });
      return english.open(emit, signal);
    }
  }

  return {
    get name() {
      return (switched === undefined || switched.english ? english : switched.hearing).name;
    },
    attachCall(attached) {
      call = attached;
      return { detectAudioMs: () => detection?.audioMs };
    },
    async open(onEvent, signal) {
      if (switched !== undefined) return reopen(onEvent, signal);
      // Live, on a call with no voice to switch to: listening along would only count (ADR-068).
      if (options.hearingIn !== undefined && call?.onLanguage === undefined)
        return english.open(onEvent, signal);
      let lost = false;
      let along: Detection | undefined;
      /** This session's hearing once the call switched. */
      let after: SwitchedHearing | undefined;
      let terms: readonly string[] | undefined;
      const route: LiveRoute | undefined =
        options.hearingIn !== undefined && !tried
          ? new LiveRoute(
              (event) => {
                onEvent(event);
                after?.sent(event);
              },
              options.scheduler,
              (fields) => logger.info({ event: 'lang_hold', call_id: call?.callId, ...fields }),
              checkSwitch,
            )
          : undefined;
      const session = await english.open((event) => {
        if (route?.taken) return; // the English session is closed: nothing of it counts any more
        if (event.type === 'error') lost = true;
        if (route === undefined) onEvent(event);
        else route.english(event, along?.liveSoFar() === true);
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
      const listening = new Detection(
        options,
        call,
        place.leave,
        signal,
        route,
        (hearing, language, many) => {
          after = switchedHearing(many, route!, onEvent, signal, terms);
          switched = {
            hearing,
            route: route!,
            failures: 0,
            at: options.scheduler.now(),
            watch: new SwitchWatch(language),
            undone: false,
            session: after,
            english: false,
          };
          closeQuietly(session);
        },
      );
      detection = along = listening;
      return {
        sendAudio(samples) {
          if (after !== undefined) return after.sendAudio(samples);
          session.sendAudio(samples);
          listening.audio(samples);
        },
        ...(session.updateKeyterms !== undefined && {
          updateKeyterms(keyterms: readonly string[]) {
            if (after !== undefined) return after.updateKeyterms(keyterms);
            terms = keyterms;
            session.updateKeyterms?.(keyterms);
            listening.keyterms(keyterms);
          },
        }),
        close() {
          if (after !== undefined) return after.close();
          listening.stop(lost ? 'english_ended' : 'call_ended');
          return session.close();
        },
      };
    },
  };
}

/**
 * One call's second listener, from its opening to its decision or end. Nothing in it throws. With a
 * `route` its decision can switch the call, and then its session goes on as the call's hearing.
 */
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
  /** The second listener's session, once it is the call's hearing. */
  adopted: SttSession | undefined;
  private earlier: { startedAt: number; text: string }[] = [];
  private readonly onAbort = () => this.stop('call_ended');

  constructor(
    private readonly options: DetectingSttOptions,
    private readonly call: SttCall,
    private readonly leave: () => void,
    private readonly signal: AbortSignal,
    private readonly route: LiveRoute | undefined,
    private readonly onSwitched: (
      hearing: SttProvider,
      language: SpeakerLanguage,
      session: SttSession,
    ) => void,
  ) {
    const { scheduler } = options;
    this.startedAt = scheduler.now();
    this.decider = new LanguageDecider(() => scheduler.now());
    signal.addEventListener('abort', this.onAbort, { once: true });
    // A live call is listened to until it switches or ends: people change language late, too.
    if (route === undefined) this.after(DETECT_WINDOW_MS, () => this.windowEnd());
    this.open();
  }

  /** Audio sent to the second listener, in ms. */
  get audioMs(): number {
    return (this.samples / STT_SAMPLE_RATE) * 1000;
  }

  english(event: SttEvent): void {
    this.guard(() => this.decider.english(event));
  }

  /** A turn that sounds like a live language is going on: an English turn may wait for its end. */
  liveSoFar(): boolean {
    return !this.done && this.decider.liveSoFar();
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
        this.options.detector.open((event) => {
          if (this.adopted !== undefined) this.route?.adopted(event);
          else this.guard(() => this.onDetector(event));
        }, this.controller.signal),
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
    if (this.route !== undefined) {
      if (turn !== undefined && event.type === 'turn_ended') {
        const switching = this.decider.takeoverNow(turn, event.text);
        if (switching !== undefined) {
          this.switchTo(switching, turn, event, this.route);
          return;
        }
        // Speech over the agent may be the agent's own voice.
        if (!turn.agentAudible)
          this.earlier = [
            ...this.earlier.slice(1 - MAX_EARLIER_TURNS),
            { startedAt: turn.startedAt, text: event.text },
          ];
      }
      if (!this.decider.liveSoFar()) this.route.letGo('not_live_language');
    }
    if (turn === undefined) return;
    this.pending.add(turn);
    this.after(DECIDER.spanMs, () => this.judge(turn));
  }

  /**
   * The call goes on in `language`, in this very tick. Everything that can refuse comes first, while
   * the English session still hears the call: then nothing has changed.
   */
  private switchTo(
    { language, since }: { language: SpeakerLanguage; since?: number },
    turn: DetectorTurn,
    event: Extract<SttEvent, { type: 'turn_ended' }>,
    route: LiveRoute,
  ): void {
    const { session } = this;
    if (session === undefined) return;
    this.log('lang_turn', this.judged(turn).fields);
    const firstTurn = route.fate(turn);
    let hearing: SttProvider;
    try {
      hearing = this.options.hearingIn!(language);
      session.updateLanguageHints?.(['en', language]);
      this.call.onLanguage!(language);
    } catch {
      this.log('lang_switch_rolled_back', { language, reason_code: 'exception' });
      this.off('switch_failed');
      return;
    }
    const { earlier } = this;
    this.adopted = session;
    this.session = undefined;
    this.release();
    this.onSwitched(hearing, language, session);
    this.log('lang_decision', {
      type: 'takeover',
      language,
      ...this.tally(),
      shadow: false,
      first_turn: firstTurn,
      short_turns: since !== undefined,
    });
    try {
      route.take(turn, event, earlier, since);
    } catch {
      this.log('lang_first_turn_failed', { first_turn: firstTurn });
    }
  }

  private judge(turn: DetectorTurn): void {
    if (this.done || !this.pending.delete(turn)) return;
    const { decision, fields } = this.judged(turn);
    this.log('lang_turn', fields);
    // On a live call only its own rule decides, so the listening goes on.
    if (this.route !== undefined) return;
    if (decision !== undefined) this.decided(decision);
    else if (this.counted >= DETECT_WINDOW_TURNS) this.decided(this.decider.windowEnd());
  }

  private judged(turn: DetectorTurn): {
    decision: Decision | undefined;
    fields: Record<string, unknown>;
  } {
    this.turns += 1;
    const judged = this.decider.judge(turn);
    if (judged.countable) this.counted += 1;
    const fields = {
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
    };
    return { decision: judged.decision, fields };
  }

  private judgePending(): void {
    for (const turn of [...this.pending]) this.judge(turn);
  }

  private windowEnd(): void {
    this.judgePending();
    if (!this.done) this.decided(this.decider.windowEnd());
  }

  /** The shadow's listening is over: what one would have done, for the log. */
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
    this.route?.letGo(reason);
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
    this.earlier = [];
    this.ring.clear();
    this.signal.removeEventListener('abort', this.onAbort);
    if (this.adopted === undefined) this.controller.abort();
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

/** Audio since the last turn ended, for the start of a word the English session would miss. */
const BACK_RING_SAMPLES = STT_SAMPLE_RATE;

/**
 * The call's hearing after a switch: the many-language session, until an undo brings the English
 * chain back. That one opens beside it and takes over between two turns, so no turn is cut or heard
 * twice. When it cannot open, the many-language session goes on, told to expect English.
 */
class SwitchedHearing implements SttSession {
  private way: 'none' | 'opening' | 'failed' | 'back' = 'none';
  private readonly controller = new AbortController();
  private readonly recent = new SttBacklog(BACK_RING_SAMPLES);
  private next: SttSession | undefined;
  private closed = false;
  private speaking = false;
  private retried = false;
  /** Added to the English session's turn indexes. */
  private base = 0;

  constructor(
    private current: SttSession,
    private readonly english: SttProvider,
    private readonly signal: AbortSignal,
    private keyterms: readonly string[] | undefined,
    private readonly call: {
      emit(event: SttEvent): void;
      nextTurn(): number;
      sent(turnIndex: number): void;
      /** English hears the call again, or `error` says why not. */
      back(error?: VoiceError): void;
    },
  ) {}

  /** The many-language session is closed: nothing of it counts any more. */
  get isBack(): boolean {
    return this.way === 'back';
  }

  sendAudio(samples: Int16Array): void {
    if (this.way === 'opening') this.recent.push(samples);
    this.current.sendAudio(samples);
  }

  updateKeyterms(keyterms: readonly string[]): void {
    this.keyterms = keyterms;
    this.current.updateKeyterms?.(keyterms);
  }

  close(): Promise<void> {
    this.closed = true;
    this.controller.abort();
    this.dropNext();
    return this.current.close();
  }

  /** An event of the many-language session went out. */
  sent(event: SttEvent): void {
    if (this.isBack || event.type === 'error') return;
    this.speaking = event.type === 'speech_started' || event.type === 'partial';
    if (this.speaking) return;
    this.recent.clear();
    this.takeOver();
  }

  /** The switch was undone. */
  goBack(): void {
    if (this.way !== 'none' || this.closed) return;
    this.way = 'opening';
    this.current.updateLanguageHints?.(['en']);
    this.openEnglish();
  }

  private openEnglish(): void {
    const signal = AbortSignal.any([this.signal, this.controller.signal]);
    // The promise also turns a provider that throws at once into a plain failure.
    void new Promise<SttSession>((resolve) =>
      resolve(this.english.open((event) => this.onEnglish(event), signal)),
    ).then(
      (session) => {
        if (this.closed || this.way !== 'opening') {
          closeQuietly(session);
          return;
        }
        this.next = session;
        this.takeOver();
      },
      (error: unknown) => {
        const reason = errorOf(error);
        // One hiccup is worth a second try: until then accented English is in Tamil letters.
        if (reason.recoverable && !this.retried && this.way === 'opening' && !this.closed) {
          this.retried = true;
          this.openEnglish();
        } else this.failed(reason);
      },
    );
  }

  private onEnglish(event: SttEvent): void {
    if (this.closed) return;
    if (event.type === 'error') {
      if (this.isBack) this.call.emit(event);
      else this.failed(event.error);
      return;
    }
    if (!this.isBack) return;
    const turnIndex = this.base + event.turnIndex;
    this.call.sent(turnIndex);
    this.call.emit({ ...event, turnIndex });
  }

  private failed(error: VoiceError): void {
    if (this.closed || this.way !== 'opening') return;
    this.way = 'failed';
    this.dropNext();
    this.call.back(error);
  }

  private dropNext(): void {
    this.recent.clear();
    const { next } = this;
    this.next = undefined;
    if (next !== undefined) closeQuietly(next);
  }

  /** Between two turns only. */
  private takeOver(): void {
    const { next, current } = this;
    if (next === undefined || this.speaking) return;
    this.next = undefined;
    this.way = 'back';
    this.base = this.call.nextTurn();
    this.current = next;
    if (this.keyterms !== undefined) next.updateKeyterms?.(this.keyterms);
    this.recent.drain((samples) => next.sendAudio(samples));
    this.call.back();
    closeQuietly(current);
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

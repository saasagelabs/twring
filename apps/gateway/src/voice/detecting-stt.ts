import type { SpeakerLanguage, SwitchLanguage } from '@twring/contracts';

import type { Scheduler } from '../calls/scheduler';

import { sttReasonCode } from './failover-stt';
import {
  DECIDER,
  HEARD,
  LanguageDecider,
  SwitchWatch,
  asksForLanguage,
  scriptShare,
  type Decision,
  type DetectorTurn,
  type EnglishWitness,
} from './language-decider';
import { LiveRoute, type FirstTurn } from './live-route';
import { STT_SAMPLE_RATE } from './deepgram-stt';
import { EnglishEar } from './english-ear';
import { SttBacklog } from './stt-backlog';
import { SwitchedHearing, closeQuietly, errorOf, type SwitchedCall } from './switched-hearing';
import type { SttCall, SttEvent, SttProvider, SttSession, VoiceError } from './types';

/**
 * Calls that may have a second listener at once. Each then uses two Deepgram Flux sessions of the 150
 * a pay-as-you-go project may have open (2026-12-30), so 100 at most: the rest is for other calls.
 */
export const MAX_DETECTING_CALLS = 50;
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
  /** What a live call may switch to. */
  languages?: readonly SwitchLanguage[];
}

/** Finished turns of the second listener kept, in memory, in case the English model joined them. */
const MAX_EARLIER_TURNS = 4;

/**
 * Language detection (ADR-068). The pipeline gets the English session's events and nothing else.
 * The second listener is opened once per call, behind the first English session, and whatever
 * happens to it only ends the detection.
 *
 * Live (ADR-069), and only on a call that has a voice for it (`onLanguage`), one clear sentence in
 * another language makes the second listener the call's hearing: the English session's unfinished
 * turn is replaced by the sentence as it was really said, and it goes on beside, as the only one that
 * can tell accented English (`SwitchedHearing`). When the caller goes back to English (`SwitchWatch`)
 * that session hears the call again, and a fresh second listener waits for the next switch: the old
 * one was told to expect both languages, and writes English in the other's letters.
 */
export function createDetectingStt(options: DetectingSttOptions): SttProvider {
  const { english, gate, logger } = options;
  let call: SttCall | undefined;
  let tried = false;
  /** The latest second listener, how many there were, and the audio of those before it. */
  let detection: Detection | undefined;
  let listeners = 0;
  let earlierMs = 0;
  /** Languages the caller said were wrong: only asking for one switches to it now. */
  const refused = new Set<SpeakerLanguage>();
  /** Samples the English session got while it only listened beside. */
  let besideSamples = 0;
  /** The call's hearing once it switched. */
  let switched:
    | {
        hearing: SttProvider;
        /** The one of now: any other's events are late ones of a session that is gone. */
        route: LiveRoute;
        failures: number;
        at: number;
        /** Until the switch was undone, or could not be any more. */
        watch?: SwitchWatch;
        /** `going`: the switch was undone, and English does not hear the call yet. */
        hears: 'many' | 'going' | 'english';
        /** The new voice was lost: no more switches. */
        voiceLost?: boolean;
        /** The many-language session of now, and the way back from it. */
        session?: SwitchedHearing;
      }
    | undefined;

  /** After the switch: undoes it just before the turn that shows it was wrong goes out. */
  function checkSwitch(event: SttEvent, english?: EnglishWitness): void {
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
        own_letters: round2(scriptShare(event.text, watch.language)),
        english_words: english?.words ?? 0,
        ...(english !== undefined && {
          english_conf_mean: round2(english.mean),
          english_conf_min: round2(english.min),
        }),
        heard_as_english: english?.heard === true,
      });
      const reason = watch.turn(event, () => call?.ownVoice?.(event.text) === true, english);
      if (reason !== undefined) undo(state, watch, reason);
    } catch {
      // The turn goes out whatever became of the undo.
      state.watch = undefined;
      logger.info({ event: 'lang_revert_failed', call_id: call?.callId });
    }
  }

  /** Back to English; false when the new voice had failed and gone before. */
  function undo(state: NonNullable<typeof switched>, watch: SwitchWatch, reason: string): boolean {
    state.watch = undefined;
    // Hearing goes back whatever the voice does.
    let undone = false;
    try {
      undone = call?.undoLanguage?.(reason === 'tapped') === true;
    } finally {
      state.hears = 'going';
      state.voiceLost = !undone;
      state.session?.goBack(reason === 'tapped');
    }
    if (undone)
      logger.info({
        event: 'lang_reverted',
        call_id: call?.callId,
        listener: listeners,
        language: watch.language,
        reason_code: reason,
        ...(reason !== 'tapped' && { heard_by: watch.heardBy }),
        turns: watch.turns,
        english_turns: watch.englishTurns,
        confirmed: watch.confirmed,
        after_ms: Math.round(options.scheduler.now() - state.at),
      });
    return undone;
  }

  function liveRoute(
    onEvent: (event: SttEvent) => void,
    onAdopted: (event: SttEvent) => void,
    nextTurn?: number,
  ): LiveRoute {
    const route: LiveRoute = new LiveRoute(
      onEvent,
      options.scheduler,
      (fields) => logger.info({ event: 'lang_hold', call_id: call?.callId, ...fields }),
      (event) => {
        if (switched?.route === route) onAdopted(event);
      },
      nextTurn,
    );
    return route;
  }

  /** A second listener beside the English session that hears the call, when there is a place for it. */
  function listen(
    attached: SttCall,
    signal: AbortSignal,
    route: LiveRoute | undefined,
    /** Makes its session the call's hearing. */
    adopt: (many: SttSession, leave: () => void) => SwitchedHearing,
  ): Detection | undefined {
    const listener = (listeners += 1);
    const place = options.onMainKey() ? gate.enter() : { refused: 'link_down' as const };
    if ('refused' in place) {
      logger.info({
        event: 'lang_detect_off',
        call_id: attached.callId,
        ...(route !== undefined && { listener }),
        reason_code: place.refused,
      });
      return undefined;
    }
    earlierMs += detection?.audioMs ?? 0;
    detection = new Detection(
      options,
      attached,
      place.leave,
      signal,
      route,
      (hearing, language, many) => {
        const session = adopt(many, place.leave);
        const at = options.scheduler.now();
        const watch = new SwitchWatch(language);
        switched = { hearing, route: route!, failures: 0, at, watch, hears: 'many', session };
      },
      listener,
      refused,
    );
    return detection;
  }

  /** An event of the English session while it hears the call. */
  function inEnglish(event: SttEvent, route: LiveRoute, along: Detection | undefined): void {
    if (along?.asked(event) === true) return;
    route.english(event, () => along?.liveSoFar(event) === true);
    tell(event, along);
  }

  function tell(event: SttEvent, along: Detection | undefined): void {
    if (event.type === 'error') along?.stop('english_ended');
    else along?.english(event);
  }

  /** Hearing on the many-language session after the switch, which can go back to English. */
  function switchedHearing(
    many: SttSession,
    onEvent: (event: SttEvent) => void,
    signal: AbortSignal,
    first?: { session: SttSession; ear: EnglishEar; leave: () => void },
    keyterms?: readonly string[],
  ): SwitchedHearing {
    let along: Detection | undefined;
    const hearingCall: SwitchedCall = {
      emit: onEvent,
      nextTurn: () => switched!.route.nextTurn,
      check: checkSwitch,
      ownVoice: (text) => call?.ownVoice?.(text) === true,
      enter: () => gate.enter(),
      besideAudio(samples) {
        besideSamples += samples;
      },
      besideLost(reason) {
        logger.info({ event: 'lang_beside_lost', call_id: call?.callId, reason_code: reason });
      },
      back(error) {
        logger.info({
          event: error === undefined ? 'lang_hearing_back' : 'lang_hearing_back_failed',
          call_id: call?.callId,
          ...(error !== undefined && { reason_code: sttReasonCode(error, 'open') }),
        });
        if (error !== undefined) return undefined;
        const state = switched!;
        state.hears = 'english';
        const emit = (event: SttEvent) => {
          if (!hearing.closed) onEvent(event);
        };
        const route = liveRoute(emit, (event) => hearing.many(event), state.route.nextTurn);
        state.route = route;
        // The place the other session gave back is taken in the same tick, so no other call gets it.
        along =
          state.voiceLost === true
            ? undefined
            : listen(call!, signal, route, (next, leave) => {
                hearing.again(next, leave);
                return hearing;
              });
        return along;
      },
      english: (event) => inEnglish(event, switched!.route, along),
    };
    const { scheduler } = options;
    const hearing: SwitchedHearing = new SwitchedHearing(
      many,
      english,
      signal,
      scheduler,
      hearingCall,
      first,
      keyterms,
    );
    return hearing;
  }

  /** A session after the switch, its turns numbered on from the last ones. */
  async function reopen(
    onEvent: (event: SttEvent) => void,
    signal: AbortSignal,
  ): Promise<SttSession> {
    const state = switched!;
    let hearing: SwitchedHearing | undefined;
    const onAdopted = (event: SttEvent) => {
      if (hearing !== undefined) return hearing.many(event);
      checkSwitch(event);
      onEvent(event);
    };
    const route = liveRoute(onEvent, onAdopted, state.route.nextTurn);
    state.route = route;
    const emit = (event: SttEvent) => route.adopted(event);
    state.session = undefined;
    if (state.hears !== 'many') {
      state.hears = 'english';
      return english.open(emit, signal);
    }
    try {
      const session = await state.hearing.open(emit, signal);
      state.failures = 0;
      hearing = switchedHearing(session, onEvent, signal);
      state.session = hearing;
      // Undone while this was opening.
      if ((state.hears as string) !== 'many') hearing.goBack(true);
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
      return (switched === undefined || switched.hears === 'english' ? english : switched.hearing)
        .name;
    },
    attachCall(attached) {
      call = attached;
      const besideMs = () => (besideSamples / STT_SAMPLE_RATE) * 1000;
      return {
        detectAudioMs: () => detection && earlierMs + detection.audioMs + besideMs(),
        takeBack(language) {
          const state = switched;
          const watch = state?.watch;
          if (state === undefined || watch?.language !== language) return false;
          refused.add(language);
          try {
            return undo(state, watch, 'tapped');
          } catch {
            logger.info({ event: 'lang_revert_failed', call_id: call?.callId });
            return false;
          }
        },
      };
    },
    async open(onEvent, signal) {
      if (switched !== undefined) return reopen(onEvent, signal);
      // Live, on a call with no voice to switch to: listening along would only count (ADR-068).
      if (options.hearingIn !== undefined && call?.onLanguage === undefined)
        return english.open(onEvent, signal);
      let lost = false;
      let along: Detection | undefined = undefined;
      /** This session's hearing once the call switched. */
      let after: SwitchedHearing | undefined;
      let terms: readonly string[] | undefined;
      const route: LiveRoute | undefined =
        options.hearingIn !== undefined && !tried
          ? liveRoute(onEvent, (event) => after?.many(event))
          : undefined;
      const ear = new EnglishEar(() => options.scheduler.now());
      const session = await english.open((event) => {
        if (after !== undefined) return after.fromEnglish(event, ear);
        ear.hears(event);
        if (event.type === 'error') lost = true;
        if (route !== undefined) return inEnglish(event, route, along);
        onEvent(event);
        tell(event, along);
      }, signal);
      if (call === undefined || tried || lost || signal.aborted) return session;
      tried = true;
      const listening = listen(call, signal, route, (many, leave) => {
        after = switchedHearing(many, onEvent, signal, { session, ear, leave }, terms);
        return after;
      });
      if (listening === undefined) return session;
      along = listening;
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
  private readonly languages: readonly SwitchLanguage[];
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
  /** The English session's latest turn. */
  private englishTurn: { index: number; agentAudible: boolean; over: boolean } | undefined;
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
    /** How many times this call was listened to, with this one. */
    private readonly listener: number,
    refused: ReadonlySet<SpeakerLanguage>,
  ) {
    const { scheduler } = options;
    this.startedAt = scheduler.now();
    this.languages = options.languages ?? ['ta'];
    this.decider = new LanguageDecider(
      () => scheduler.now(),
      listener > 1,
      this.languages.filter((language) => !refused.has(language)),
    );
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

  /**
   * An event of the English session, before it goes out. True when its turn asked for the other
   * language: the call switched, and the turn went out in its English words.
   */
  asked(event: SttEvent): boolean {
    const { route } = this;
    let switched = false;
    this.guard(() => {
      if (route === undefined || event.type === 'error') return;
      const { turnIndex: index } = event;
      if (this.englishTurn === undefined || index > this.englishTurn.index)
        this.englishTurn = { index, agentAudible: this.call.agentAudible(), over: false };
      const turn = this.englishTurn;
      if (index < turn.index || turn.over) return;
      turn.over = event.type === 'turn_ended' || event.type === 'speech_discarded';
      if (
        event.type !== 'turn_ended' ||
        turn.agentAudible ||
        (event.confidence?.mean ?? 0) < HEARD.askedMean
      )
        return;
      const language = asksForLanguage(event.text, this.languages);
      if (language === undefined || this.call.ownVoice?.(event.text) === true) return;
      route.letGo('new_turn');
      const how = { first_turn: 'kept' as const, short_turns: false, asked: true };
      switched = this.adopt(language, how, () => route.takeAsked(event));
    });
    return switched;
  }

  /** A turn that sounds like a live language is going on: an English turn may wait for its end. */
  liveSoFar(ending: SttEvent): boolean {
    return !this.done && this.decider.liveSoFar(ending);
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
    this.tellCall(() => this.call.besideHeard?.(event));
    const turn = this.decider.detector(event, () => this.call.agentAudible());
    if (this.route !== undefined) {
      this.route.beside(event);
      if (turn !== undefined && event.type === 'turn_ended') {
        const switching = this.decider.takeoverNow(turn, event.text);
        if (switching !== undefined) {
          const { route, earlier } = this;
          const { language, since } = switching;
          this.log('lang_turn', this.judged(turn).fields);
          const how = { first_turn: route.fate(turn), short_turns: since !== undefined };
          this.adopt(language, how, () => route.take(turn, event, earlier, since));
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
    if (turn === undefined || this.done) return; // a held turn may have ended the call
    this.pending.add(turn);
    this.after(DECIDER.spanMs, () => this.judge(turn));
  }

  /**
   * The call goes on in `language`, in this very tick. Everything that can refuse comes first, while
   * the English session still hears the call: then nothing has changed, and it is false. `send` lets
   * the turn that switched it go out.
   */
  private adopt(
    language: SpeakerLanguage,
    how: { first_turn: FirstTurn; short_turns: boolean; asked?: boolean },
    send: () => void,
  ): boolean {
    const { session } = this;
    if (session === undefined) return false;
    let hearing: SttProvider;
    try {
      hearing = this.options.hearingIn!(language);
      session.updateLanguageHints?.(['en', language]);
      this.call.onLanguage!(language);
    } catch {
      this.log('lang_switch_rolled_back', { language, reason_code: 'exception' });
      this.off('switch_failed');
      return false;
    }
    this.adopted = session;
    this.session = undefined;
    this.release();
    this.onSwitched(hearing, language, session);
    this.log('lang_decision', {
      type: 'takeover',
      language,
      ...this.tally(),
      shadow: false,
      ...how,
    });
    try {
      send();
    } catch {
      this.log('lang_first_turn_failed', { first_turn: how.first_turn });
    }
    return true;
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

  /**
   * Closes everything, once: the socket, the timers and the call's place under the cap. After a
   * switch two sessions stay open, so the socket and the place go on with the call's hearing.
   */
  private release(): void {
    this.done = true;
    this.tellCall(() => this.call.besideGone?.());
    if (this.adopted === undefined) this.leave();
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

  /** Live only: the shadow listens and nothing more. Whatever the call does with it is its own. */
  private tellCall(tell: () => void): void {
    if (this.route === undefined) return;
    try {
      tell();
    } catch {
      // The detection goes on.
    }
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
    const { listener, route } = this;
    this.options.logger.info({
      event,
      call_id: this.call.callId,
      ...(route !== undefined && { listener }),
      ...fields,
    });
  }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

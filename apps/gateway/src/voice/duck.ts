import { FRAME_MS } from '../audio/pcm';

/**
 * Barge-in duck (ADR-015, 2026-12-05 amendment): the caller's voice rising clearly over the agent's
 * own echo lowers the agent at once, long before STT's first word confirms the barge-in.
 *
 * The bar is relative to the echo this call's phone leaves behind, never a fixed level: a fixed
 * -35 dBFS onset has stayed tripped for 13.8 s of residual echo on a speakerphone (staging).
 */

/** Gain while ducked: about -24 dB, under the caller's own voice. */
export const DUCK_GAIN = 10 ** (-24 / 20);
/**
 * An unconfirmed duck lifts after this long: STT heard no turn start, so it was not the caller
 * talking. Real barge-ins were confirmed 544 to 829 ms after their duck, STT hearing the turn start
 * up to 827 ms in (staging, 2026-12-05); a turn STT heard start holds the duck past it. A click
 * (under VOICE_CUT_MS of sound) lifts sooner, once the detector re-arms after 300 ms of quiet
 * (2026-12-26), but not when it ducked within this long of the last such quick release.
 */
export const DUCK_RELEASE_MS = 1_200;
/**
 * Past DUCK_RELEASE_MS a duck holds while the caller stays loud (echo falls with the duck, a voice
 * does not), rechecked every DUCK_RECHECK_MS, never longer than DUCK_HOLD_MAX_MS in all.
 */
export const DUCK_HOLD_MAX_MS = 3_000;
export const DUCK_RECHECK_MS = 200;
/**
 * No duck in an answer's first second of audio: its first words can come in far louder than the
 * echo before them (a "one moment" line), and a duck there was false and hid them (staging,
 * 2026-12-05). A caller who talks this early still cuts the answer through STT.
 */
export const DUCK_ANSWER_START_MS = 1_000;
/**
 * The voice pause may come in that first second when the caller clearly speaks (ADR-086), but not
 * before this much of the answer went out: a pause plays the last 200 ms again, and until then that
 * still holds the end of the line before it.
 */
export const PAUSE_ANSWER_START_MS = 200;
/** Nor with under a second of the answer left to play: it is about to stop by itself. */
export const DUCK_ANSWER_END_MS = 1_000;
/** Ducks per call that STT never confirmed; past this, ducking is off for the call. */
export const DUCK_FALSE_BUDGET = 2;
/**
 * A duck on what was surely a voice (HOLD_SPEECH_MS at HOLD_CLEAR_THRESHOLD) is not false when STT had
 * no words for it, and only counts here, with the false ones: a voice that never talks to the agent
 * (a TV) must not duck it all call long (ADR-086).
 */
export const DUCK_UNHEARD_BUDGET = 6;
/**
 * Voice pause (ADR-015, 2026-12-05): the caller loud this long since an onset pauses the agent's
 * speech without waiting for STT (Flux missed half the real barge-ins on staging). Under this, a
 * false duck was a click: not counted, not learned as echo.
 */
export const VOICE_CUT_MS = 200;
/** A quiet gap longer than this before VOICE_CUT_MS ends the candidate. */
export const VOICE_CUT_GAP_MS = 60;
/**
 * Speech gate (ADR-015, 2026-12-06): a loud frame counts toward VOICE_CUT_MS only when Silero VAD
 * calls it speech at this probability or more (coughs, taps and bumps paused the agent). 0.5 is
 * LiveKit Agents' activation_threshold; Pipecat likewise needs VAD confidence and volume together.
 */
export const VOICE_SPEECH_THRESHOLD = 0.5;
/**
 * A pause STT heard no turn start for resumes this long after the caller's voice ended (LiveKit
 * Agents' false_interruption_timeout, halved 2026-12-06: a "hmm" or a cough cost 2 s of silence;
 * STT's turn start came at most 772 ms after the voice ended in 18 staging episodes).
 */
export const VOICE_RESUME_MS = 1_000;
/** A pause no barge-in confirmed resumes after this long, whatever STT is doing. */
export const VOICE_PAUSE_MAX_MS = 6_000;
/** Unconfirmed voice pauses per call; past this, voice pauses are off for the call. */
export const VOICE_PAUSE_FALSE_BUDGET = 3;
/**
 * Loudspeaker hold (ADR-015, 2026-12-30), only while an Android phone plays the agent on its
 * loudspeaker (SPEAKER_HOLD): the phone's echo canceller leaves 20 to 140 ms of each word said over
 * the agent, never VOICE_CUT_MS. VOICE_SURE_MS of loud speech since an onset, at least
 * VOICE_SURE_MARGIN_DB over the echo, holds the agent once the VAD is this sure of it.
 */
export type SpeakerHold = 'off' | 'shadow' | 'on';
/**
 * Measured on a moto g86 at full volume (2026-12-30): the agent's own echo scored at most 0.38 past
 * an answer's first second, what was left of a "wait" said over it 0.84 to 0.88.
 */
export const VOICE_SURE_THRESHOLD = 0.7;
export const VOICE_SURE_MS = 40;
/** The VAD runs behind the audio: it may be sure this long after the piece's last loud frame. */
export const VOICE_SURE_LAG_MS = 200;
export const VOICE_SURE_MARGIN_DB = 12;
/**
 * The second trigger of the hold (SPEAKER_HOLD_LOUD, ADR-015): said over the agent, a voice can come
 * out of that echo canceller in loud scraps no speech detector is sure of (0.3 to 0.6). This much
 * sound within VOICE_LOUD_WINDOW_MS, each frame at VOICE_LOUD_DBFS or more and at least
 * VOICE_LOUD_MARGIN_DB over the echo, holds the agent when one of them scored VOICE_LOUD_THRESHOLD.
 * From one phone (moto g86, 2026-12-30).
 */
export const VOICE_LOUD_MS = 100;
export const VOICE_LOUD_WINDOW_MS = 300;
export const VOICE_LOUD_DBFS = -28;
export const VOICE_LOUD_MARGIN_DB = 15;
export const VOICE_LOUD_THRESHOLD = 0.3;
/** Such a hold resumes this soon after the last loud frame while nothing in it was speech. */
export const VOICE_HOLD_LOUD_MS = 1_500;
/** ...and at the latest after this long: a noise that never goes quiet is not the caller. */
export const VOICE_HOLD_LOUD_MAX_MS = 3_000;
/** Such holds in a row, and in the whole call, that came to nothing; then only they are off. */
export const VOICE_LOUD_STRIKES = 3;
export const VOICE_LOUD_STRIKES_TOTAL = 6;
/** On that route every pause resumes this long after the caller's last loud frame... */
export const VOICE_HOLD_MS = 3_000;
/**
 * ...or this long when they clearly spoke in it (HOLD_SPEECH_MS at HOLD_CLEAR_THRESHOLD): STT has
 * reported the word up to 3.6 s after the hold began, after the agent had gone on (2026-12-30)...
 */
export const VOICE_HOLD_CLEAR_MS = 4_500;
/** ...and after this long whatever STT is doing. */
export const VOICE_HOLD_MAX_MS = 8_000;
/**
 * Holds in a row that came to nothing; then the call is back to the ordinary voice pause. One that
 * went quiet after the caller clearly spoke was no false alarm (STT only missed the words): it
 * counts half.
 */
export const VOICE_HOLD_STRIKES = 3;
/** The same strikes over the whole call: real barge-ins in between do not reset these. */
export const VOICE_HOLD_STRIKES_TOTAL = 6;
/**
 * The short "Yes?" of a hold (SPEAKER_HOLD_LINE): said once a hold, when the caller has been quiet
 * this long, their voice was surely speech (VOICE_SURE_MS at HOLD_CLEAR_THRESHOLD) and no words came.
 * About a second after the first word began; words that come come within 0.7 s (2026-12-31).
 */
export const HOLD_LINE_AFTER_MS = 800;
/** Lines in a row that got no answer; then the call has no more of them. */
export const HOLD_LINE_UNANSWERED = 2;
/** The phone plays the line this much later than it was sent: later speech is no echo of it. */
export const HOLD_LINE_LATE_MS = 500;
/** The hold's cap must leave the line this much: itself and the start of an answer. */
export const HOLD_LINE_ROOM_MS = 2_000;
/** This much of the caller's speech in a hold proves a voice. */
export const HOLD_SPEECH_MS = 100;
/** Speech in a hold is clearly the caller's at this probability, also over the agent's echo. */
export const HOLD_CLEAR_THRESHOLD = 0.9;
/**
 * The second listener in a hold (SPEAKER_HOLD_SECOND): its turn may have begun this long before the
 * onset; an older one is not what was said over the agent. These four times are first guesses.
 */
export const SECOND_BEFORE_ONSET_MS = 1_000;
/** Its last turn is this long over, the caller quiet since: what it heard is the caller's turn. */
export const SECOND_SETTLE_MS = 1_500;
/** The agent was to go on while it is still in a sentence: looked at again after this long. */
export const SECOND_RECHECK_MS = 300;
/** The call's own hearing may still report the same words this long after they were used. */
export const SECOND_LATE_MS = 6_000;
/** Its finished turns kept in one hold, the latest. */
export const MAX_SECOND_TURNS = 6;
/**
 * Words that only acknowledge ("yeah", "mm-hmm"): said over a paused answer they resume it
 * instead of interrupting. Answer words ("yes", "sure", "right") are left out: they may answer
 * the agent's question.
 */
export const BACKCHANNEL_WORDS: readonly string[] = [
  'ok',
  'okay',
  'yeah',
  'mm',
  'mhm',
  'mm-hmm',
  'uh-huh',
  'got it',
];
/** Unducking ramps back up over this many frames, so the agent does not jump in. */
export const UNDUCK_RAMP_FRAMES = 3;

/** Never below this, whatever the echo floor (the old onset level). */
const MIN_ONSET_DBFS = -35;
/** How far the caller must rise over the loudest recent echo. */
const MARGIN_DB = 10;
/** Consecutive loud caller frames that make an onset (60 ms). */
const ONSET_FRAMES = 3;
export const ONSET_MS = ONSET_FRAMES * FRAME_MS;
/** Echo floor: the loudest caller frame among the last this many sampled frames (2 s of playout). */
const FLOOR_FRAMES = 2_000 / FRAME_MS;
/** A caller frame counts as echo evidence only this soon after an agent frame went out. */
const ECHO_RECENT_MS = 300;
/** Armed only once this much agent audio went out within WARM_WINDOW_MS: echo has been measured. */
const WARM_FRAMES = 1_000 / FRAME_MS;
const WARM_WINDOW_MS = 1_500;
/**
 * Once armed, one sampled frame raises the floor by at most this much. Real echo that grows is
 * still learned at 100 dB/s, but a caller's voice swelling over a few frames can no longer carry the
 * floor up with it, every frame just under the bar (staging device test, 2026-12-05).
 */
const MAX_RISE_DB = 2;
/**
 * A pause between sentences keeps the detector armed this long after it was last warm, once agent
 * audio goes out again: the floor still holds the echo measured just before. Re-warming instead
 * learned a caller who spoke as the agent resumed as echo (verify agent, 2026-12-05).
 */
const REARM_GRACE_MS = 2_000;
/** After an onset, the caller must go quiet this long before another one can fire. */
const QUIET_RESET_FRAMES = 300 / FRAME_MS;
/**
 * Speech guard: a frame is echo evidence only if nothing scored as speech from this long before it...
 */
const GUARD_AFTER_SPEECH_MS = 500;
/** ...to this long after it (the VAD runs behind the audio). */
const GUARD_LAG_MS = 200;
/** How far back `speechMsSince` can look: longer than any hold. */
const SPEECH_KEEP_MS = 10_000;

export interface CallerOnset {
  peakDbfs: number;
  floorDbfs: number;
}

/** What the detector saw just now (telemetry for a barge-in it did not duck). */
export interface DuckSnapshot {
  armed: boolean;
  frozen: boolean;
  floorDbfs: number;
  /** Loudest caller frame in the last SNAPSHOT_MS. */
  callerPeakDbfs: number;
  /** Longest run of caller frames over the bar in the last SNAPSHOT_MS. */
  longestLoudFrames: number;
}

const SNAPSHOT_FRAMES = 1_500 / FRAME_MS;

/**
 * Watches caller frames against the echo of the agent frames going out. Pure bookkeeping on the
 * times it is given; it decides nothing about the call.
 */
export class DuckDetector {
  /** Peaks of caller frames heard while the agent was audible (newest last). */
  private readonly floor: number[] = [];
  /** Times agent frames went out, newest last, at most WARM_FRAMES of them. */
  private readonly agentFrames: number[] = [];
  private loudRun = 0;
  /** Recent caller frames (peak, and whether it was over the bar), newest last. */
  private readonly recent: { peak: number; loud: boolean }[] = [];
  private fired = false;
  private lastLoud = false;
  private loudAt: number | undefined;
  private quietRun = 0;
  private frozen = false;
  /** Set: the caller's voice never raises the floor (`setSpeechGuard`). */
  private guard = false;
  /** Guarded frames still waiting to be sure they were not the start of speech. */
  private pending: { at: number; peak: number; armed: boolean }[] = [];
  /** When a frame last scored as speech, loud or not. */
  private speechAt: number | undefined;
  /** The latest onset scored as speech: a voice, whatever STT made of it. */
  private onsetSpeech = false;
  /** The loud frames that scored as speech, newest last. */
  private readonly loudSpeech: { at: number; prob: number }[] = [];
  /** Last time a full WARM_FRAMES of agent audio had gone out within WARM_WINDOW_MS. */
  private warmAt: number | undefined;

  /** An agent (TTS or tone) frame was handed to the transport. */
  agentFrame(now: number): void {
    this.agentFrames.push(now);
    if (this.agentFrames.length > WARM_FRAMES) this.agentFrames.shift();
  }

  /**
   * While the agent is ducked the caller frames are not echo evidence (the agent is quiet and the
   * caller is likely talking): the floor keeps its last value.
   */
  setFrozen(frozen: boolean): void {
    this.frozen = frozen;
  }

  /**
   * On: what scores as speech is the caller and never echo evidence. Without it each word said over
   * the agent raised the bar for the next one (-48 to -30 dBFS within 6 s, staging 2026-12-30), so a
   * caller had to get louder with every try.
   */
  setSpeechGuard(on: boolean): void {
    if (on === this.guard) return;
    this.guard = on;
    this.pending = [];
  }

  /** How much of the caller's audio since `since` was over the bar and scored `minProb` or more. */
  speechMsSince(since: number, minProb = VOICE_SPEECH_THRESHOLD): number {
    const frames = this.loudSpeech.filter(({ at, prob }) => at >= since && prob >= minProb);
    return frames.length * FRAME_MS;
  }

  /** The caller is still loud since the last onset (not yet quiet for 300 ms). */
  callerActive(): boolean {
    return this.fired;
  }

  /** The last caller frame was over the bar (telemetry: caller voice episodes). */
  lastFrameLoud(): boolean {
    return this.lastLoud;
  }

  /** When a caller frame was last over the bar. */
  lastLoudAt(): number | undefined {
    return this.loudAt;
  }

  /**
   * The agent goes on after a pause: still armed, however long it was. Past REARM_GRACE_MS the
   * detector would warm up again and learn a caller who speaks at the resume as echo.
   */
  keepArmed(now: number): void {
    if (this.warmAt !== undefined) this.warmAt = now;
  }

  /**
   * One caller frame, with the speech detector's latest probability when there is one. Returns the
   * onset when the caller's voice just rose over the echo.
   */
  callerFrame(now: number, peakDbfs: number, speechProb = 0): CallerOnset | undefined {
    const speech = speechProb >= VOICE_SPEECH_THRESHOLD;
    if (speech) {
      this.speechAt = now;
      this.pending = [];
      if (this.fired) this.onsetSpeech = true;
    }
    this.settlePending(now);
    const floorDbfs = this.floorDbfs();
    const threshold = Math.max(MIN_ONSET_DBFS, floorDbfs + MARGIN_DB);
    const loud = peakDbfs > threshold;
    this.lastLoud = loud;
    if (loud) this.loudAt = now;
    if (loud && speech) {
      this.loudSpeech.push({ at: now, prob: speechProb });
      while ((this.loudSpeech[0]?.at ?? now) < now - SPEECH_KEEP_MS) this.loudSpeech.shift();
    }
    this.recent.push({ peak: peakDbfs, loud });
    if (this.recent.length > SNAPSHOT_FRAMES) this.recent.shift();
    if (this.fired) {
      this.quietRun = loud ? 0 : this.quietRun + 1;
      if (this.quietRun >= QUIET_RESET_FRAMES) {
        this.fired = false;
        this.quietRun = 0;
      }
      return undefined;
    }
    const warm = this.warm(now);
    if (!loud || !warm) {
      this.loudRun = 0;
      // Before it is armed every frame is echo evidence (that is how the floor learns loud echo);
      // once armed, a loud frame is a candidate onset and never evidence.
      this.sample(now, peakDbfs, warm);
      return undefined;
    }
    this.loudRun += 1;
    if (this.loudRun < ONSET_FRAMES) return undefined;
    this.loudRun = 0;
    this.fired = true;
    this.onsetSpeech = speech;
    this.quietRun = 0;
    return { peakDbfs, floorDbfs };
  }

  snapshot(now: number): DuckSnapshot {
    let run = 0;
    let longest = 0;
    let peak = Number.NEGATIVE_INFINITY;
    for (const frame of this.recent) {
      peak = Math.max(peak, frame.peak);
      run = frame.loud ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    return {
      armed: this.warm(now),
      frozen: this.frozen,
      floorDbfs: this.floorDbfs(),
      callerPeakDbfs: peak,
      longestLoudFrames: longest,
    };
  }

  /**
   * An onset that turned out not to be the caller taking a turn (echo, noise, silence after it):
   * its level is echo. Once armed, loud frames are never sampled, so without this a jump in echo
   * (the agent or the phone getting louder) could never be learned and would duck again.
   */
  learnEcho(peakDbfs: number): void {
    if (this.guard && this.onsetSpeech) return;
    this.remember(peakDbfs);
  }

  private sample(now: number, peakDbfs: number, armed: boolean): void {
    if (this.frozen) return;
    const last = this.agentFrames[this.agentFrames.length - 1];
    if (last === undefined || now - last > ECHO_RECENT_MS) return;
    if (this.guard) {
      if (this.speechAt === undefined || now - this.speechAt > GUARD_AFTER_SPEECH_MS) {
        this.pending.push({ at: now, peak: peakDbfs, armed });
      }
      return;
    }
    // Warming up, any level is echo (loud speakerphone echo sets the bar at once). Armed, the floor
    // climbs at most MAX_RISE_DB a frame.
    this.remember(armed ? Math.min(peakDbfs, this.floorDbfs() + MAX_RISE_DB) : peakDbfs);
  }

  /** Frames no speech followed: they were echo. */
  private settlePending(now: number): void {
    for (
      let next = this.pending[0];
      next !== undefined && now - next.at >= GUARD_LAG_MS;
      next = this.pending[0]
    ) {
      this.pending.shift();
      this.remember(next.armed ? Math.min(next.peak, this.floorDbfs() + MAX_RISE_DB) : next.peak);
    }
  }

  private floorDbfs(): number {
    return this.floor.length === 0 ? MIN_ONSET_DBFS : Math.max(...this.floor);
  }

  private remember(peakDbfs: number): void {
    this.floor.push(peakDbfs);
    if (this.floor.length > FLOOR_FRAMES) this.floor.shift();
  }

  private warm(now: number): boolean {
    if (this.frozen) return false;
    const oldest = this.agentFrames[0];
    if (
      this.agentFrames.length >= WARM_FRAMES &&
      oldest !== undefined &&
      now - oldest <= WARM_WINDOW_MS
    ) {
      this.warmAt = now;
      return true;
    }
    const last = this.agentFrames[this.agentFrames.length - 1];
    return (
      this.warmAt !== undefined &&
      last !== undefined &&
      now - last <= ECHO_RECENT_MS &&
      now - this.warmAt <= REARM_GRACE_MS
    );
  }
}

/** Scales a frame from gain `from` to gain `to` across its samples (a linear ramp, no click). */
export function applyGain(frame: Int16Array, from: number, to: number): Int16Array {
  if (from === 1 && to === 1) return frame;
  const out = new Int16Array(frame.length);
  const n = frame.length;
  for (let i = 0; i < n; i += 1) {
    const gain = from + ((to - from) * (i + 1)) / n;
    out[i] = Math.max(-32768, Math.min(32767, Math.round((frame[i] ?? 0) * gain)));
  }
  return out;
}

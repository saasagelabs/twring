import { describe, expect, it } from 'vitest';

import type { AudioRoute } from '@twring/contracts';

import {
  MAX_TRIPS,
  RING_MS,
  VoiceIsolation,
  routeClass,
  type IsolationEvent,
  type IsolationMode,
  type PlainFrameInfo,
} from './isolation';
import { frameAt } from './isolation-replay';

const SILENCE = -90;
const NEAR = -24;

interface Step {
  plain?: number;
  clean?: number;
  speech?: boolean;
  agent?: boolean;
  overBar?: boolean;
  /** The duck detector heard an onset (default: as `overBar`). */
  active?: boolean;
}

/** Runs the two streams in step at 20 ms. Every frame object is unique, so order can be checked. */
function harness(route: AudioRoute | undefined, mode: IsolationMode = 'on') {
  const events: IsolationEvent[] = [];
  const clock = { now: 0 };
  const isolation = new VoiceIsolation({
    mode,
    startedAt: 0,
    ...(route !== undefined && { route }),
    onEvent: (event) => events.push(event),
  });
  const plainSent: Int16Array[] = [];
  const cleanSent: Int16Array[] = [];
  const toStt: Int16Array[] = [];
  const plain = (step: Step) => {
    const frame = frameAt(step.plain ?? SILENCE);
    plainSent.push(frame);
    const overEchoBar = step.overBar ?? (step.plain ?? SILENCE) > -35;
    const info: PlainFrameInfo = {
      overEchoBar,
      callerActive: step.active ?? overEchoBar,
      speechProb: (step.speech ?? (step.plain ?? SILENCE) > -45) ? 0.9 : 0.1,
      agentAudible: step.agent ?? false,
    };
    toStt.push(...isolation.plainFrame(clock.now, frame, info));
  };
  const clean = (step: Step) => {
    const frame = frameAt(step.clean ?? SILENCE);
    cleanSent.push(frame);
    toStt.push(...isolation.cleanFrame(clock.now, frame));
  };
  const run = (ms: number, step: Step = {}) => {
    for (let t = 0; t < ms; t += 20) {
      plain(step);
      clean(step);
      clock.now += 20;
    }
  };
  /** The caller speaks near the phone, then pauses: enough to be proven. */
  const prove = () => {
    run(600, { plain: NEAR, clean: NEAR });
    run(220);
  };
  return {
    isolation,
    events,
    clock,
    plainSent,
    cleanSent,
    toStt,
    plain,
    clean,
    run,
    prove,
    trips: () => events.filter((event) => event.type === 'tripped'),
    types: () => events.map((event) => event.type),
    plainInStt: () => toStt.filter((frame) => plainSent.includes(frame)),
  };
}

describe('VoiceIsolation: plain until proven', () => {
  it('counts only a phone at the ear as held', () => {
    expect(routeClass('earpiece')).toBe('held');
    expect(routeClass('headset')).toBe('held');
    for (const route of ['speaker', 'bluetooth', 'unknown', undefined] as const) {
      expect(routeClass(route)).toBe('open');
    }
  });

  it('starts on plain, passing every plain frame through and no cleaned one', () => {
    const h = harness('earpiece');
    h.run(5_000, { plain: -30, clean: SILENCE });
    expect(h.isolation.feed()).toBe('plain');
    expect(h.toStt).toEqual(h.plainSent);
    expect(h.toStt.every((frame, i) => frame === h.plainSent[i])).toBe(true);
    expect(h.events).toEqual([]);
  });

  it('takes the cleaned stream only after proof and a pause in it', () => {
    const h = harness('earpiece');
    h.run(180, { plain: NEAR, clean: NEAR });
    h.run(400);
    expect(h.isolation.feed()).toBe('plain'); // 9 matching frames prove nothing
    h.run(2_000, { plain: NEAR, clean: NEAR });
    expect(h.isolation.feed()).toBe('plain'); // proven, but mid-sentence
    h.run(180);
    expect(h.isolation.feed()).toBe('plain');
    h.run(20);
    expect(h.isolation.feed()).toBe('clean');
    expect(h.events).toMatchObject([{ type: 'promoted', route: 'held', tripsBefore: 0 }]);
    const before = h.toStt.length;
    h.run(200, { plain: NEAR, clean: NEAR });
    expect(h.toStt.slice(before)).toEqual(h.cleanSent.slice(-10));
  });

  it.each([
    ['removed', SILENCE],
    ['a garbled remainder', NEAR - 12],
  ])('never leaves plain for a far caller (%s)', (_name, clean) => {
    const h = harness('speaker');
    for (let i = 0; i < 10; i += 1) {
      h.run(2_000, { plain: NEAR, clean });
      h.run(500);
    }
    expect(h.events).toEqual([]);
    expect(h.toStt).toHaveLength(h.plainSent.length);
  });

  it('needs plain frames before any cleaned one counts', () => {
    const h = harness('earpiece');
    for (let i = 0; i < 50; i += 1) h.clean({ clean: NEAR });
    expect(h.toStt).toEqual([]);
    expect(h.isolation.summary(0).isolation_near_frames_max).toBe(0);
  });
});

describe('VoiceIsolation at the ear', () => {
  it('keeps a quieter background voice from STT while the caller goes on talking', () => {
    const h = harness('earpiece');
    h.prove();
    for (let i = 0; i < 10; i += 1) {
      h.run(2_500, { plain: NEAR - 10, clean: SILENCE });
      h.run(500, { plain: NEAR, clean: NEAR });
    }
    expect(h.isolation.feed()).toBe('clean');
    expect(h.trips()).toEqual([]);
    expect(h.isolation.summary(h.clock.now).isolation_bg_speech_s).toBeGreaterThan(20);
  });

  it('a quieter voice before the caller speaks again is not held against the proof', () => {
    const h = harness('earpiece');
    h.prove();
    h.run(2_000, { plain: NEAR - 8, clean: SILENCE });
    h.run(500, { plain: NEAR, clean: NEAR });
    h.run(10_000);
    expect(h.trips()).toEqual([]);
  });

  it('a missing first word is replayed though the next ones came through', () => {
    const h = harness('earpiece');
    h.prove();
    h.run(1_000);
    const from = h.plainSent.length;
    h.run(360, { plain: NEAR, clean: SILENCE });
    h.run(240);
    h.run(1_500, { plain: NEAR, clean: NEAR });
    expect(h.trips()).toMatchObject([{ reason: 'mismatch', lostMs: 0 }]);
    for (const frame of h.plainSent.slice(from, from + 18)) expect(h.toStt).toContain(frame);
  });

  it('steady noise is not, whether it was always there or starts later', () => {
    const noise: Step = { plain: -28, clean: SILENCE, speech: false };
    const always = harness('earpiece');
    always.run(3_000, noise);
    always.run(600, { plain: NEAR, clean: NEAR });
    always.run(20_000, noise);
    expect(always.types()).toEqual(['promoted']);
    const later = harness('earpiece');
    later.prove();
    later.run(20_000, noise);
    expect(later.types()).toEqual(['promoted']);
  });

  it("goes back to plain when the caller's own level is missing, replaying it once and in order", () => {
    const h = harness('earpiece');
    h.prove();
    h.run(1_000);
    const sentBefore = h.plainInStt().length;
    const from = h.plainSent.length;
    h.run(1_000, { plain: NEAR, clean: SILENCE });
    expect(h.isolation.feed()).toBe('plain');
    expect(h.trips()).toMatchObject([{ reason: 'mismatch', lostMs: 0, route: 'held' }]);
    const trip = h.trips()[0];
    // 400 ms of missing speech, judged 200 ms late.
    expect(trip).toMatchObject({ swallowedMs: 580 });
    // From 300 ms before the missing speech, then live: every plain frame, once, in order.
    const got = h.plainInStt().slice(sentBefore);
    expect(got).toHaveLength(15 + 50);
    expect(got.every((frame, i) => frame === h.plainSent[from - 15 + i])).toBe(true);
  });

  it('a loud missing caller is found behind a background voice', () => {
    const h = harness('earpiece');
    h.prove();
    h.run(2_000, { plain: NEAR - 14, clean: SILENCE });
    h.run(1_000, { plain: NEAR, clean: SILENCE });
    expect(h.trips()).toMatchObject([{ reason: 'mismatch', lostMs: 0 }]);
  });

  it('replays a missing one-word answer too, once it is over', () => {
    const h = harness('earpiece');
    h.prove();
    h.run(1_000);
    h.run(300, { plain: NEAR, clean: SILENCE }); // "yes"
    expect(h.trips()).toEqual([]);
    h.run(1_000);
    expect(h.trips()).toMatchObject([{ reason: 'mismatch', lostMs: 0 }]);
  });

  it('a click is no missing speech', () => {
    const h = harness('earpiece');
    h.prove();
    h.run(100, { plain: NEAR, clean: SILENCE });
    h.run(10_000);
    expect(h.trips()).toEqual([]);
  });

  it('is off for the call after removing the caller four times', () => {
    const h = harness('earpiece');
    for (let i = 0; i < 4; i += 1) {
      expect(h.isolation.locked()).toBe(false);
      h.run(2_000);
      h.prove();
      h.run(1_000, { plain: NEAR, clean: SILENCE });
    }
    expect(h.trips().map((trip) => trip.reason)).toEqual(Array(4).fill('mismatch'));
    expect(h.events.at(-1)).toEqual({ type: 'locked', reason: 'failures' });
    expect(h.isolation.locked()).toBe(true);
    h.prove();
    h.run(1_000);
    expect(h.isolation.feed()).toBe('plain');
    expect(h.isolation.summary(h.clock.now).isolation_final).toBe('locked');
  });

  it('stays on plain two seconds after a trip, however good the proof', () => {
    const h = harness('earpiece');
    h.prove();
    h.run(620, { plain: NEAR, clean: SILENCE });
    expect(h.isolation.feed()).toBe('plain');
    h.prove();
    expect(h.isolation.feed()).toBe('plain');
    h.run(1_300);
    expect(h.isolation.feed()).toBe('clean');
  });
});

describe.each(['earpiece', 'speaker', undefined] as const)(
  'VoiceIsolation: a voice under the caller, on %s',
  (route) => {
    const tv = (under: number): Step => ({ plain: NEAR - under, clean: SILENCE });
    const released = (h: ReturnType<typeof harness>) =>
      h.events.filter((event) => event.type === 'released');

    /** The caller's words over a television that was on before them and goes on. */
    const overTv = (h: ReturnType<typeof harness>, under: number) => {
      h.run(3_000, tv(under));
      h.run(600, { plain: NEAR, clean: NEAR });
      h.run(2_000, tv(under));
    };
    const heardSince = (h: ReturnType<typeof harness>, from: number) => {
      const heard = new Set(h.toStt);
      return h.plainSent.slice(from).some((frame) => heard.has(frame));
    };

    it.each([8, 12, 20])('%i dB under, a television talking on: STT never hears it', (under) => {
      const h = harness(route);
      overTv(h, under);
      expect(h.types()).toEqual(['promoted', 'kept_out']);
      const from = h.plainSent.length;
      for (let i = 0; i < 60; i += 1) {
        h.run(800, tv(under));
        h.run(i % 5 === 0 ? 2_500 : 200, { plain: NEAR - under - 25 });
        if (i % 7 === 0) h.run(1_000, { plain: NEAR, clean: NEAR });
      }
      expect(h.types()).toEqual(['promoted', 'kept_out']);
      h.run(8_000);
      expect(h.types()).toEqual(['promoted', 'kept_out', 'other_over']);
      expect(h.isolation.summary(h.clock.now).isolation_other_s).toBeGreaterThan(60);
      expect(heardSince(h, from)).toBe(false);
      expect(h.isolation.feed()).toBe('clean');
    });

    it("the agent's answers over it hide nothing: it is known at the caller's next words", () => {
      const h = harness(route);
      h.prove();
      h.run(1_000, tv(12));
      h.run(4_000, { plain: -28, clean: -28, agent: true, overBar: false });
      h.run(600, { plain: NEAR, clean: NEAR });
      h.run(1_500, tv(12));
      expect(h.types()).toEqual(['promoted', 'kept_out']);
    });

    it('once it was off for five seconds, a voice from further away is heard again', () => {
      const h = harness(route);
      overTv(h, 12);
      h.run(5_500);
      const from = h.plainSent.length;
      h.run(2_000, tv(12));
      h.run(1_500);
      expect(released(h)).toHaveLength(1);
      const said = h.plainSent.slice(from, from + 100);
      expect(h.toStt.filter((frame) => said.includes(frame))).toEqual(said);
    });

    it.each([9_000, 20_000])('somebody further away talking for %i ms loses nothing', (ms) => {
      const h = harness(route);
      h.prove();
      h.run(1_000);
      const from = h.plainSent.length;
      h.run(ms, tv(14));
      expect(h.trips()).toMatchObject([{ reason: 'unsure', lostMs: 0 }]);
      const said = h.plainSent.slice(from);
      expect(h.toStt.filter((frame) => said.includes(frame))).toEqual(said);
    });

    it('nor over noise that hides that they stopped', () => {
      const h = harness(route);
      h.prove();
      const from = h.plainSent.length;
      h.run(2_000, tv(14));
      h.run(7_000, { plain: NEAR - 20, clean: SILENCE, speech: false });
      expect(h.trips()).toMatchObject([{ reason: 'unsure', lostMs: 0 }]);
      for (const frame of h.plainSent.slice(from, from + 100)) expect(h.toStt).toContain(frame);
    });

    it('a television loud at times never ends isolation', () => {
      const h = harness(route);
      overTv(h, 12);
      for (let i = 0; i < 8; i += 1) {
        h.run(1_000, tv(0));
        h.run(3_000, tv(12));
        overTv(h, 12);
      }
      expect(h.trips().length).toBeGreaterThan(4);
      expect(h.isolation.locked()).toBe(false);
    });

    it('one that says something and waits is heard, once and in order, and isolation goes on', () => {
      const h = harness(route);
      h.prove();
      h.run(1_000);
      for (let i = 0; i < 3; i += 1) {
        const from = h.plainSent.length;
        h.run(2_500, tv(14));
        expect(released(h)).toHaveLength(i);
        h.run(1_500);
        expect(released(h)).toHaveLength(i + 1);
        const said = h.plainSent.slice(from, from + 125);
        const got = h.toStt.filter((frame) => said.includes(frame));
        expect(got).toEqual(said);
        expect(got.every((frame, k) => frame === said[k])).toBe(true);
      }
      expect(h.isolation.feed()).toBe('clean');
      expect(h.trips()).toEqual([]);
      expect(new Set(h.plainInStt()).size).toBe(h.plainInStt().length);
    });

    it('a "hello?" of 200 ms counts, a click does not', () => {
      const h = harness(route);
      h.prove();
      h.run(120, tv(8));
      h.run(3_000);
      expect(released(h)).toEqual([]);
      h.run(200, tv(8));
      h.run(1_500);
      expect(released(h)).toHaveLength(1);
    });

    it('so does a whisper the speech model does not know', () => {
      const h = harness(route);
      h.run(3_000, { plain: -60 });
      h.prove();
      h.run(600, { plain: -34, clean: SILENCE, speech: false });
      h.run(1_500, { plain: -60 });
      expect(released(h)).toHaveLength(1);
    });

    it('under the agent’s voice nobody can be said to have stopped', () => {
      const h = harness(route);
      h.prove();
      h.run(1_000, tv(12));
      h.run(4_000, { plain: -28, clean: SILENCE, agent: true, overBar: false });
      expect(h.types()).toEqual(['promoted']);
      h.run(1_500);
      expect(released(h)).toHaveLength(1);
    });

    it('silence after the caller ends nothing', () => {
      const h = harness(route);
      h.prove();
      h.run(60_000);
      expect(h.types()).toEqual(['promoted']);
    });

    it('never replays plain audio STT already had', () => {
      const h = harness(route);
      h.run(600, { plain: NEAR, clean: NEAR });
      h.run(4_000, { plain: NEAR, clean: SILENCE }); // promoted 200 ms into it
      expect(h.trips()).toMatchObject([{ reason: 'mismatch', lostMs: 0 }]);
      expect(new Set(h.plainInStt()).size).toBe(h.plainInStt().length);
    });
  },
);

describe('VoiceIsolation route changes', () => {
  it('to the loudspeaker: plain at once, and proof starts over', () => {
    const h = harness('earpiece');
    h.prove();
    h.run(1_000);
    h.toStt.push(...h.isolation.routeChanged(h.clock.now, 'speaker'));
    expect(h.isolation.feed()).toBe('plain');
    expect(h.trips()).toMatchObject([{ reason: 'route', lostMs: 0 }]);
    expect(h.toStt.slice(-15)).toEqual(h.plainSent.slice(-15));
    h.run(5_000);
    expect(h.types()).toEqual(['promoted', 'tripped']);
  });

  it('to the loudspeaker before promotion: the proof made at the ear is gone', () => {
    const h = harness('earpiece');
    h.run(600, { plain: NEAR, clean: NEAR });
    expect(h.isolation.routeChanged(h.clock.now, 'speaker')).toEqual([]);
    h.run(1_000);
    expect(h.events).toEqual([]);
  });

  it('to the ear: the proof is kept', () => {
    const h = harness('speaker');
    h.prove();
    expect(h.isolation.routeChanged(h.clock.now, 'earpiece')).toEqual([]);
    h.run(10_000);
    expect(h.isolation.feed()).toBe('clean');
    expect(h.trips()).toEqual([]);
  });

  it('the first report of a loudspeaker is no change', () => {
    const h = harness(undefined);
    h.prove();
    expect(h.isolation.routeChanged(h.clock.now, 'speaker')).toEqual([]);
    expect(h.isolation.feed()).toBe('clean');
  });
});

describe('VoiceIsolation while the agent speaks', () => {
  const echo: Step = { plain: -28, clean: -28, agent: true, overBar: false };

  it("the agent's echo in the cleaned stream proves nothing", () => {
    const h = harness('speaker');
    for (let i = 0; i < 5; i += 1) {
      h.run(2_000, echo);
      h.run(400, { agent: true });
    }
    expect(h.events).toEqual([]);
    expect(h.isolation.summary(0).isolation_near_frames_max).toBe(0);
  });

  it('nor does echo that rises over the bar now and then', () => {
    const h = harness('speaker');
    h.run(2_000, { ...echo, overBar: true, active: false });
    h.run(400, { agent: true });
    expect(h.events).toEqual([]);
    // It is in both streams all the same, so nothing is missing from the cleaned one.
    const ear = harness('earpiece');
    ear.prove();
    ear.run(5_000, { ...echo, overBar: true, active: false });
    expect(ear.trips()).toEqual([]);
  });

  it('a caller louder than the echo does', () => {
    const h = harness('speaker');
    h.run(600, { ...echo, plain: -15, clean: -16, overBar: true });
    h.run(400, { agent: true });
    expect(h.types()).toEqual(['promoted']);
  });

  it('removed echo is no missing speech; a missing barge-in takes longer to tell', () => {
    const h = harness('earpiece');
    h.prove();
    h.run(5_000, { ...echo, clean: SILENCE });
    expect(h.trips()).toEqual([]);
    h.run(600, { plain: NEAR, clean: SILENCE, agent: true, overBar: true });
    expect(h.trips()).toEqual([]);
    h.run(200, { plain: NEAR, clean: SILENCE, agent: true, overBar: true });
    expect(h.trips()).toMatchObject([{ reason: 'mismatch', lostMs: 0 }]);
  });

  it('with no agent to hear, a caller under the bar still counts as missing', () => {
    const h = harness('earpiece');
    h.run(600, { plain: -38, clean: -38 });
    h.run(220);
    h.run(1_000, { plain: -38, clean: SILENCE, overBar: false });
    expect(h.trips()).toMatchObject([{ reason: 'mismatch' }]);
  });
});

describe('VoiceIsolation health', () => {
  it('a stalled cleaned stream: plain from where it stopped, and it may come back', () => {
    const h = harness('earpiece');
    h.prove();
    h.run(1_000);
    const from = h.plainSent.length;
    for (let i = 0; i < 20; i += 1) {
      h.plain({ plain: NEAR });
      h.clock.now += 20;
    }
    expect(h.trips()).toMatchObject([{ reason: 'stall', lostMs: 0 }]);
    for (const frame of h.plainSent.slice(from)) expect(h.toStt).toContain(frame);
    expect(h.isolation.locked()).toBe(false);
  });

  /** Pseudo-random, the same every run. */
  const random = (seed: number) => () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };

  /** A caller speaking and pausing for random times in these ranges, one level per 20 ms. */
  const speech = (seed: number, talk: [number, number], pause: [number, number], ms: number) => {
    const next = random(seed);
    const levels: number[] = [];
    while (levels.length * 20 < ms) {
      const span = ([from, to]: [number, number]) => (from + next() * (to - from)) / 20;
      for (let i = span(talk); i > 0; i -= 1) levels.push(NEAR);
      for (let i = span(pause); i > 0; i -= 1) levels.push(SILENCE);
    }
    return levels;
  };

  /**
   * A call as the transport runs it. At `at` the cleaned stream goes wrong for good: `late` by
   * `byMs`, or that much sound skipped (`byMs` of frames missing). A reopened stream is a sound one.
   */
  const call = (
    route: AudioRoute,
    levels: number[],
    fault: { kind: 'late' | 'skip'; at: number; byMs: number },
  ) => {
    const h = harness(route);
    const oldFrames = new Set<Int16Array>();
    /** Cleaned frames that came on time, by what was said when. */
    const onTime = new Map<number, Int16Array>();
    let fresh = false;
    levels.forEach((level, i) => {
      const now = i * 20;
      h.plain({ plain: level });
      fresh ||= h.types().includes('reopen');
      if (fresh || now < fault.at) {
        h.clean({ clean: level });
        onTime.set(i, h.cleanSent.at(-1)!);
      }
      if (!fresh && now >= fault.at + fault.byMs) {
        h.clean({ clean: fault.kind === 'late' ? levels[i - fault.byMs / 20]! : level });
        if (fault.kind === 'late') oldFrames.add(h.cleanSent.at(-1)!);
      }
      h.clock.now += 20;
    });
    const heard = new Set(h.toStt);
    const lateHeard = [...oldFrames].filter((frame) => heard.has(frame));
    /** What the caller said that reached STT neither as plain nor as cleaned audio. */
    const missing = levels.filter((level, i) => {
      const clean = onTime.get(i);
      return (
        level === NEAR && !heard.has(h.plainSent[i]!) && !(clean !== undefined && heard.has(clean))
      );
    });
    return { ...h, lateHeard, missing };
  };

  const PATTERNS: [string, [number, number], [number, number]][] = [
    ['short words', [200, 450], [300, 700]],
    ['mixed', [200, 2_500], [220, 2_500]],
    ['long sentences', [400, 3_000], [250, 1_500]],
  ];

  describe.each(['speaker', 'earpiece'] as const)('on %s', (route) => {
    it.each(PATTERNS)('a late stream is replaced and never heard: %s', (_name, talk, pause) => {
      for (const byMs of [400, 600, 1_000, 1_500]) {
        for (let seed = 1; seed <= 20; seed += 1) {
          const levels = speech(seed, talk, pause, 60_000);
          const h = call(route, levels, { kind: 'late', at: 5_000, byMs });
          expect(h.lateHeard).toEqual([]);
          expect(h.types().filter((type) => type === 'reopen')).toHaveLength(1);
          expect(h.types().slice(h.types().indexOf('reopen'))).toContain('promoted');
          expect(h.trips().every((trip) => trip.lostMs === 0)).toBe(true);
          expect(h.missing).toEqual([]);
        }
      }
    });

    it('one that skipped sound is replaced too, and the call isolated again', () => {
      const levels = speech(3, [400, 3_000], [250, 1_500], 30_000);
      const h = call(route, levels, { kind: 'skip', at: 5_000, byMs: 600 });
      expect(h.types().filter((type) => type === 'reopen')).toHaveLength(1);
      expect(h.types().slice(h.types().indexOf('reopen'))).toContain('promoted');
      expect(h.isolation.summary(h.clock.now)).toMatchObject({
        isolation_behinds: 1,
        isolation_lost_ms: 0,
      });
    });
  });

  it.each(['speaker', 'earpiece'] as const)(
    'sound missing here and there while the caller speaks, on %s: all of it is replayed',
    (route) => {
      for (let seed = 1; seed <= 20; seed += 1) {
        const h = harness(route);
        h.prove();
        const levels = speech(seed, [800, 2_500], [250, 700], 4_000);
        const from = h.plainSent.length;
        const answered = new Set<number>();
        levels.forEach((level, i) => {
          h.plain({ plain: level });
          if (i % 3 !== 0 && !h.types().includes('reopen')) {
            h.clean({ clean: level });
            if (h.isolation.feed() === 'clean') answered.add(i);
          }
          h.clock.now += 20;
        });
        expect(h.trips()[0]).toMatchObject({ reason: 'behind', lostMs: 0 });
        const heard = new Set(h.toStt);
        const lost = levels.filter(
          (level, i) => level === NEAR && !heard.has(h.plainSent[from + i]!) && !answered.has(i),
        );
        // What is missing before the backlog counts as growing (100 ms, five frames) is accepted.
        expect(lost.length).toBeLessThanOrEqual(5);
      }
    },
  );

  it('an old small gap does not make a later replay longer', () => {
    const h = harness('earpiece');
    h.prove();
    // 200 ms skipped: too little to act on, and never made up.
    for (let i = 0; i < 10; i += 1) {
      h.plain({});
      h.clock.now += 20;
    }
    h.run(20_000);
    for (let i = 0; !h.types().includes('reopen'); i += 1) {
      h.plain({ plain: NEAR });
      if (i % 3 !== 0) h.clean({ clean: NEAR });
      h.clock.now += 20;
    }
    expect(h.trips()).toMatchObject([{ reason: 'behind', lostMs: 0 }]);
    expect(h.trips()[0]!.replayMs).toBeLessThan(2_000);
  });

  it('one that falls behind before the first proof is replaced as well', () => {
    const h = harness('earpiece');
    h.run(100);
    for (let i = 0; i < 80; i += 1) {
      h.plain({});
      h.clock.now += 20;
    }
    expect(h.types()).toEqual(['reopen']);
    h.prove();
    expect(h.types()).toEqual(['reopen', 'promoted']);
  });

  it('one that keeps falling behind is off for the call the fifth time', () => {
    const h = harness('earpiece');
    const fall = () => {
      h.run(100);
      for (let i = 0; i < 80; i += 1) {
        h.plain({});
        h.clock.now += 20;
      }
    };
    for (let i = 0; i < 4; i += 1) fall();
    expect(h.types()).toEqual(['reopen', 'reopen', 'reopen', 'reopen']);
    fall();
    expect(h.events.at(-1)).toEqual({ type: 'locked', reason: 'behind' });
  });

  it('an ended one is off for the call, on plain and on cleaned', () => {
    const early = harness('earpiece');
    early.run(100);
    expect(early.isolation.cleanEnded(early.clock.now)).toEqual([]);
    expect(early.types()).toEqual(['locked']);

    const h = harness('earpiece');
    h.prove();
    for (let i = 0; i < 5; i += 1) {
      h.plain({ plain: NEAR });
      h.clock.now += 20;
    }
    const replay = h.isolation.cleanEnded(h.clock.now);
    expect(replay.slice(-5)).toEqual(h.plainSent.slice(-5));
    expect(h.types()).toEqual(['promoted', 'tripped', 'locked']);
    expect(h.isolation.cleanEnded(h.clock.now)).toEqual([]);
  });

  it('is off for the call after too many trips', () => {
    const h = harness('earpiece');
    for (let i = 0; i < MAX_TRIPS + 5; i += 1) {
      h.prove();
      // The cleaned stream hangs for 320 ms, then catches up.
      for (let t = 0; t < 16; t += 1) {
        h.plain({});
        h.clock.now += 20;
      }
      for (let t = 0; t < 16; t += 1) h.clean({});
      h.run(2_000);
    }
    expect(h.trips()).toHaveLength(MAX_TRIPS);
    expect(h.trips().every((event) => event.reason === 'stall')).toBe(true);
    expect(h.events.at(-1)).toEqual({ type: 'locked', reason: 'trip_cap' });
  });

  it('muting (no frames in either stream) changes nothing', () => {
    const h = harness('earpiece');
    h.prove();
    h.clock.now += 60_000;
    h.run(200);
    h.clock.now += 60_000;
    h.run(200, { plain: NEAR, clean: NEAR });
    expect(h.trips()).toEqual([]);
    expect(h.isolation.feed()).toBe('clean');
  });

  it('a new track starts over on plain, with what was held back', () => {
    const h = harness('earpiece');
    h.prove();
    h.run(300, { plain: NEAR, clean: SILENCE });
    const replay = h.isolation.restarted(h.clock.now);
    expect(replay.slice(-15)).toEqual(h.plainSent.slice(-15));
    expect(h.trips()).toMatchObject([{ reason: 'restart', lostMs: 0 }]);
    expect(h.isolation.retainedState()).toEqual({ ring: 0, levels: 0 });
    h.run(3_000);
    expect(h.isolation.feed()).toBe('plain');
    h.prove();
    expect(h.isolation.feed()).toBe('clean');
  });

  it('keeps bounded state over an hour', () => {
    const h = harness('earpiece');
    let levels = 0;
    for (let i = 0; i < 600; i += 1) {
      h.run(3_000, { plain: NEAR, clean: NEAR });
      h.run(3_000, { plain: NEAR - 10, clean: SILENCE });
      const state = h.isolation.retainedState();
      expect(state.ring).toBeLessThanOrEqual(RING_MS / 20 + 1);
      levels = Math.max(levels, state.levels!);
      h.toStt.length = 0;
      h.plainSent.length = 0;
      h.cleanSent.length = 0;
    }
    expect(levels).toBeLessThan(1_300);
  });
});

describe('VoiceIsolation in shadow mode', () => {
  it('decides the same, and STT always hears plain', () => {
    const script = (h: ReturnType<typeof harness>) => {
      h.prove();
      h.run(1_000);
      h.run(1_000, { plain: NEAR, clean: SILENCE });
      h.run(2_000);
      h.prove();
      h.toStt.push(...h.isolation.routeChanged(h.clock.now, 'speaker'));
      h.run(500);
      h.toStt.push(...h.isolation.cleanEnded(h.clock.now));
      h.run(500);
    };
    const on = harness('earpiece');
    const shadow = harness('earpiece', 'shadow');
    script(on);
    script(shadow);
    expect(shadow.events).toEqual(on.events);
    expect(shadow.types()).toEqual(['promoted', 'tripped', 'promoted', 'tripped', 'locked']);
    expect(shadow.toStt).toHaveLength(shadow.plainSent.length);
    expect(shadow.toStt.every((frame, i) => frame === shadow.plainSent[i])).toBe(true);
    expect(shadow.isolation.summary(0).isolation_mode).toBe('shadow');
  });
});

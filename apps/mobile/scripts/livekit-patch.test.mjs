import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { describe, expect, it } from 'vitest';

// Our fixes to livekit-client live in one pnpm patch (patches/livekit-client@2.22.3.patch). These
// tests run the code the app actually ships. Metro bundles only dist/livekit-client.esm.mjs
// (checked with `expo export --dev`), so the minified UMD build is left alone. pnpm refuses an
// unused patch, so a livekit-client upgrade must revisit this file.

// TWRING-APP-3: React Native's AbortSignal can abort with no reason, and getAbortReasonAsString
// then ran `'toString' in undefined`, which throws inside the connect abort handler, so a
// cancelled connect never closed or settled.
const require = createRequire(import.meta.url);
const dist = dirname(require.resolve('livekit-client'));

/** The shipped getAbortReasonAsString, called with a signal that aborted with `reason`. */
function shippedHelper() {
  const source = readFileSync(join(dist, 'livekit-client.esm.mjs'), 'utf8');
  const start = source.indexOf('function getAbortReasonAsString(');
  const end = source.indexOf('\nfunction ', start + 1);
  expect(start).toBeGreaterThan(-1);
  class FakeAbortSignal {
    constructor(reason) {
      this.reason = reason;
    }
  }
  const helper = runInNewContext(`(${source.slice(start, end)})`, {
    AbortSignal: FakeAbortSignal,
    Error,
  });
  return (reason, fallback) => helper(new FakeAbortSignal(reason), fallback);
}

describe('livekit-client abort reason (patched)', () => {
  const describeReason = shippedHelper();

  it('uses the fallback when the signal aborted with no reason', () => {
    expect(describeReason(undefined, 'Abort handler called')).toBe('Abort handler called');
  });

  it('still describes string, error and other reasons', () => {
    expect(describeReason('user left', 'x')).toBe('user left');
    expect(describeReason(new Error('timed out'), 'x')).toBe('timed out');
    expect(describeReason(42, 'x')).toBe('42');
  });
});

// TWRING-APP-4: when the server asks for more media sections, livekit-client renegotiates without a
// catch. If the call has just ended, negotiate() rejects with "PC manager is closed" and the
// rejection escapes unhandled. The patch logs it, as livekit's other negotiate() calls do.
/** The shipped onMediaSectionsRequirement handler, bound to `engine`. */
function shippedMediaSectionsHandler(engine) {
  const source = readFileSync(join(dist, 'livekit-client.esm.mjs'), 'utf8');
  const start = source.indexOf('this.client.onMediaSectionsRequirement = ');
  expect(start).toBeGreaterThan(-1);
  const arrow = source.indexOf('requirement =>', start);
  const end = source.indexOf('\n    };', arrow) + '\n    }'.length;
  const make = runInNewContext(`(function () { return ${source.slice(arrow, end)}; })`, {});
  return make.call(engine);
}

describe('livekit-client media sections renegotiation (patched)', () => {
  it('keeps a renegotiation that fails after hang-up from escaping unhandled', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const logged = [];
    const closed = new Error('PC manager is closed');
    const handler = shippedMediaSectionsHandler({
      addMediaSections: () => undefined,
      negotiate: () => Promise.reject(closed),
      log: { error: (e) => logged.push(e), warn: (e) => logged.push(e) },
    });
    try {
      handler({ numAudios: 1, numVideos: 0 });
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(logged).toEqual([closed]);
  });
});

// A call left in the background on Android showed "Reconnecting..." for about 2 s on return although
// the audio never dropped (Moto g86, 2026-12-08). React Native stops JS timers on Android while the
// activity is paused, so the signal ping interval sends nothing and the ping timeout cannot fire. On
// return every overdue timer fires in one batch: one catch-up ping goes out, then the timeout fires
// before its pong can arrive, and livekit closes a healthy signal connection ("ping timeout"), which
// the call screen shows as Reconnecting. The patch closes only after pings actually went unanswered.

/**
 * Timers like React Native's on Android: they fire only when `run` is called, every overdue one in
 * order of its due time, and an interval fires once and is re-armed from the current time.
 */
function rnTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const add = (fn, ms, repeat) => {
    const id = nextId++;
    timers.set(id, { fn, ms, repeat, due: now + ms });
    return id;
  };
  const run = (at) => {
    now = at;
    for (;;) {
      const next = [...timers.entries()]
        .filter(([, timer]) => timer.due <= now)
        .sort((a, b) => a[1].due - b[1].due)[0];
      if (next === undefined) return;
      const [id, timer] = next;
      if (timer.repeat) timer.due = now + timer.ms;
      else timers.delete(id);
      timer.fn();
    }
  };
  return {
    now: () => now,
    CriticalTimers: {
      setTimeout: (fn, ms) => add(fn, ms, false),
      setInterval: (fn, ms) => add(fn, ms, true),
      clearTimeout: (id) => timers.delete(id),
      clearInterval: (id) => timers.delete(id),
    },
    /** The app in front until `to`: timers fire on time along the way. */
    foreground(to) {
      for (let t = now + 100; t <= to; t += 100) run(t);
    },
    /** The app in the background until `at`, then back in front: overdue timers fire in one batch. */
    background(at) {
      run(at);
    },
  };
}

/**
 * The shipped SignalClient ping methods on a fake client: 15 s timeout, 5 s interval. While the
 * server is `up`, each ping is answered 100 ms later.
 */
function shippedPing(timers) {
  const source = readFileSync(join(dist, 'livekit-client.esm.mjs'), 'utf8');
  const start = source.indexOf('  resetPingTimeout() {');
  const end = source.indexOf('  clearPingInterval() {', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  class FakeDate {
    static now() {
      return timers.now();
    }
    toUTCString() {
      return 'then';
    }
  }
  const Methods = runInNewContext(`(class {\n${source.slice(start, end)}\n})`, {
    CriticalTimers: timers.CriticalTimers,
    Date: FakeDate,
  });
  const server = { up: true };
  const closes = [];
  const client = Object.assign(new Methods(), {
    pingTimeoutDuration: 15,
    pingIntervalDuration: 5,
    log: { warn: () => undefined, debug: () => undefined, info: () => undefined },
    clearPingInterval: () => undefined,
    handleOnClose: (reason) => closes.push(reason),
    sendPing() {
      if (server.up) timers.CriticalTimers.setTimeout(() => client.resetPingTimeout(), 100);
    },
  });
  return { client, server, closes, timers };
}

describe('livekit-client ping timeout after Android background (patched)', () => {
  it('keeps a healthy connection open when timers were frozen in the background', () => {
    const { client, closes, timers } = shippedPing(rnTimers());
    client.startPingInterval();
    timers.foreground(6_000);
    timers.background(30_000); // 24 s away: no ping went out, the timeout is long overdue
    timers.foreground(60_000);
    expect(closes).toEqual([]);
  });

  it('still closes when the server stopped answering while the app was away', () => {
    const { client, server, closes, timers } = shippedPing(rnTimers());
    client.startPingInterval();
    timers.foreground(6_000);
    server.up = false;
    timers.background(30_000);
    expect(closes).toEqual([]);
    timers.foreground(44_900);
    expect(closes).toEqual([]);
    timers.foreground(45_000); // two pings unanswered since the return
    expect(closes).toEqual(['ping timeout']);
  });

  it('closes on time when the app stayed in front', () => {
    const { client, server, closes, timers } = shippedPing(rnTimers());
    client.startPingInterval();
    timers.foreground(6_000); // last pong at 5.1 s
    server.up = false;
    timers.foreground(20_000);
    expect(closes).toEqual([]);
    timers.foreground(20_100); // 15 s after the last pong, as before the patch
    expect(closes).toEqual(['ping timeout']);
  });
});

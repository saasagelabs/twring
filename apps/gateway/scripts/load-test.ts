/**
 * Capacity check: how many calls at once one server
 * carries.
 *
 *   pnpm --filter @twring/gateway run load:test -- --calls 4,8,12,16,20 --turns 3 [--settings F|-]
 *   pnpm --filter @twring/gateway run load:test -- --gateway-url https://gw.example.test
 *     --calls 10,25,50,100 --hold-seconds 180 --gap-seconds 5-15 --rest-seconds 120
 *     [--gateway-log copied-gateway.log]   (one command line)
 *
 * Flags: --calls N,N (steps), --turns N (turns per call, default 3), --port N (local child),
 * --gateway PATH (built gateway), --gateway-log PATH, --settings FILE|-, and for remote runs:
 *   --gateway-url URL    drive a gateway already running on another machine (no local child).
 *                        It must run the test-line settings (testLineEnv in lib/harness.ts).
 *                        twring.com names other than staging ones are refused.
 *   --gateway-log PATH   remote mode: a copy of the remote gateway's JSON log, kept fresh by the
 *                        operator (for example an scp loop every 5 s). Without it the gateway's
 *                        own reply time is not judged. Gateway CPU is never read remotely: take
 *                        it from pidstat on the gateway box; it is left out of pass or fail.
 *   --hold-seconds N     after every call of a step has joined, each call repeats turns with a
 *                        random gap until N seconds pass, then hangs up (instead of --turns).
 *   --gap-seconds A-B    the random gap between turns in hold mode (default 5-15).
 *   --rest-seconds N     pause between steps (default 5).
 * Each step's JSON line includes peakLiveCalls, the most calls live at the same moment.
 *
 * Starts the built gateway (dist/main.js) as a child on the test line (built-in fake agent,
 * CORD_ENV=development, AUTH_MODE=dev, its own empty data folder), then joins N simulated phones
 * from this process. Each phone speaks pre-voiced lines through LiveKit and times the reply from
 * the end of its speech to the first audible reply frame, and the longest stall between reply
 * frames. The child's CPU is sampled every second from /proc (Linux). Each step prints one JSON
 * line (see load-test-report.ts) and the run stops at the first step that fails a budget.
 *
 * Real LiveKit minutes and Deepgram usage: run on staging, never against production. It refuses
 * an env file whose CORD_ENV is production or whose public URL is api.twring.com.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { deepgramConfig, loadGatewayEnv } from '@twring/config/gateway';
import { GATEWAY_IDENTITY } from '@twring/contracts';
import {
  AudioFrame,
  AudioStream,
  RoomEvent,
  TrackKind,
  dispose,
  type RemoteTrack,
} from '@livekit/rtc-node';

import { FRAME_MS, SAMPLE_RATE, SAMPLES_PER_FRAME, peakDbfs } from '../src/audio/pcm';

import {
  Barrier,
  LiveCalls,
  UsageError,
  baselineFailure,
  holdTurns,
  settleJoin,
  parseLoadTestArgs,
  type LoadTestOptions,
} from './lib/load-plan';
import {
  arg,
  isProduction,
  joinCall,
  now,
  readEnvFile,
  readGatewayLog as readLog,
  sleep,
  startGateway as spawnGateway,
  testLineEnv,
  waitReady as waitHealthy,
} from './lib/harness';
import { voiceLine } from './lib/voice';
import {
  serverReplyTimes,
  summarize,
  type CallOutcome,
  type CpuSample,
  type LoadReport,
  type TurnSample,
} from './load-test-report';

const LINES = [
  'Hello, can you hear me?',
  'What is the capital of France?',
  'Tell me a short fact about the moon.',
];
const AUDIBLE_DBFS = -45;
const REPLY_TIMEOUT_MS = 15_000;
const REPLY_END_SILENCE_MS = 1500;
const CALL_STAGGER_MS = 250;

// --- arguments and environment -------------------------------------------------------------

let options: LoadTestOptions;
try {
  options = parseLoadTestArgs(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  console.error(`${error.message}. See the top of scripts/load-test.ts for the flags.`);
  process.exit(2);
}
const { steps, turnsPerCall, port } = options;
const remote = options.gatewayUrl !== undefined;
const gatewayPath = arg('gateway') ?? join(import.meta.dirname, '..', 'dist', 'main.js');

const envFile = arg('settings');
const baseEnv: Record<string, string | undefined> = {
  ...process.env,
  ...(envFile !== undefined && readEnvFile(envFile)),
};
if (isProduction(baseEnv)) {
  console.error('Refusing to load-test with production settings. Use staging.');
  process.exit(2);
}

const childEnv = testLineEnv(baseEnv, port, 'agent');
const deepgram = deepgramConfig(loadGatewayEnv(childEnv));
if (deepgram === undefined) {
  console.error('DEEPGRAM_API_KEY is needed to voice the callers.');
  process.exit(2);
}

const base = options.gatewayUrl ?? `http://127.0.0.1:${port}`;

// --- the gateway child and its CPU ---------------------------------------------------------

const gatewayLog = remote
  ? options.gatewayLog
  : (options.gatewayLog ?? join(childEnv.CORD_DATA_DIR!, 'gateway.log'));
/** Whether the gateway's own reply time can be judged: a local log, or a remote copy. */
const gatewayTiming = gatewayLog !== undefined;
const startGateway = () => spawnGateway(gatewayPath, childEnv, gatewayLog!);
/** The gateway's log; a remote copy that has not arrived yet reads as empty. */
const readGatewayLog = () =>
  gatewayLog === undefined || !existsSync(gatewayLog) ? [] : readLog(gatewayLog);
const waitReady = () => waitHealthy(base);

/** CPU ticks (user + system) of a process, from /proc; undefined off Linux. */
function cpuTicks(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(fields[11]) + Number(fields[12]);
  } catch {
    return undefined;
  }
}

function sampleCpu(pid: number, into: CpuSample[]): () => void {
  let last = { ticks: cpuTicks(pid), at: now() };
  const timer = setInterval(() => {
    const ticks = cpuTicks(pid);
    const at = now();
    if (ticks !== undefined && last.ticks !== undefined) {
      const seconds = (at - last.at) / 1000;
      into.push({ at, percentOfOneCore: (100 * (ticks - last.ticks)) / 100 / seconds });
    }
    last = { ticks, at };
  }, 1000);
  return () => clearInterval(timer);
}

// --- one simulated phone -------------------------------------------------------------------

/** How long a joined call waits for the rest of its step before holding anyway. */
const BARRIER_TIMEOUT_MS = 120_000;
const SILENCE = new Int16Array(SAMPLES_PER_FRAME);
/** Ctrl-C: the first one stops the run and hangs up every call, the second exits at once. */
const interrupt = new AbortController();
/** Hang-ups of the calls live right now, so an interrupted run can end them. */
const hangUps = new Set<() => Promise<void>>();
/** The whole Ctrl-C cleanup, so a stuck hang-up cannot keep the process alive. */
const CLEANUP_LIMIT_MS = 10_000;

async function runPhone(
  callIndex: number,
  user: string,
  voices: Int16Array[],
  turns: TurnSample[],
  callIds: Set<string>,
  barrier: Barrier,
  live: LiveCalls,
): Promise<CallOutcome> {
  // One call per user: each phone is its own development user (x-cord-dev-user, auth.ts).
  const as = { 'x-cord-dev-user': user };
  // The gateway's track can arrive while joining, before the speaker below is set up.
  let gatewayTrack: RemoteTrack | undefined;
  let speaker: ((track: RemoteTrack) => void) | undefined = undefined;
  const joined = await settleJoin(() =>
    joinCall(base, as, (room) => {
      room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub, participant) => {
        if (participant.identity !== GATEWAY_IDENTITY || track.kind !== TrackKind.KIND_AUDIO) {
          return;
        }
        gatewayTrack = track;
        speaker?.(track);
      });
    }),
  );
  if (!joined.ok) {
    barrier.arrive();
    if ('callId' in joined && joined.callId !== undefined) callIds.add(joined.callId);
    return { callIndex, ok: false, reason: joined.reason };
  }
  live.up();
  barrier.arrive();
  const hangUp = () => joined.phone.hangUp();
  hangUps.add(hangUp);
  const { call, source } = joined.phone;
  callIds.add(call.call_id);
  let speaking: Int16Array | undefined;
  let speechEnd: number | undefined;
  let onReply: ((replyMs: number) => void) | undefined;
  let onReplyEnd: ((maxGapMs: number) => void) | undefined;
  let running = true;

  // The microphone: speech when there is a line to say, silence otherwise, paced by the source.
  const mic = (async () => {
    while (running) {
      const line = speaking;
      if (line === undefined) {
        await source.captureFrame(new AudioFrame(SILENCE, SAMPLE_RATE, 1, SAMPLES_PER_FRAME));
        continue;
      }
      for (let offset = 0; offset < line.length && running; offset += SAMPLES_PER_FRAME) {
        const frame = new Int16Array(SAMPLES_PER_FRAME);
        frame.set(line.subarray(offset, offset + SAMPLES_PER_FRAME));
        await source.captureFrame(new AudioFrame(frame, SAMPLE_RATE, 1, SAMPLES_PER_FRAME));
      }
      speechEnd = now() + source.queuedDuration;
      speaking = undefined;
    }
  })();

  // The speaker: the first audible frame after our speech is the reply; frames arriving late
  // (a stall in the server or network) are the gaps; the reply ends after a long silence.
  speaker = (track) => {
    void (async () => {
      let lastFrameAt = 0;
      let inReply = false;
      let maxGap = 0;
      let quietSince = 0;
      for await (const frame of new AudioStream(track, {
        sampleRate: SAMPLE_RATE,
        numChannels: 1,
      })) {
        if (!running) break;
        const at = now();
        const audible = peakDbfs(frame.data) > AUDIBLE_DBFS;
        if (!inReply && audible && speechEnd !== undefined && at > speechEnd) {
          inReply = true;
          maxGap = 0;
          quietSince = 0;
          onReply?.(at - speechEnd);
        } else if (inReply) {
          maxGap = Math.max(maxGap, at - lastFrameAt - FRAME_MS);
          if (audible) quietSince = 0;
          else if (quietSince === 0) quietSince = at;
          else if (at - quietSince > REPLY_END_SILENCE_MS) {
            inReply = false;
            speechEnd = undefined;
            onReplyEnd?.(Math.max(0, Math.round(maxGap)));
          }
        }
        lastFrameAt = at;
      }
    })();
  };
  if (gatewayTrack !== undefined) speaker(gatewayTrack);

  const oneTurn = async (turn: number): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const replyMs = new Promise<number>((resolve) => (onReply = resolve));
    const gapMs = new Promise<number>((resolve) => (onReplyEnd = resolve));
    const line = turn % voices.length;
    speaking = voices[line];
    const reply = await Promise.race([replyMs, sleep(REPLY_TIMEOUT_MS + 10_000).then(() => -1)]);
    if (reply < 0) return { ok: false, reason: `no_reply_turn_${turn + 1}` };
    const gap = await Promise.race([gapMs, sleep(30_000).then(() => -1)]);
    if (gap < 0) return { ok: false, reason: `reply_never_ended_turn_${turn + 1}` };
    turns.push({ callIndex, turnIndex: line, replyMs: Math.round(reply), maxGapMs: gap });
    return { ok: true };
  };

  try {
    await sleep(2000); // let the ready chime finish

    if (options.holdMs !== undefined) {
      // Turns start only once every call of the step has joined, so all of them overlap.
      const signal = interrupt.signal;
      if (!(await barrier.wait(BARRIER_TIMEOUT_MS, undefined, signal)) && !signal.aborted) {
        console.error(`call ${callIndex}: not every call joined in time, holding anyway`);
      }
      const held = await holdTurns({
        holdMs: options.holdMs,
        gapMs: options.gapMs,
        turn: oneTurn,
        signal,
      });
      return held.ok ? { callIndex, ok: true } : { callIndex, ok: false, reason: held.reason };
    }
    for (let turn = 0; turn < turnsPerCall && !interrupt.signal.aborted; turn += 1) {
      const result = await oneTurn(turn);
      if (!result.ok) return { callIndex, ok: false, reason: result.reason };
    }
    return { callIndex, ok: true };
  } catch (error) {
    return { callIndex, ok: false, reason: error instanceof Error ? error.message : 'error' };
  } finally {
    live.down();
    running = false;
    await mic.catch(() => undefined);
    if (hangUps.delete(hangUp)) await hangUp();
  }
}

// --- the run -------------------------------------------------------------------------------

async function main(): Promise<number> {
  const voices = await Promise.all(LINES.map((line) => voiceLine(deepgram!, line)));
  const child = remote ? undefined : startGateway();
  const stop = () => child?.kill('SIGTERM');
  if (remote) {
    console.error(
      `Remote gateway ${base}. Gateway CPU is not measured here: read pidstat on the gateway box.`,
    );
    if (!gatewayTiming) {
      console.error(
        'No --gateway-log copy: the gateway reply-time budget is skipped, phone reply times are judged.',
      );
    }
  }
  process.on('SIGINT', () => {
    if (interrupt.signal.aborted) process.exit(130);
    interrupt.abort();
    console.error('Interrupted: hanging up every call (Ctrl-C again to quit at once).');
    const calls = [...hangUps];
    hangUps.clear();
    void Promise.race([
      Promise.allSettled(calls.map((hangUp) => hangUp())),
      sleep(CLEANUP_LIMIT_MS),
    ]).finally(() => {
      stop();
      process.exit(130);
    });
  });
  try {
    await waitReady();
    const runStep = async (n: number, label: string, baseline?: LoadReport) => {
      const cpu: CpuSample[] = [];
      const turns: TurnSample[] = [];
      const callIds = new Set<string>();
      const stopCpu = child === undefined ? () => undefined : sampleCpu(child.pid!, cpu);
      const barrier = new Barrier(n);
      const live = new LiveCalls();
      const phones: Promise<CallOutcome>[] = [];
      for (let i = 0; i < n && !interrupt.signal.aborted; i += 1) {
        phones.push(runPhone(i, `load-${label}-${i}`, voices, turns, callIds, barrier, live));
        await sleep(CALL_STAGGER_MS);
      }
      const outcomes = await Promise.all(phones);
      stopCpu();
      // Let the gateway's last log lines land; a remote copy waits for the operator's next scp.
      await sleep(remote ? 10_000 : 1000);
      const report = summarize(turns, cpu, outcomes, {
        ...(gatewayTiming
          ? {
              server: {
                replyMs: serverReplyTimes(readGatewayLog(), callIds),
                baselineP95Ms: baseline?.serverReplyP95 ?? Infinity,
              },
            }
          : baseline !== undefined && { baselineP95Ms: baseline.replyP95 }),
        judgeCpu: !remote,
      });
      const failures = outcomes.filter((o) => !o.ok).map((o) => o.reason);
      const byTurn = LINES.map((_line, t) => {
        const ms = turns.filter((x) => x.turnIndex === t).map((x) => x.replyMs);
        return ms.length === 0 ? null : Math.round(ms.reduce((a, b) => a + b, 0) / ms.length);
      });
      console.log(
        JSON.stringify({
          step: label,
          ...report,
          peakLiveCalls: live.peak,
          failures,
          avgReplyMsByTurn: byTurn,
        }),
      );
      return report;
    };
    // One call alone first: what load adds is measured against it, not against a fixed number.
    const baseline = await runStep(1, 'baseline');
    const failed = baselineFailure(baseline, gatewayTiming);
    if (failed !== undefined) {
      console.log(JSON.stringify({ largestPassing: 0, note: failed }));
      return 1;
    }
    await sleep(options.restMs);
    let largestPassing = 0;
    for (const n of steps) {
      const report = await runStep(n, String(n), baseline);
      if (!report.pass) break;
      largestPassing = n;
      await sleep(options.restMs);
    }
    console.log(JSON.stringify({ largestPassing }));
    return 0;
  } finally {
    stop();
    await dispose();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);

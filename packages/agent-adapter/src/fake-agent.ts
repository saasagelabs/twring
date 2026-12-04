import type { AdapterCapabilities, AgentEvent, UserTurn } from '@twring/contracts';

import { systemSleep, type TwringAgentAdapter, type Sleep } from './adapter';

/** The opening turn of an answered test ring (redesign spec 5.5). */
export const TEST_RING_TURN = 'twring test ring';

export interface FakeAgentOptions {
  /** Delay before the first event, like a model's time to first token. */
  thinkMs?: number;
  /** Delay between text deltas. */
  deltaMs?: number;
  /** How long the pretend tool call takes. */
  toolMs?: number;
  sleep?: Sleep;
  /** Wall clock in ms (the demo line compares it with when the caller started talking). */
  now?: () => number;
  /** The public demo line: speaks the Twring demo script instead of the test phrases. */
  publicDemo?: boolean;
}

/** What the public demo line says, in order (owner-approved script, 2026-11-30). */
export const DEMO_LINE = {
  greeting:
    "Hi, this is the Twring demo. You're on a live call, not a voice note. Talk to me any time, even while I'm speaking.",
  explain:
    'Twring gives your own AI agent a voice. Your agent keeps its brain, memory and tools; Twring just handles the call.',
  interrupted: 'See, I stopped as soon as you spoke.',
  close: "When you're ready, connect your own agent and call it just like this.",
} as const;

const DEMO_STEPS = [DEMO_LINE.greeting, DEMO_LINE.explain, DEMO_LINE.close] as const;

/**
 * A conservative speaking time per word (Haley speaks faster). The adapter's text streams out long
 * before the caller hears it, so "talked over" is judged against this estimate of when the line
 * finished playing: a caller who started before most of it could have played interrupted it.
 */
export const DEMO_MS_PER_WORD = 330;
const TALKED_OVER_SHARE = 0.6;

/**
 * The public demo line's script, one per call: greeting, what Twring is, then the close (repeated
 * after that). The first time the caller talks over a line, the next reply first says it stopped.
 */
interface DemoLineReply {
  text: string;
  words: number;
  /** It starts with the "I stopped" line. */
  stopped: boolean;
}

export class DemoLineScript {
  private step = 0;
  private saidStopped = false;
  private last: { endsBy: number } | undefined;

  /** Whether a turn the caller started at `startedAt` (ms) cut into the previous line. */
  talkedOver(startedAt: number): boolean {
    if (this.last === undefined || Number.isNaN(startedAt)) return false;
    return startedAt < this.last.endsBy;
  }

  /** The line the next reply speaks; nothing is used up until `spoke` confirms it started. */
  next(talkedOver: boolean): DemoLineReply {
    const line = DEMO_STEPS[Math.min(this.step, DEMO_STEPS.length - 1)]!;
    const stopped = talkedOver && !this.saidStopped;
    const text = stopped ? `${DEMO_LINE.interrupted} ${line}` : line;
    return { text, words: text.split(/\s+/).length, stopped };
  }

  /** The reply began streaming: its line counts as said. */
  spoke(reply: DemoLineReply): void {
    this.step += 1;
    if (reply.stopped) this.saidStopped = true;
  }

  /** The line's text has all streamed out at `at` (ms); its audio is still playing. */
  finished(line: DemoLineReply, at: number): void {
    this.last = { endsBy: at + line.words * DEMO_MS_PER_WORD * TALKED_OVER_SHARE };
  }
}

/** A scripted reply: optional pretend tool work, then text. */
interface Script {
  tool?: { name: string; label: string };
  text: string;
  /** End the turn with an agent error instead of `done` (after any text). */
  fail?: boolean;
  /** Never answer: lets the caller exercise Twring's agent timeouts. */
  silent?: boolean;
}

const CAPABILITIES: AdapterCapabilities = {
  streamingText: true,
  cancellation: true,
  resumableStream: false,
  activityEvents: true,
  toolEvents: true,
  approvals: false,
  conversationResume: false,
  serverInitiatedCalls: false,
};

/**
 * Deterministic streamed agent for building and testing the voice loop without a real agent
 * (BUILD_ORDER Milestone 3). Replies are fixed by what the caller says, streamed a few words at a
 * time. Phrases that exercise specific paths:
 *
 * - "check" / "look up" / "search" / "find": a pretend tool call first (activity UI, no dead air);
 * - "story" / "explain" / "long": a long answer (for interrupting, Milestone 4);
 * - "format" / "markdown": markdown in the reply (speech must not read the syntax);
 * - "simulate a failure": an agent error part-way through;
 * - "simulate silence": no answer at all (Twring's timeout path).
 *
 * With `publicDemo` (the built-in demo line) it speaks the Twring demo script instead, with no
 * tools and none of the phrases above; the test ring still gets its short line.
 */
export class FakeAgentAdapter implements TwringAgentAdapter {
  readonly name = 'fake';
  readonly capabilities = CAPABILITIES;
  private readonly sleep: Sleep;
  private turns = 0;
  private readonly now: () => number;
  private readonly demo = new DemoLineScript();

  constructor(private readonly options: FakeAgentOptions = {}) {
    this.sleep = options.sleep ?? systemSleep;
    this.now = options.now ?? Date.now;
  }

  connect(): Promise<void> {
    return Promise.resolve();
  }

  async *sendTurn(turn: UserTurn, signal: AbortSignal): AsyncIterable<AgentEvent> {
    this.turns += 1;
    const demo =
      this.options.publicDemo === true && turn.text.trim().toLowerCase() !== TEST_RING_TURN;
    if (!demo) {
      yield* this.stream(turn, signal, fakeReply(turn.text, this.turns));
      return;
    }
    const talkedOver = this.demo.talkedOver(Date.parse(turn.startedAt));
    const line = this.demo.next(talkedOver);
    let spoke = false;
    try {
      for await (const event of this.stream(turn, signal, { text: line.text })) {
        if (!spoke && event.type === 'text.delta') {
          spoke = true;
          this.demo.spoke(line);
        }
        yield event;
      }
    } finally {
      // Also when the caller cuts the stream off: the next turn then counts as talking over it.
      // A turn cut off before any words were sent said nothing, so the line is still to come.
      if (spoke) this.demo.finished(line, this.now());
    }
  }

  private async *stream(
    turn: UserTurn,
    signal: AbortSignal,
    script: Script,
  ): AsyncGenerator<AgentEvent> {
    let n = 0;
    const next = () => {
      n += 1;
      return { event_id: `evt_${n}`, turn_id: turn.turnId, seq: n };
    };
    const messageId = `msg_${turn.turnId}`;

    await this.sleep(this.options.thinkMs ?? 300, signal);
    if (script.silent) {
      await untilAborted(signal);
      return;
    }
    yield { type: 'run.started', ...next() };

    if (script.tool !== undefined) {
      yield {
        type: 'tool.start',
        ...next(),
        tool_call_id: 'tool_1',
        tool_name: script.tool.name,
        display_label: script.tool.label,
      };
      await this.sleep(this.options.toolMs ?? 1500, signal);
      yield { type: 'tool.end', ...next(), tool_call_id: 'tool_1', status: 'success' };
    }

    yield { type: 'text.start', ...next(), message_id: messageId };
    for (const delta of toDeltas(script.text)) {
      yield { type: 'text.delta', ...next(), message_id: messageId, delta };
      await this.sleep(this.options.deltaMs ?? 40, signal);
    }
    yield { type: 'text.end', ...next(), message_id: messageId };
    if (script.fail) {
      yield { type: 'error', ...next(), code: 'fake_failure', retryable: true };
      return;
    }
    yield { type: 'done', ...next(), status: 'completed' };
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason as Error);
    signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
  });
}

/** Splits text into 1–3 word deltas, keeping spaces attached, the way model tokens arrive. */
export function toDeltas(text: string): string[] {
  const words = text.match(/\S+\s*/g) ?? [];
  const deltas: string[] = [];
  for (let i = 0; i < words.length;) {
    const size = 1 + (deltas.length % 3);
    deltas.push(words.slice(i, i + size).join(''));
    i += size;
  }
  return deltas;
}

/**
 * What the demo agent says to anything it has no script for: it is a demo, so it says so and
 * suggests something to try rather than repeating the caller's words back.
 */
export const DEMO_FALLBACKS = [
  "I'm Twring's demo agent, so I can't really answer that. But you can ask me to check your calendar, tell you a story, or show you formatted text.",
  "Good question, but I'm only a demo agent. Try asking me to look something up, or to tell you a story you can interrupt.",
  "I don't have a real brain behind me, I'm just Twring's demo. Connect your own agent for real answers, or ask me for a story.",
  "That's beyond this demo agent. Ask me to check the weather, explain something at length, or show you some formatting.",
];

export function fakeReply(
  heard: string,
  turnNumber: number,
  { publicDemo = false }: { publicDemo?: boolean } = {},
): Script {
  const text = heard.trim();
  const lower = text.toLowerCase();
  if (lower === TEST_RING_TURN) {
    return { text: "Your phone rings fine. That's the test done, so you can hang up." };
  }
  if (!publicDemo && lower.includes('simulate silence')) return { text: '', silent: true };
  if (!publicDemo && lower.includes('simulate a failure')) {
    return { text: 'Let me start on that. ', fail: true };
  }
  if (/\b(check|look up|search|find)\b/.test(lower)) {
    return {
      tool: { name: 'fake.lookup', label: 'Looking that up…' },
      text: "I looked, but I'm only a demo agent, so there's no real calendar here. A connected agent would answer from its own tools.",
    };
  }
  if (/\b(story|explain|long)\b/.test(lower)) {
    return {
      text: 'Here is a longer answer, so you can hear how streaming feels. A lighthouse keeper once kept a notebook of every ship that passed. Most nights the entries were short: a name, a time, the weather. One winter a small boat came by with no name at all, just a lantern and a wave. He wrote it down anyway, and the next morning he found the same lantern hanging on his own door. He never learned who left it. That is the whole story.',
    };
  }
  if (/\b(format|markdown)\b/.test(lower)) {
    return {
      text: 'Here is **formatted** text:\n\n- first, a list item\n- then a [link](https://example.com)\n\nand `code` should not be read out as symbols.',
    };
  }
  if (/^(hi|hello|hey)\b/.test(lower)) {
    return {
      text: "Hi! I'm Twring's demo agent. Ask me to check your calendar, tell you a story, or show you formatted text.",
    };
  }
  return { text: DEMO_FALLBACKS[(turnNumber - 1) % DEMO_FALLBACKS.length]! };
}

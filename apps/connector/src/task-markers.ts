import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  HANGUP_MARKERS,
  stripHangupMarkers,
  taskStateSchema,
  type TaskState,
} from '@twring/contracts';

/**
 * The work line (ADR-084): an agent writes a job its owner gave it on a line of its own in its
 * reply, `⟪work <tag> <name> <state>: <text>⟫` (or `[[work ...]]`). The connector takes the line out
 * and puts the job on the work list, so every agent can keep that list, also one without tools.
 */

/** What one work line says. */
export interface WorkMark {
  name: string;
  state: TaskState;
  text: string;
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

const WORK_TAG_FILE = 'work-tag';

/**
 * The four characters a work line must carry to count. A line in a file or web page the agent
 * repeats does not know them. Made once and kept beside the saved conversations, not with the link:
 * an agent copies the code from earlier in its conversation, and that goes on after a new link.
 */
export function workTag(dir: string): string {
  const path = join(dir, WORK_TAG_FILE);
  const saved = () => {
    try {
      return /^[a-z2-7]{4}$/.exec(readFileSync(path, 'utf8').trim())?.[0];
    } catch {
      return undefined;
    }
  };
  const known = saved();
  if (known !== undefined) return known;
  const tag = Array.from(randomBytes(4), (byte) => BASE32[byte & 31]).join('');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    rmSync(path, { force: true }); // damaged
    writeFileSync(path, `${tag}\n`, { mode: 0o600, flag: 'wx' });
  } catch {
    // Another copy made it just now, or the folder cannot be written: then it is good for this run.
    return saved() ?? tag;
  }
  return tag;
}

/** Text held back to see whether it is a work line; longer than this it is ordinary text. */
export const MAX_HELD_CHARS = 480;
/** Jobs one turn may write down. */
export const MAX_MARKS_PER_TURN = 5;

const SP = '[ \\t]';
const TAG = '[^\\s:⟪⟫[\\]]{1,32}';
const NAME = '[A-Za-z0-9._-]{1,32}';
const STATES = taskStateSchema.options;
const STATE = STATES.join('|');
/** Every start of a state, for a line that has not fully arrived. */
const STATE_START = STATES.flatMap((state) =>
  Array.from(state, (_, i) => state.slice(0, i + 1)),
).join('|');

const SHAPE = new RegExp(
  `^${SP}*work${SP}+(${TAG})${SP}+(${NAME})${SP}+(${STATE})(?:${SP}*:(.*))?${SP}*$`,
  'i',
);
/** The part after `work ` while more may come. */
const SHAPE_START = new RegExp(
  `^${TAG}(?:${SP}+(?:${NAME}(?:${SP}+(?:${STATE_START}|(?:${STATE})${SP}*(?::.*)?)?)?)?)?$`,
  'i',
);

const tagOf = (inside: string) => /^[ \t]*work[ \t]+(\S+)/i.exec(inside)?.[1];

/** What the brackets hold: a mark, a shape to remove without acting on it, or ordinary text. */
function read(inside: string, tag: string | undefined): WorkMark | 'foreign' | undefined {
  const mine = tag !== undefined && tagOf(inside) === tag;
  const found = SHAPE.exec(inside);
  // With our own tag it is meant for Twring, however badly it is written: never say it.
  if (found === null) return mine ? 'foreign' : undefined;
  const [, , name, state, text] = found;
  if (!mine) return text === undefined ? undefined : 'foreign';
  return {
    name: name!,
    state: taskStateSchema.parse(state!.toLowerCase()),
    text: (text ?? '').trim(),
  };
}

/** Whether brackets that are still open can become a work line. */
function canBecome(inside: string, tag: string | undefined): boolean {
  const body = inside.replace(/^[ \t]+/, '');
  if (body.length <= 4) return 'work'.startsWith(body.toLowerCase());
  const rest = /^work[ \t]+(.*)$/i.exec(body)?.[1];
  if (rest === undefined) return false;
  return rest === '' || (tag !== undefined && tagOf(body) === tag) || SHAPE_START.test(rest);
}

/** Whether a hang-up marker starts here: it may share a job's line ("bye" and the job in one). */
function hangup(rest: string): 'yes' | 'maybe' | 'no' {
  const text = rest.slice(0, 16).toLowerCase();
  if (HANGUP_MARKERS.some((marker) => text.startsWith(marker))) return 'yes';
  return HANGUP_MARKERS.some((marker) => marker.startsWith(text)) ? 'maybe' : 'no';
}

type Decision =
  | { kind: 'more' }
  | { kind: 'plain' }
  /** Remove this many characters; `mark` is set when the line may act. */
  | { kind: 'remove'; length: number; mark?: WorkMark };

/** Decides what starts at a `⟪` or `[`. The answer never depends on how the text was split. */
function decide(rest: string, tag: string | undefined): Decision {
  const wide = rest[0] === '⟪';
  if (!wide && rest.length === 1) return { kind: 'more' };
  if (!wide && rest[1] !== '[') return { kind: 'plain' };
  const open = wide ? 1 : 2;
  const close = wide ? '⟫' : ']]';
  const body = rest.slice(open, MAX_HELD_CHARS);
  const newline = body.indexOf('\n');
  const line = newline < 0 ? body : body.slice(0, newline);
  const at = line.indexOf(close);
  if (at >= 0) {
    const found = read(line.slice(0, at), tag);
    if (found === undefined) return { kind: 'plain' };
    return {
      kind: 'remove',
      length: open + at + close.length,
      ...(found !== 'foreign' && { mark: found }),
    };
  }
  // The line ended without the closing bracket: as with one cut off at the end, nobody hears it.
  if (newline >= 0)
    return read(line.replace(/\r$/, ''), tag) === undefined
      ? { kind: 'plain' }
      : { kind: 'remove', length: open + newline };
  if (rest.length >= MAX_HELD_CHARS) return { kind: 'plain' };
  return canBecome(body, tag) ? { kind: 'more' } : { kind: 'plain' };
}

/**
 * Takes work lines out of one turn's text as it streams. A work line is always removed; it acts only
 * with the right tag, outside a code block, and at most five times a turn. Other words on its line
 * don't matter: the tag already says that it is the agent's own, and a job must not get lost. Text
 * without a `⟪` or `[` passes at once.
 */
export class WorkLineFilter {
  /** Arrived, and not passed on or removed yet. */
  private held = '';
  /** The line being passed on, to know what stands before a work line and where code blocks are. */
  private line = '';
  /** The marks that opened the code block we are in. */
  private fence: string | undefined;
  /** The last finished line was empty, or there was none. */
  private blank = true;
  /** An empty line that comes now would double the one before the removed line. */
  private skipBlank = false;
  /** A line was removed and its end has not been seen: its line break goes too if it was alone. */
  private ending = false;
  private acted = 0;
  private marks: WorkMark[] = [];
  private out = '';

  /** `tag` undefined: work lines are removed and none acts. */
  constructor(private readonly tag?: string) {}

  push(text: string): { text: string; marks: WorkMark[] } {
    this.held += text;
    this.run(false);
    return this.take();
  }

  /** The text ends here (or a new message starts after it). */
  flush(): { text: string; marks: WorkMark[] } {
    this.run(true);
    this.held = '';
    this.line = '';
    this.fence = undefined;
    this.blank = true;
    this.skipBlank = false;
    this.ending = false;
    return this.take();
  }

  private take(): { text: string; marks: WorkMark[] } {
    const taken = { text: this.out, marks: this.marks };
    this.out = '';
    this.marks = [];
    return taken;
  }

  private act(mark: WorkMark | undefined): void {
    if (mark === undefined || this.fence !== undefined) return;
    this.acted += 1;
    if (this.acted <= MAX_MARKS_PER_TURN) this.marks.push(mark);
  }

  private run(end: boolean): void {
    while (this.held !== '') {
      if (this.ending || (this.skipBlank && this.line === '')) {
        const gap = /^[ \t\r]*/.exec(this.held)![0].length;
        const next = this.held[gap];
        if (next === undefined && !end) return;
        if (next === undefined || next === '\n') {
          if (this.ending) {
            this.ending = false;
            this.skipBlank = this.blank && this.fence === undefined;
          }
          this.line = '';
          this.held = this.held.slice(gap + 1);
          continue;
        }
        if (this.ending && /[⟪[]/.test(next)) {
          const ends = hangup(this.held.slice(gap));
          if (ends === 'maybe' && !end) return;
          if (ends === 'yes') {
            this.ending = false;
            continue;
          }
          // Two jobs on one line, and nothing else: both count.
          const decision = decide(this.held.slice(gap), this.tag);
          if (decision.kind === 'more' && !end) return;
          if (decision.kind === 'remove') {
            this.held = this.held.slice(gap + decision.length);
            this.act(decision.mark);
            continue;
          }
        }
        // Something else stands on the line, or the next line has text: nothing to remove.
        this.ending = false;
        this.skipBlank = false;
      }
      const start = this.held.search(/[⟪[]/);
      if (start !== 0) {
        this.pass(start < 0 ? this.held.length : start);
        continue;
      }
      const decision = decide(this.held, this.tag);
      switch (decision.kind) {
        case 'plain':
          this.pass(1);
          break;
        case 'more':
          if (!end) return;
          if (/^(?:⟪|\[\[)[ \t]*work[ \t]/i.test(this.held)) this.held = '';
          else this.pass(1);
          break;
        case 'remove': {
          const alone = stripHangupMarkers(this.line) === '';
          this.held = this.held.slice(decision.length);
          this.act(decision.mark);
          this.ending = alone;
          break;
        }
      }
    }
  }

  /** Passes on the next `length` characters, line by line. */
  private pass(length: number): void {
    const text = this.held.slice(0, length);
    this.held = this.held.slice(length);
    this.out += text;
    const lines = text.split('\n');
    lines.forEach((part, i) => {
      // Enough of the line to tell a code fence and whether anything stands on it.
      if (this.line.trim() === '' || this.line.length < MAX_HELD_CHARS) this.line += part;
      if (i < lines.length - 1) this.endLine();
    });
  }

  private endLine(): void {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(this.line.replace(/\r$/, ''));
    if (fence !== null) {
      const [, marks, rest] = fence;
      if (this.fence === undefined) {
        if (marks![0] === '~' || !rest!.includes('`')) this.fence = marks;
      } else if (marks!.startsWith(this.fence) && rest!.trim() === '') this.fence = undefined;
    }
    this.blank = this.line.trim() === '';
    this.line = '';
  }
}

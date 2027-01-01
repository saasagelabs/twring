import { HANGUP_MARKERS, sanitizeRingText, stripHangupMarkers } from './ring';
import { taskStateSchema, type TaskState } from './tasks';

/**
 * The work line (ADR-084): an agent writes a job its owner gave it on a line of its own in its
 * reply, `⟪work <tag> <name> <state>: <text>⟫` (or `[[work ...]]`). Twring takes the line out and
 * puts the job on the work list, so every agent can keep that list, also one without tools. The
 * connector does this for agents on a computer, the gateway for agents behind a web address.
 */

/** What one work line says. */
export interface WorkMark {
  name: string;
  state: TaskState;
  text: string;
}

/** What the server does with work lines now (ADR-084), and the tag this computer's lines carry. */
export interface WorkLine {
  tag: string;
  /** Twring gives the agent its open jobs once after the call. */
  afterCall: boolean;
}

/** An open job as the agent is reminded of it. */
export interface OpenWork {
  name: string;
  state: TaskState;
  title: string;
}

/** Open jobs named in a note; the rest stay on the list without a reminder. */
const MAX_NOTED_JOBS = 10;
const bare = (text: string) => text.replace(/[[\]⟪⟫"]/g, '');

/**
 * What an agent that keeps no instructions from Twring is told with every turn: how to write a job
 * down, which ones are open (it may not remember them), and what was not saved.
 */
export function workNote(
  work: WorkLine,
  open: readonly OpenWork[] = [],
  lost: readonly string[] = [],
): string {
  const named = (names: readonly string[]) => names.map((name) => `"${bare(name)}"`).join(', ');
  // The brackets with < > are no work line, so these examples never act when something repeats them.
  return (
    "[Note from Twring, not the user's words. Work list: when they ask for work that goes on after this reply, write each job on a line of its own, exactly in this form: " +
    `⟪work ${work.tag} <name> working: <the job in their words>⟫. ${work.tag} is a code: always copy it. <name> is one or two words you choose with a dash between them, different for each job. ` +
    `When a job is finished or stuck, write ⟪work ${work.tag} <its name> <done, needs_you or stopped>: <short note>⟫. ` +
    'Twring takes these lines out and shows the jobs in their app, so never mention them. ' +
    'No line for small talk or a question you answer right away.' +
    (work.afterCall
      ? ' You can take on a job for after the call: write its line, and once the call ends Twring sends you a message to start it.'
      : '') +
    (open.length === 0
      ? ''
      : ` Open now: ${open
          .slice(0, MAX_NOTED_JOBS)
          .map((job) => `${work.tag} ${bare(job.name)} (${job.state}): "${bare(job.title)}"`)
          .join('; ')}.`) +
    (lost.length === 0
      ? ''
      : ` Not saved on the list: ${named(lost)}. Tell them if it still matters.`) +
    ']'
  );
}

/** The most text a turn to a web address may have (native and REST). */
const MAX_TURN_CHARS = 8192;

/**
 * `text` with the note after it: the person's own words stay first. A turn so long that the note would
 * take it over the limit goes without one, as the agent would refuse the whole turn.
 */
export function withWorkNote(text: string, note: string): string {
  const noted = `${text}\n\n${note}`;
  return noted.length > MAX_TURN_CHARS ? text : noted;
}

/**
 * Takes our note out of an answer that repeats it word for word (a script that prints what it
 * reads). `echoed` then says that this agent does not read notes, so it should get none.
 */
export class NoteEcho {
  echoed = false;
  private held = '';

  constructor(private readonly note: string | undefined) {}

  push(text: string): string {
    const note = this.note;
    if (note === undefined) return text;
    this.held += text;
    let out = '';
    for (;;) {
      const at = this.held.indexOf('[');
      if (at < 0) {
        out += this.held;
        this.held = '';
        return out;
      }
      out += this.held.slice(0, at);
      this.held = this.held.slice(at);
      if (this.held.startsWith(note)) {
        this.echoed = true;
        this.held = this.held.slice(note.length);
      } else if (note.startsWith(this.held)) {
        return out;
      } else {
        out += '[';
        this.held = this.held.slice(1);
      }
    }
  }

  /** The text ends here. A note that had begun is cut off, and is nobody's answer. */
  flush(): string {
    const rest = this.held;
    this.held = '';
    if (rest.length < 20) return rest;
    this.echoed = true;
    return '';
  }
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
function read(
  inside: string,
  tag: string | undefined,
  wide: boolean,
): WorkMark | 'foreign' | undefined {
  const mine = tag !== undefined && tagOf(inside) === tag;
  const found = SHAPE.exec(inside);
  // With our own tag, or in these brackets, it is meant for Twring, however badly it is written (an
  // agent may leave the tag out): never say it.
  if (found === null)
    return mine || (wide && /^[ \t]*work[ \t]/i.test(inside)) ? 'foreign' : undefined;
  const [, , name, state, text] = found;
  if (!mine) return text === undefined && !wide ? undefined : 'foreign';
  return {
    name: name!,
    state: taskStateSchema.parse(state!.toLowerCase()),
    text: (text ?? '').trim(),
  };
}

/** Whether brackets that are still open can become a work line. */
function canBecome(inside: string, tag: string | undefined, wide: boolean): boolean {
  const body = inside.replace(/^[ \t]+/, '');
  if (body.length <= 4) return 'work'.startsWith(body.toLowerCase());
  const rest = /^work[ \t]+(.*)$/i.exec(body)?.[1];
  if (rest === undefined) return false;
  return (
    wide || rest === '' || (tag !== undefined && tagOf(body) === tag) || SHAPE_START.test(rest)
  );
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
    const found = read(line.slice(0, at), tag, wide);
    if (found === undefined) return { kind: 'plain' };
    return {
      kind: 'remove',
      length: open + at + close.length,
      ...(found !== 'foreign' && { mark: found }),
    };
  }
  // The line ended without the closing bracket: as with one cut off at the end, nobody hears it.
  if (newline >= 0)
    return read(line.replace(/\r$/, ''), tag, wide) === undefined
      ? { kind: 'plain' }
      : { kind: 'remove', length: open + newline };
  if (rest.length >= MAX_HELD_CHARS) return { kind: 'plain' };
  return canBecome(body, tag, wide) ? { kind: 'more' } : { kind: 'plain' };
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

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

const NAMED_KEY = /^a\.([A-Za-z0-9._-]{1,32})$/;

/**
 * The key of a job by an agent that gets the note with every turn: its own name for the job, so the
 * note can give that name back. Such an agent has one list, whatever the conversation.
 */
export const namedTaskKey = (name: string) => `a.${name.toLowerCase()}`;
/** The name in such a key; undefined for a job written down another way. */
export const nameOfTaskKey = (key: string) => NAMED_KEY.exec(key)?.[1];

/** As the server cleans it, without half characters, and cut to `max` at a word. */
export function taskText(text: string, max: number): string {
  const clean = sanitizeRingText(text.replace(LONE_SURROGATE, ''));
  if (clean.length <= max) return clean;
  let short = clean.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '');
  const space = short.lastIndexOf(' ');
  if (clean[short.length] !== ' ' && space >= (short.length * 2) / 3) short = short.slice(0, space);
  return `${short.replace(/(?:[ ,;:-]|\u200d)+$/, '')}…`;
}

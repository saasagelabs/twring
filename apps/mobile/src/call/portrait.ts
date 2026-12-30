import type { CallView } from './controller';
import type { CallLook, WaveMode } from './wave';

/** The palette colour of the ring around the agent's portrait. */
export type RingKey =
  'listening' | 'userSpeaking' | 'speaking' | 'working' | 'reconnecting' | 'textTertiary';

/** Read from the call look, so the ring never claims a state the call is not in. */
export function ringKey(look: CallLook): RingKey {
  switch (look.orb) {
    case 'you':
      return 'userSpeaking';
    case 'agent':
      return 'speaking';
    case 'working':
      return 'working';
    case 'reconnecting':
      return 'reconnecting';
    case 'connecting':
      return 'textTertiary';
    case 'idle':
      return 'listening';
    default: {
      const exhaustive: never = look.orb;
      return exhaustive;
    }
  }
}

/** The one waveform follows whoever has the floor; with nobody speaking it lies flat. */
export function activeWave(look: CallLook): { who: 'agent' | 'you' | 'none'; mode: WaveMode } {
  if (look.who === 'agent') return { who: 'agent', mode: look.agentWave };
  if (look.who === 'you') return { who: 'you', mode: look.youWave };
  return { who: 'none', mode: look.agentWave === 'frozen' ? 'frozen' : 'flat' };
}

/**
 * The words on the call screen, one speaker at a time: a line of Twring's own while it is the last
 * thing said, the reply, otherwise what the caller last said. A reply leaves the view when the
 * caller speaks again or a new turn starts. `id`: other words, not more of the same. `already`: what
 * was on the screen before a line took its place, so it does not flow in a second time. `ownLine`:
 * a line of Twring's own.
 */
export function callWords(view: Pick<CallView, 'reply' | 'line' | 'caption'>):
  | {
      who: 'agent' | 'you';
      id: string;
      text: string;
      final: boolean;
      already?: string;
      ownLine?: true;
    }
  | undefined {
  if (view.line !== undefined)
    return {
      who: 'agent',
      id: `line:${view.line.id}`,
      text: view.line.text,
      final: true,
      ownLine: true,
    };
  if (view.reply !== undefined && view.reply.text.trim() !== '')
    return {
      who: 'agent',
      id: `reply:${view.reply.turnId}`,
      text: view.reply.text,
      final: view.reply.final,
      ...(view.reply.already !== undefined && { already: view.reply.already }),
    };
  if (view.caption !== undefined && view.caption.text.trim() !== '')
    return {
      who: 'you',
      id: `you:${view.caption.turnIndex}`,
      text: view.caption.text,
      final: view.caption.final,
      ...(view.caption.already !== undefined && { already: view.caption.already }),
    };
  return undefined;
}

/**
 * The most a line can take on this phone. Android rounds a line up to whole pixels and makes larger
 * text grow less than the setting says, so a drawn line is this high or lower, never higher.
 */
export function lineRoom(lineHeight: number, fontScale: number, pixelRatio: number): number {
  return Math.ceil(lineHeight * fontScale * pixelRatio) / pixelRatio;
}

/**
 * From one drawn line to the next, or undefined with fewer than two. Taken from where the letters
 * stand: the height the phone reports for a line is not always the distance to the next one.
 */
export function linePitch(lines: readonly { y: number; ascender: number }[]): number | undefined {
  const [above, below] = lines.slice(-2);
  if (above === undefined || below === undefined) return undefined;
  const pitch = below.y + below.ascender - (above.y + above.ascender);
  return pitch > 0 ? pitch : undefined;
}

/** The height of the whole lines that fit in this room, `most` at most and one at least. */
export function wholeLines(room: number, pitch: number, most: number): number {
  // Layout rounds to pixels, so a room of four lines can come back a hair smaller.
  return Math.min(most, Math.max(1, Math.floor((room + 1) / pitch))) * pitch;
}

/** Undefined while all is well. `mutedSaid`: the status line already says it. */
export function microphoneProblem({
  muted,
  mutedSaid,
  fresh,
}: {
  muted: boolean;
  mutedSaid: boolean;
  fresh: boolean;
}): string | undefined {
  if (muted) return mutedSaid ? undefined : 'You are muted';
  return fresh ? undefined : 'Waiting for audio…';
}

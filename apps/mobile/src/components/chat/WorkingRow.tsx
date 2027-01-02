import type { Reveal } from '@/text/reveal';
import { Bubble } from './Bubble';
export { workingText } from './status-line';

/** The agent's reply as it streams in; the working label and Stop live in the status line. */
export function StreamingReply({
  name,
  text,
  reveal,
  onLink,
}: {
  name: string;
  text?: string;
  /** Shared with the finished message, which takes over where this one stops. */
  reveal?: Reveal;
  onLink: (url: string) => void;
}) {
  if (!text) return null;
  return (
    <Bubble text={text} time="" sender={name} own={false} onLink={onLink} reveal={reveal} live />
  );
}

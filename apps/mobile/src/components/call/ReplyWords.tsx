import { memo, useState } from 'react';
import { StyleSheet, Text, View, type TextLayoutEvent, type TextStyle } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';

import { continued, withoutEmptyLines } from '@/call/captions';
import { keptBlocks, keptLines, laidOut, placeLines, settleLines } from '@/call/settled-lines';
import {
  CALL_LAG_MS,
  CALL_MAX_PER_MS,
  letterColor,
  Reveal,
  stretches,
  UNSEEN,
} from '@/text/reveal';
import { useReveal } from '@/text/useReveal';
import { callPalette as palette } from '@/theme/tokens';

/** An answer this long did not just begin. */
const ALREADY_SAID_CHARS = 80;

/** Lines that are done: drawn once. The line end after the last one is the end of the block. */
const Settled = memo(function Settled({ text, style }: { text: string; style: TextStyle }) {
  return (
    <Text textBreakStrategy="simple" style={style}>
      {text.replace(/[^\S\n]*\n?$/, '')}
    </Text>
  );
});

/**
 * Words of a call as they are heard, the agent's or the caller's: each letter turns from Twring blue
 * to the colour of the text.
 */
export function ReplyWords({
  text,
  quoted,
  already = '',
  label,
  onTextLayout,
  ink = palette.textPrimary,
  style,
}: {
  text: string;
  /** In quotation marks; the closing one waits for the last word, or each new word would move it. */
  quoted?: 'open' | 'whole';
  /** Its first words, seen before: they are simply there. */
  already?: string;
  label: string;
  onTextLayout?: (event: TextLayoutEvent) => void;
  /** The colour the letters settle in (#RRGGBB), as in `style`. */
  ink?: string;
  style: TextStyle;
}) {
  const still = useReducedMotion();
  const heard = withoutEmptyLines(text);
  const [reveal] = useState(() => {
    const started = new Reveal(CALL_LAG_MS, CALL_MAX_PER_MS);
    // Opened in the middle of an answer: what was already said is simply there.
    if (heard.length > ALREADY_SAID_CHARS) started.finish(heard);
    else if (already !== '')
      started.finish(`${quoted === undefined ? '' : '“'}${withoutEmptyLines(already)}`);
    return started;
  });
  const [said, setSaid] = useState(heard);
  const joined = continued(said, heard);
  if (joined !== said) setSaid(joined);
  const whole = quoted === undefined ? joined : `“${joined}${quoted === 'whole' ? '”' : ''}`;
  const { frame } = useReveal(reveal, whole, still);
  // Up to the end of the word being shown. A line end waits for the word after it.
  const shown = frame.text.slice(0, frame.held).replace(/\n$/, '');
  const [placed, setPlaced] = useState('');
  const lines = keptLines(placed, shown);
  if (lines !== placed) setPlaced(lines);
  const seen = laidOut(lines, shown);
  const [settled, setSettled] = useState<readonly string[]>([]);
  const blocks = keptBlocks(settled, seen);
  if (blocks !== settled) setSettled(blocks);
  const start = blocks.join('').length;
  const readLines = (event: TextLayoutEvent) => {
    onTextLayout?.(event);
    const drawn = event.nativeEvent.lines.map((line) => line.text);
    const done = frame.runs[0]?.from ?? frame.shown;
    setPlaced((before) => placeLines(before, seen, start, drawn));
    setSettled((before) => settleLines(before, seen, done, drawn));
  };
  return (
    // The label is on the outside: a screen reader hears whole sentences, never the letters.
    <View accessible accessibilityLabel={label} style={styles.words}>
      <View importantForAccessibility="no-hide-descendants">
        {blocks.map((block, index) => (
          <Settled key={index} text={block} style={style} />
        ))}
        {/* Never an empty text: an iPhone measures that as a line of its own, smaller size. */}
        {seen !== '' && (
          <Text
            // Line by line from the top: Android otherwise weighs the whole text again at each new
            // word, and words already read change lines.
            textBreakStrategy="simple"
            onTextLayout={readLines}
            style={style}
          >
            {stretches({ ...frame, text: seen }, start, seen.length).map((stretch, index) => (
              <Text
                key={index}
                style={
                  stretch.unseen
                    ? { color: UNSEEN }
                    : stretch.age !== undefined && {
                        color: letterColor(stretch.age, palette.accent, ink),
                      }
                }
              >
                {stretch.text}
              </Text>
            ))}
          </Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // As wide as its room, so a settled block wraps exactly as it did in the growing text.
  words: { alignSelf: 'stretch' },
});

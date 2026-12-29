import { memo, useMemo } from 'react';
import { Text, View } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';

import { blocksText, liveBlocks, type Piece } from '@/text/live-blocks';
import { closeMarkdown, UNSEEN, type Reveal } from '@/text/reveal';
import { useReveal } from '@/text/useReveal';
import { font } from '@/theme/fonts';
import { radius, usePalette, type } from '@/theme/tokens';
import { messageBlocks } from '@/threads/presentation';

import type { BubbleTone } from './bubble-tone';
import { CopyCodeButton } from './CopyCodeButton';
import { MessageText } from './MessageText';

/** One line of a message. Settled lines are drawn once and left alone while the last one grows. */
const Line = memo(
  function Line({
    pieces,
    mono,
    ink,
    link,
    onLink,
  }: {
    pieces: Piece[];
    mono: boolean;
    ink: string;
    link: string;
    onLink: (url: string) => void;
  }) {
    return (
      <Text
        // As MessageText: a line that was read never changes when the next word comes.
        textBreakStrategy="simple"
        style={
          mono
            ? {
                color: ink,
                fontFamily: font.mono,
                fontSize: type.caption.fontSize,
                lineHeight: 17,
              }
            : { color: ink, fontFamily: font.body, fontSize: type.body.fontSize, lineHeight: 23 }
        }
      >
        {pieces.length === 0
          ? ' '
          : pieces.map((piece, index) => (
              <Text
                key={index}
                accessibilityRole={piece.url === undefined ? undefined : 'link'}
                onPress={piece.url === undefined ? undefined : () => onLink(piece.url ?? '')}
                style={{
                  color: piece.color ?? (piece.kind === 'link' ? link : ink),
                  textDecorationLine:
                    piece.kind === 'link' && piece.color !== UNSEEN ? 'underline' : 'none',
                  fontFamily: mono
                    ? font.mono
                    : piece.kind === 'bold'
                      ? font.bodyEmphasis
                      : font.body,
                }}
              >
                {piece.text}
              </Text>
            ))}
      </Text>
    );
  },
  (before, after) =>
    before.mono === after.mono &&
    before.ink === after.ink &&
    before.link === after.link &&
    before.onLink === after.onLink &&
    before.pieces.length === after.pieces.length &&
    before.pieces.every((piece, index) => {
      const other = after.pieces[index];
      return (
        piece.text === other?.text &&
        piece.kind === other.kind &&
        piece.color === other.color &&
        piece.url === other.url
      );
    }),
);

/**
 * The agent's reply as it is written: letters flow out evenly, each turning from Twring blue to
 * the colour of the text. Once the last has settled it is drawn as any other message.
 */
export function LiveMessageText({
  text,
  reveal,
  live,
  folded,
  onLink,
  tone,
}: {
  text: string;
  reveal: Reveal;
  /** More may come: loose markdown ends are held back. */
  live: boolean;
  /** Its end is cut off behind Show all. */
  folded: boolean;
  onLink: (url: string) => void;
  tone: BubbleTone;
}) {
  const palette = usePalette();
  // Below the fold nobody sees the letters come.
  const still = useReducedMotion() || folded;
  // Read once per arrival, not once per frame. The letters are counted without the marks.
  const { written, blocks, drawn } = useMemo(() => {
    const written = (live ? closeMarkdown(text) : text).trimEnd();
    const blocks = messageBlocks(written);
    return { written, blocks, drawn: blocksText(blocks) };
  }, [text, live]);
  const { frame, height, onHeight } = useReveal(reveal, drawn, still);
  const settled =
    frame.runs.length === 0 && frame.shown === frame.text.length && frame.text === drawn;
  if (still || (!live && settled))
    return <MessageText text={written} onLink={onLink} tone={tone} />;

  const colors = { first: palette.accent, text: tone.text, link: tone.link };
  return (
    // `scroll` clips like `hidden` without passing its height down to the text (see Bubble).
    <View style={{ height, overflow: 'scroll' }}>
      <View onLayout={(event) => onHeight(event.nativeEvent.layout.height)}>
        {liveBlocks(blocks, frame, colors).map((block, index) => {
          const lines = block.lines.map((pieces, line) => (
            <Line
              key={line}
              pieces={pieces}
              mono={block.code !== undefined}
              ink={tone.text}
              link={tone.link}
              onLink={onLink}
            />
          ));
          return block.code === undefined ? (
            <View key={index}>{lines}</View>
          ) : (
            <View
              key={index}
              style={{ backgroundColor: tone.inset, borderRadius: radius.xs, marginVertical: 4 }}
            >
              <CopyCodeButton code={block.code} color={tone.action} />
              <View style={{ padding: 10 }}>{lines}</View>
            </View>
          );
        })}
      </View>
    </View>
  );
}

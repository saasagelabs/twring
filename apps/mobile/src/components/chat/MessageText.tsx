import { Text, View } from 'react-native';
import { font } from '@/theme/fonts';
import { usePalette, radius, type } from '@/theme/tokens';
import { segmentText, type TextSegment } from '@/threads/presentation';

import { CopyCodeButton } from './CopyCodeButton';
import type { BubbleTone } from './bubble-tone';

export function MessageText({
  text,
  onLink,
  tone,
  strong = false,
}: {
  text: string;
  onLink: (url: string) => void;
  /** The bubble's colours; without one, the dark bubble's. */
  tone?: Pick<BubbleTone, 'text' | 'link' | 'inset' | 'action'>;
  /** The caller's own words are semibold, as in the pictures. */
  strong?: boolean;
}) {
  const palette = usePalette();
  const ink = tone?.text ?? palette.textPrimary;
  const link = tone?.link ?? palette.accent;
  const regular = strong ? font.bodyEmphasis : font.body;
  const blocks: TextSegment[][] = [];
  for (const part of segmentText(text.trimEnd())) {
    if (part.kind === 'code' || blocks.length === 0 || blocks.at(-1)?.[0]?.kind === 'code')
      blocks.push([part]);
    else blocks[blocks.length - 1].push(part);
  }
  return (
    <View>
      {blocks.map((parts, index) =>
        parts[0].kind === 'code' ? (
          // Wrapped, not a horizontal ScrollView: an unbounded line grows the Text past
          // Android's max texture size, which draws nothing (blank bubble, 2026-11-11).
          <View
            key={index}
            style={{
              backgroundColor: tone?.inset ?? palette.scrimSoft,
              borderRadius: radius.xs,
              marginVertical: 4,
            }}
          >
            <CopyCodeButton code={parts[0].value} color={tone?.action} />
            <Text
              selectable
              style={{
                color: ink,
                fontFamily: font.mono,
                fontSize: type.caption.fontSize,
                lineHeight: 17,
                padding: 10,
              }}
            >
              {parts[0].value}
            </Text>
          </View>
        ) : (
          <Text
            key={index}
            style={{
              color: ink,
              fontFamily: regular,
              fontSize: type.body.fontSize,
              lineHeight: 23,
            }}
          >
            {parts.map((part, partIndex) => (
              <Text
                key={partIndex}
                accessibilityRole={part.kind === 'link' ? 'link' : undefined}
                onPress={part.kind === 'link' ? () => onLink(part.value) : undefined}
                style={{
                  color: part.kind === 'link' ? link : ink,
                  textDecorationLine: part.kind === 'link' ? 'underline' : 'none',
                  fontFamily: part.kind === 'bold' ? font.bodyEmphasis : regular,
                }}
              >
                {part.kind === 'link' ? (part.label ?? part.value) : part.value}
              </Text>
            ))}
          </Text>
        ),
      )}
    </View>
  );
}

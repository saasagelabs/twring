import type { Task } from '@twring/contracts';
import { Pressable, StyleSheet, Text } from 'react-native';

import { Icon } from '@/components/Icon';
import { font } from '@/theme/fonts';
import { type, usePalette } from '@/theme/tokens';
import { workBarParts, workTitle } from '@/threads/tasks';

/** Under the chat's header while the agent has written down work; opens the list. */
export function WorkBar({
  name,
  tasks,
  now,
  onPress,
}: {
  name: string;
  tasks: readonly Task[];
  now: Date;
  onPress: () => void;
}) {
  const palette = usePalette();
  const parts = workBarParts(tasks, now.getTime());
  if (!parts.length) return null;
  const color = {
    needs_you: palette.accent,
    working: palette.textPrimary,
    silent: palette.textSecondary,
    done: palette.textSecondary,
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${workTitle(name)}: ${parts.map((part) => part.text).join(', ')}`}
      accessibilityHint="Opens the list"
      onPress={onPress}
      style={({ pressed }) => [
        styles.bar,
        { borderBottomColor: palette.border, opacity: pressed ? 0.7 : 1 },
      ]}
    >
      <Text style={[styles.words, { color: palette.textSecondary }]}>
        {parts.map((part, index) => (
          <Text key={part.key}>
            {index > 0 && ' · '}
            <Text
              style={{
                color: color[part.key],
                fontFamily: part.key === 'needs_you' ? font.bodyEmphasis : font.body,
              }}
            >
              {part.text}
            </Text>
          </Text>
        ))}
      </Text>
      <Icon name="chev" size={18} color={palette.textTertiary} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  bar: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  words: { ...type.support, flex: 1 },
});

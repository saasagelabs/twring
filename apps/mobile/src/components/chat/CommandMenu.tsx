import type { AgentCommand } from '@twring/contracts';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions } from 'react-native';

import { font } from '@/theme/fonts';
import { usePalette, radius, type } from '@/theme/tokens';
import { matchingCommands } from '../../threads/choice';

/** The agent's commands, over the message box after "/" (ADR-074). A tap fills the box, never sends. */
export function CommandMenu({
  commands,
  draft,
  onPick,
}: {
  commands: readonly AgentCommand[];
  draft: string;
  onPick: (text: string) => void;
}) {
  const palette = usePalette();
  const { height } = useWindowDimensions();
  const shown = matchingCommands(commands, draft);
  if (shown.length === 0) return null;
  return (
    <ScrollView
      accessibilityLabel="Commands"
      // The keyboard stays up under a tap, and the chat keeps some room over it.
      keyboardShouldPersistTaps="always"
      showsVerticalScrollIndicator={false}
      style={[
        styles.menu,
        {
          maxHeight: Math.min(240, height * 0.3),
          backgroundColor: palette.surface,
          borderColor: palette.border,
        },
      ]}
    >
      {shown.map((command) => (
        <Pressable
          key={command.name}
          accessibilityRole="button"
          accessibilityLabel={`/${command.name}${command.description ? `, ${command.description}` : ''}`}
          accessibilityHint="Puts it in the message box"
          onPress={() => onPick(`/${command.name} `)}
          style={styles.row}
        >
          <Text style={[styles.name, { color: palette.textPrimary }]}>/{command.name}</Text>
          {!!command.description && (
            <Text style={[styles.description, { color: palette.textSecondary }]}>
              {command.description}
            </Text>
          )}
        </Pressable>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  menu: {
    flexGrow: 0,
    marginHorizontal: 16,
    marginTop: 4,
    borderWidth: 1,
    borderRadius: radius.lg,
  },
  row: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 16, paddingVertical: 8 },
  name: { fontFamily: font.interMedium, fontSize: type.body.fontSize },
  description: { fontFamily: font.body, fontSize: type.caption.fontSize },
});

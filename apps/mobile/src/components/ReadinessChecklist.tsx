import { StyleSheet, Text, View } from 'react-native';

import type { ReadinessId, ReadinessRow } from '@/ring/readiness';
import { radius, space, type, usePalette } from '@/theme/tokens';

import { Icon } from './Icon';
import { TextButton } from './TextButton';

/** Make sure it rings: each permission with why it matters, and Allow or a tick. */
export function ReadinessChecklist({
  rows,
  onFix,
}: {
  rows: readonly ReadinessRow[];
  onFix: (id: ReadinessId) => void;
}) {
  const palette = usePalette();
  return (
    <View style={[styles.list, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      {rows.map((row) => {
        const hint = !row.done && row.hint !== undefined ? row.hint : undefined;
        const state = row.done ? 'done' : 'not allowed yet';
        return (
          <View key={row.id} style={styles.row}>
            <View
              accessible
              accessibilityLabel={`${row.title}, ${state}${hint === undefined ? '' : `. ${hint}`}`}
              style={styles.copy}
            >
              <Icon name={row.icon} size={20} color={palette.textSecondary} />
              <View style={styles.text}>
                <Text style={[type.bodyEmphasis, { color: palette.textPrimary }]}>{row.title}</Text>
                <Text style={[type.caption, { color: palette.textSecondary }]}>{row.reason}</Text>
                {hint !== undefined && (
                  <Text style={[type.caption, { color: palette.textTertiary }]}>{hint}</Text>
                )}
              </View>
            </View>
            {row.done ? (
              <View style={styles.tick}>
                <Icon name="check" size={20} color={palette.accent} />
              </View>
            ) : (
              <TextButton
                label="Allow"
                accessibilityLabel={`Allow ${row.title}`}
                onPress={() => onFix(row.id)}
              />
            )}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { borderRadius: radius.lg, borderWidth: 1, paddingVertical: space.sm },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
  },
  copy: { flex: 1, flexDirection: 'row', gap: space.md },
  text: { flex: 1, gap: space.xs },
  tick: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
});

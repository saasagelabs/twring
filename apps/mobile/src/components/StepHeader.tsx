import { StyleSheet, Text, View } from 'react-native';

import { radius, space, type, usePalette } from '@/theme/tokens';

export interface SubStep {
  step: number;
  total: number;
}

export function stepLabel(step: number, total: number, sub?: SubStep): string {
  const main = `Step ${step} of ${total}`;
  return sub === undefined ? main : `${main} · ${sub.step} of ${sub.total}`;
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** How full the bar is: whole steps done, plus the share of the current step's sub-steps. */
export function stepFraction(step: number, total: number, sub?: SubStep): number {
  if (total <= 0) return 0;
  const within = sub === undefined || sub.total <= 0 ? 1 : clamp(sub.step / sub.total);
  return clamp((step - 1 + within) / total);
}

/** "Step N of M" over a thin bar: where the user is in first run, read as one progress bar. */
export function StepHeader({ step, total, sub }: { step: number; total: number; sub?: SubStep }) {
  const palette = usePalette();
  const label = stepLabel(step, total, sub);
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: total, now: step }}
      style={styles.wrap}
    >
      <Text style={[type.caption, { color: palette.textSecondary }]}>{label}</Text>
      <View style={[styles.track, { backgroundColor: palette.inactive }]}>
        <View
          style={[
            styles.fill,
            { backgroundColor: palette.accent, width: `${stepFraction(step, total, sub) * 100}%` },
          ]}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: space.sm },
  track: { height: space.xs, borderRadius: radius.pill, overflow: 'hidden' },
  fill: { height: space.xs, borderRadius: radius.pill },
});

import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { font } from '@/theme/fonts';
import { cutEdge, radius, space, type, usePalette, callPalette } from '@/theme/tokens';

import { Icon, type IconName } from './Icon';

export function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  const palette = usePalette();
  return (
    <View style={styles.group}>
      <Text
        accessibilityRole="header"
        style={[type.sectionLabel, { color: palette.textSecondary }]}
      >
        {title}
      </Text>
      <View
        style={[
          styles.card,
          { backgroundColor: palette.surface, borderColor: palette.border, boxShadow: cutEdge },
        ]}
      >
        {children}
      </View>
    </View>
  );
}

interface SettingsRowProps {
  label: string;
  value?: string;
  onPress?: () => void;
  /** The icon on the right of a pressable row: the arrow opens something, others act here. */
  action?: IconName;
  accessibilityHint?: string;
  /** Overrides the spoken label (default: label, then value). */
  accessibilityLabel?: string;
  divider?: boolean;
  icon?: IconName;
  danger?: boolean;
  mono?: boolean;
  /** `inline` puts a short value on the right; `stacked` puts a sentence under the label. */
  layout?: 'inline' | 'stacked';
}

/** The same accessibility shape as Row, inside the grouped settings card. */
export function SettingsRow({
  label,
  value,
  onPress,
  action = 'chev',
  accessibilityHint,
  accessibilityLabel,
  divider = true,
  icon,
  danger = false,
  mono = false,
  layout = 'inline',
}: SettingsRowProps) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const inline = layout === 'inline' && fontScale <= 1.3;
  // Look v2: the divider is inset to the text, not edge to edge.
  const line = {
    borderColor: palette.border,
    borderBottomWidth: divider ? StyleSheet.hairlineWidth : 0,
    marginHorizontal: space.lg,
  };
  const content = (
    <>
      {icon !== undefined && (
        <View style={styles.iconBox} importantForAccessibility="no" accessibilityElementsHidden>
          <Icon name={icon} size={14} color={palette.iconMuted} />
        </View>
      )}
      <View style={inline ? styles.inline : styles.text}>
        <Text
          style={[
            styles.label,
            inline && styles.inlineLabel,
            { color: danger ? palette.danger : palette.textPrimary },
          ]}
        >
          {label}
        </Text>
        {value !== undefined && (
          <Text
            numberOfLines={inline ? 1 : undefined}
            style={[
              styles.value,
              mono && styles.mono,
              inline && styles.inlineValue,
              { color: palette.textSecondary },
            ]}
          >
            {value}
          </Text>
        )}
      </View>
      {onPress !== undefined && (
        <View importantForAccessibility="no" accessibilityElementsHidden>
          <Icon name={action} size={16} color={palette.textSecondary} />
        </View>
      )}
    </>
  );
  if (onPress === undefined)
    return (
      <View accessible style={[styles.row, line]}>
        {content}
      </View>
    );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        accessibilityLabel ?? (value !== undefined ? `${label}, ${value}` : label)
      }
      accessibilityHint={accessibilityHint}
      onPress={onPress}
      style={({ pressed }) => [styles.row, line, { opacity: pressed ? 0.6 : 1 }]}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  group: { gap: space.sm },
  card: { borderRadius: radius.card, borderWidth: 1, overflow: 'hidden' },
  row: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingVertical: 14,
  },
  iconBox: {
    width: 28,
    height: 28,
    borderRadius: radius.xs,
    backgroundColor: callPalette.surfaceRaised,
    alignItems: 'center',
    justifyContent: 'center',
  },
  text: { flex: 1, gap: 2 },
  inline: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: space.md },
  inlineLabel: { flex: 1 },
  // Look v2: a value on the right of a row reads at body size, as in the picture.
  inlineValue: { maxWidth: '55%', textAlign: 'right', fontSize: type.body.fontSize },
  label: { fontFamily: font.bodyEmphasis, fontSize: type.rowLabel.fontSize, letterSpacing: -0.2 },
  value: { fontFamily: font.body, fontSize: type.support.fontSize, lineHeight: 19 },
  mono: { fontFamily: font.mono },
});

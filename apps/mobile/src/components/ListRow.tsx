import { LinearGradient } from 'expo-linear-gradient';
import type { ReactNode } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type AccessibilityActionEvent,
  type AccessibilityActionInfo,
} from 'react-native';

import { font } from '@/theme/fonts';

import { Icon, type IconName } from './Icon';
import { MiniWave } from './MiniWave';
import { glow, radius, space, type, usePalette } from '@/theme/tokens';

interface Props {
  avatar: ReactNode;
  title: string;
  /** Lines the title may use; a name stays on one, an action label may take two. */
  titleLines?: 1 | 2;
  titleTone?: 'primary' | 'secondary';
  /** A small pin (before the time; on the card, on the status line): pinned to the top. */
  pinned?: boolean;
  meta?: string;
  metaTone?: 'tertiary' | 'accent';
  line?: string;
  /** Lines the status line may use; a chat preview stays on one, a status or next step takes two. */
  lineLines?: 1 | 2;
  lineTone?: 'secondary' | 'accent' | 'danger' | 'working';
  /** A small icon before the status line, in the line's colour (cyan on a quiet line). */
  lineIcon?: IconName;
  line2?: string;
  badge?: number;
  /** A 48 px control column; reserved on Agents so every row's columns line up. */
  right?: ReactNode;
  onPress?: () => void;
  onLongPress?: () => void;
  accessibilityActions?: readonly AccessibilityActionInfo[];
  onAccessibilityAction?: (event: AccessibilityActionEvent) => void;
  accessibilityLabel: string;
  accessibilityHint?: string;
  /**
   * 'hero' draws the row as the large teal card at the top of Agents (look v2); 'compact' is the
   * shorter Recents row with no divider. Content, taps and labels are the same in every look.
   */
  look?: 'row' | 'hero' | 'compact';
}

/** The one list row: avatar, title and time, a status line, and a fixed right column. */
export function ListRow({
  avatar,
  title,
  titleLines = 1,
  titleTone = 'primary',
  pinned = false,
  meta,
  metaTone = 'tertiary',
  line,
  lineLines = 1,
  lineTone = 'secondary',
  lineIcon,
  line2,
  badge,
  right,
  onPress,
  onLongPress,
  accessibilityActions,
  onAccessibilityAction,
  accessibilityLabel,
  accessibilityHint,
  look = 'row',
}: Props) {
  const hero = look === 'hero';
  const compact = look === 'compact';
  const palette = usePalette();
  const lineColor = {
    secondary: palette.textSecondary,
    accent: palette.accent,
    danger: palette.danger,
    working: palette.accent,
  }[lineTone];
  const showBadge = badge !== undefined && badge > 0;
  const pin = pinned && <Icon name="pin" size={16} color={palette.textSecondary} />;
  const main = (
    <>
      {avatar}
      <View style={styles.text}>
        <View style={styles.line}>
          <Text
            // The card has room for a second line, so a name is never cut there.
            numberOfLines={hero ? 2 : titleLines}
            style={[
              styles.title,
              hero && styles.heroTitle,
              { color: titleTone === 'primary' ? palette.textPrimary : palette.textSecondary },
            ]}
          >
            {title}
          </Text>
          {!hero && pin}
          {meta !== undefined && (
            <Text
              numberOfLines={1}
              style={[
                type.support,
                { color: metaTone === 'accent' ? palette.accent : palette.textTertiary },
              ]}
            >
              {meta}
            </Text>
          )}
        </View>
        {(line !== undefined || showBadge || (hero && pinned)) && (
          <View style={styles.line}>
            {/* The wave moves only while the line says the agent is really working. */}
            {hero && lineTone === 'working' && <MiniWave size={20} color={palette.accent} active />}
            {lineIcon !== undefined && (
              <Icon
                name={lineIcon}
                size={14}
                color={lineTone === 'danger' ? palette.danger : palette.accent}
              />
            )}
            <Text
              numberOfLines={lineLines}
              style={[styles.sub, { color: lineColor }, lineTone === 'working' && styles.italic]}
            >
              {line ?? ''}
            </Text>
            {hero && pin}
            {showBadge && (
              <View style={[styles.badge, { backgroundColor: palette.accent }]}>
                <Text style={[styles.badgeText, { color: palette.onAccent }]}>
                  {badge > 99 ? '99+' : String(badge)}
                </Text>
              </View>
            )}
          </View>
        )}
        {line2 !== undefined && (
          <Text numberOfLines={2} style={[type.support, { color: palette.textTertiary }]}>
            {line2}
          </Text>
        )}
      </View>
    </>
  );
  return (
    <View
      style={[
        styles.row,
        hero && [styles.hero, { borderColor: palette.borderAccent, boxShadow: glow.card }],
        compact && styles.compactRow,
      ]}
    >
      {hero && (
        <LinearGradient
          pointerEvents="none"
          colors={[palette.heroFrom, palette.heroTo]}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={[StyleSheet.absoluteFill, styles.heroFill]}
        />
      )}
      {onPress !== undefined || onLongPress !== undefined ? (
        <Pressable
          {...(onPress !== undefined && { accessibilityRole: 'button' as const })}
          accessibilityLabel={accessibilityLabel}
          accessibilityHint={accessibilityHint}
          accessibilityActions={accessibilityActions}
          onAccessibilityAction={onAccessibilityAction}
          onPress={onPress}
          onLongPress={onLongPress}
          style={({ pressed }) => [
            styles.main,
            compact && styles.compactRow,
            { opacity: pressed ? 0.6 : 1 },
          ]}
        >
          {main}
        </Pressable>
      ) : (
        <View
          accessible
          accessibilityLabel={accessibilityLabel}
          accessibilityHint={accessibilityHint}
          accessibilityActions={accessibilityActions}
          onAccessibilityAction={onAccessibilityAction}
          style={[styles.main, compact && styles.compactRow]}
        >
          {main}
        </View>
      )}
      {(right !== undefined || !compact) && (
        <View testID="list-row-right" style={styles.right}>
          {right}
        </View>
      )}
      {/* Look v2: the divider starts under the text, not under the photo; cards and Recents have none. */}
      {look === 'row' && (
        <View
          importantForAccessibility="no"
          accessibilityElementsHidden
          style={[styles.divider, { backgroundColor: palette.border }]}
        />
      )}
    </View>
  );
}

/** A 44 point photo plus the gap to the text. */
const DIVIDER_INSET = 44 + space.lg;

const styles = StyleSheet.create({
  row: { minHeight: 84, flexDirection: 'row', alignItems: 'center', gap: space.md },
  /** The large card: about 17 points in from its rounded edge, as in the picture. */
  hero: {
    borderRadius: radius.card,
    borderWidth: 1,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
  },
  heroFill: { borderRadius: radius.card - 1 },
  /** Recents rows sit closer together: about 62 points each in the picture. */
  compactRow: { minHeight: 62 },
  divider: {
    position: 'absolute',
    left: DIVIDER_INSET,
    right: 0,
    bottom: 0,
    height: StyleSheet.hairlineWidth,
  },
  main: {
    flex: 1,
    minHeight: 84,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.lg,
    paddingVertical: space.md,
  },
  text: { flex: 1, gap: 2 },
  line: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  title: { flex: 1, ...type.rowTitle },
  heroTitle: type.heroName,
  sub: { flex: 1, fontFamily: font.body, fontSize: type.body.fontSize },
  italic: { fontStyle: 'italic' },
  badge: {
    minWidth: 20,
    minHeight: 20,
    paddingHorizontal: 6,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: { fontFamily: font.bodyEmphasis, fontSize: type.microLabel.fontSize },
  right: { width: 48, alignItems: 'center', justifyContent: 'center' },
});

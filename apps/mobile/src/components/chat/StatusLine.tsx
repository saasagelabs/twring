import { LinearGradient } from 'expo-linear-gradient';
import { useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import { font } from '@/theme/fonts';
import { radius, usePalette, type } from '@/theme/tokens';
import type { StatusLineContent } from './status-line';

function Dot({ delay, color, still }: { delay: number; color: string; still: boolean }) {
  const opacity = useSharedValue(still ? 1 : 0.3);
  useEffect(() => {
    if (!still)
      opacity.value = withDelay(delay, withRepeat(withTiming(1, { duration: 450 }), -1, true));
  }, [delay, opacity, still]);
  const motion = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return <Animated.View style={[styles.dot, { backgroundColor: color }, motion]} />;
}

/** The room the newest message keeps free for the status line: a full touch target, so Stop never
 * lies over a message. */
export const STATUS_LINE_ROOM = 48;

/**
 * Lies over the bottom of the list, so status changes never move the list or the keyboard and an
 * empty line leaves no gap: older messages fade out under it instead of being cut off.
 */
export function StatusLine({
  name,
  content,
  onStop,
  onRetry,
  onDelete,
}: {
  name: string;
  content: StatusLineContent;
  onStop: () => void;
  onRetry: (clientId: string) => void;
  onDelete: (clientId: string) => void;
}) {
  const palette = usePalette();
  const reduced = useReducedMotion();
  return (
    <View
      accessibilityLiveRegion="polite"
      accessibilityLabel={
        content.kind === 'working'
          ? (content.spoken ??
            (content.label ? `${name} is working: ${content.label}` : `${name} is working`))
          : undefined
      }
      pointerEvents={content.kind === 'empty' ? 'none' : 'auto'}
      style={styles.line}
    >
      <LinearGradient
        pointerEvents="none"
        colors={[palette.fadeStart, palette.background, palette.background]}
        locations={content.kind === 'empty' ? [0, 1, 1] : [0, 0.3, 1]}
        style={StyleSheet.absoluteFill}
      />
      {content.kind === 'working' && (
        <>
          <Text numberOfLines={1} style={[styles.working, { color: palette.accent }]}>
            {content.text}
          </Text>
          <View style={styles.dots}>
            <Dot delay={0} color={palette.accent} still={reduced} />
            <Dot delay={150} color={palette.accent} still={reduced} />
            <Dot delay={300} color={palette.accent} still={reduced} />
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Stop"
            accessibilityHint={`Stops ${name}`}
            style={styles.stop}
            onPress={onStop}
          >
            {({ pressed }) => (
              <View
                style={[
                  styles.stopPill,
                  {
                    backgroundColor: palette.surface,
                    borderColor: palette.border,
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
              >
                <View style={[styles.stopMark, { backgroundColor: palette.textPrimary }]} />
                <Text style={[styles.stopLabel, { color: palette.textPrimary }]}>Stop</Text>
              </View>
            )}
          </Pressable>
        </>
      )}
      {content.kind === 'status' && (
        <>
          <Text
            style={[
              styles.status,
              { color: content.tone === 'danger' ? palette.danger : palette.textTertiary },
            ]}
          >
            {content.text}
          </Text>
          {content.retryClientId !== undefined && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Retry"
              style={styles.retry}
              onPress={() => onRetry(content.retryClientId!)}
            >
              <Text style={[styles.retryLabel, { color: palette.accent }]}>Retry</Text>
            </Pressable>
          )}
          {content.deleteClientId !== undefined && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Delete"
              style={styles.retry}
              onPress={() => onDelete(content.deleteClientId!)}
            >
              <Text style={[styles.retryLabel, { color: palette.accent }]}>Delete</Text>
            </Pressable>
          )}
        </>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  line: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    minHeight: STATUS_LINE_ROOM,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
  },
  working: { flexShrink: 1, fontSize: type.body.fontSize, fontStyle: 'italic' },
  dots: { flexDirection: 'row', gap: 3 },
  dot: { width: 5, height: 5, borderRadius: 3 },
  // Beside the words it belongs to, on the agent's side: at the right it met the person's own bubble.
  stop: { minHeight: STATUS_LINE_ROOM, justifyContent: 'center', paddingHorizontal: 6 },
  stopPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  stopMark: { width: 9, height: 9, borderRadius: 2 },
  stopLabel: { fontFamily: font.bodyEmphasis, fontSize: type.caption.fontSize },
  status: { flex: 1, fontFamily: font.mono, fontSize: type.microLabel.fontSize },
  retry: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 8 },
  retryLabel: { fontFamily: font.bodyEmphasis, fontSize: type.caption.fontSize },
});

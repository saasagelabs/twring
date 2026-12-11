import type { ServiceNotice } from '@twring/contracts';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon } from '@/components/Icon';
import { TextButton } from '@/components/TextButton';
import { openLegal } from '@/settings/open-legal';
import { radius, space, type, usePalette } from '@/theme/tokens';

/**
 * Most lines the notice text takes on screen. A notice may be 280 characters, which at 200 percent
 * text on a small phone wraps to a dozen lines and would push the agents' Call buttons off the
 * first screen; Read more and screen readers still carry the whole text.
 */
export const SERVICE_BANNER_MAX_LINES = 3;

/**
 * The server's one-line service notice on the Agents screen. Still (no motion), so reduced motion
 * needs nothing; text scales with the system size; the close target is a full 48 pt.
 */
export function ServiceBanner({
  notice,
  onDismiss,
}: {
  notice: ServiceNotice;
  onDismiss: () => void;
}) {
  const palette = usePalette();
  const [openFailed, setOpenFailed] = useState<string | undefined>(undefined);
  const url = notice.url;
  return (
    <View
      accessibilityRole="summary"
      accessibilityLiveRegion="polite"
      style={[styles.banner, { backgroundColor: palette.surface, borderColor: palette.border }]}
    >
      <View style={styles.body}>
        <Icon name="info" size={16} color={palette.textSecondary} />
        <View style={styles.texts}>
          <Text
            numberOfLines={SERVICE_BANNER_MAX_LINES}
            accessibilityLabel={notice.text}
            style={[type.caption, { color: palette.textPrimary }]}
          >
            {notice.text}
          </Text>
          {url !== undefined && (
            <View style={styles.link}>
              <TextButton
                label="Read more"
                accessibilityRole="link"
                accessibilityHint="Opens twring.com in your browser"
                onPress={() => {
                  void openLegal(url).then(setOpenFailed);
                }}
              />
            </View>
          )}
          {openFailed !== undefined && (
            <Text
              accessibilityRole="alert"
              style={[type.caption, { color: palette.textSecondary }]}
            >
              {openFailed}
            </Text>
          )}
        </View>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss notice"
        onPress={onDismiss}
        style={({ pressed }) => [styles.close, { opacity: pressed ? 0.6 : 1 }]}
      >
        <Icon name="x" size={18} color={palette.iconQuiet} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    borderWidth: 1,
    borderRadius: radius.md,
    paddingLeft: space.md,
    paddingVertical: space.xs,
    marginBottom: space.md,
  },
  body: { flex: 1, flexDirection: 'row', gap: space.sm, paddingTop: space.sm },
  texts: { flex: 1, gap: space.xs },
  link: { alignSelf: 'flex-start' },
  close: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
});

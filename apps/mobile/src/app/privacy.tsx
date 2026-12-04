import { Linking, StyleSheet, Text, View } from 'react-native';

import { Screen } from '@/components/Screen';
import { TextButton } from '@/components/TextButton';
import { PRIVACY_POLICY_URL, PRIVACY_SECTIONS } from '@/privacy/policy-sections';
import { font } from '@/theme/fonts';
import { space, type, usePalette } from '@/theme/tokens';

/** Settings → Privacy: what Twring processes and keeps, in plain words. */
export default function PrivacyScreen() {
  const palette = usePalette();
  return (
    <Screen back title="Privacy">
      {PRIVACY_SECTIONS.map((section, index) => (
        <View
          key={section.title}
          style={[
            styles.section,
            index > 0 && { borderColor: palette.border, borderTopWidth: StyleSheet.hairlineWidth },
          ]}
        >
          <Text accessibilityRole="header" style={[styles.heading, { color: palette.textPrimary }]}>
            {section.title}
          </Text>
          {section.body.map((line) => (
            <Text key={line} style={[styles.body, { color: palette.textSecondary }]}>
              {line}
            </Text>
          ))}
        </View>
      ))}
      <TextButton
        label="Read the full privacy policy"
        accessibilityHint="Opens twring.com in your browser"
        onPress={() => void Linking.openURL(PRIVACY_POLICY_URL).catch(() => undefined)}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  section: { gap: space.md, paddingVertical: space.lg },
  heading: { fontFamily: font.title, fontSize: type.title.fontSize, letterSpacing: -0.4 },
  body: { fontFamily: font.body, fontSize: type.body.fontSize, lineHeight: 24 },
});

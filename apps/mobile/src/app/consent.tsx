import { useState } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';

import { authController, useAuth } from '@/auth';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Screen } from '@/components/Screen';
import { TextButton } from '@/components/TextButton';
import { CONSENT_COPY } from '@/consent/copy';
import { giveConsent } from '@/consent/state';
import { firstRunUser } from '@/onboarding/state';
import { PRIVACY_POLICY_URL } from '@/privacy/policy-sections';
import { space, type, usePalette } from '@/theme/tokens';

/**
 * Once per account on this phone, before anything else signed in: where the person's voice,
 * words and files go, and their yes to it (App Store 5.1.2(i), Play user data policy).
 */
export default function ConsentScreen() {
  const palette = usePalette();
  const auth = useAuth();
  const [notNow, setNotNow] = useState(false);
  const userId = firstRunUser(auth);

  return (
    <Screen
      footer={
        <PrimaryButton
          label={CONSENT_COPY.agree}
          disabled={userId === undefined}
          onPress={() => {
            if (userId !== undefined) void giveConsent(userId);
          }}
        />
      }
    >
      <View style={styles.body}>
        <Text accessibilityRole="header" style={[type.title, { color: palette.textPrimary }]}>
          {CONSENT_COPY.title}
        </Text>
        <Text style={[type.body, { color: palette.textSecondary }]}>{CONSENT_COPY.intro}</Text>
        {CONSENT_COPY.items.map((item) => (
          <View key={item.title} accessible style={styles.item}>
            <Text style={[type.bodyEmphasis, { color: palette.textPrimary }]}>{item.title}</Text>
            <Text style={[type.body, { color: palette.textSecondary }]}>{item.body}</Text>
          </View>
        ))}
        <Text style={[type.body, { color: palette.textPrimary }]}>{CONSENT_COPY.aiLine}</Text>
        <View style={styles.links}>
          <TextButton
            label={CONSENT_COPY.privacy}
            accessibilityRole="link"
            accessibilityHint="Opens twring.com in your browser"
            onPress={() => void Linking.openURL(PRIVACY_POLICY_URL).catch(() => undefined)}
          />
          <TextButton
            label={CONSENT_COPY.notNow}
            expanded={notNow}
            onPress={() => setNotNow(true)}
          />
        </View>
        {notNow && (
          <View accessibilityLiveRegion="polite" style={styles.item}>
            <Text style={[type.body, { color: palette.textSecondary }]}>{CONSENT_COPY.needed}</Text>
            <TextButton
              label={CONSENT_COPY.signOut}
              accessibilityHint="Signs out of this account"
              onPress={() => void authController()?.signOut()}
            />
          </View>
        )}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  body: { gap: space.lg, paddingTop: space.lg },
  item: { gap: space.xs },
  links: { flexDirection: 'row', flexWrap: 'wrap', gap: space.md },
});

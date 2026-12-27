import { USERNAME_MAX_LENGTH } from '@twring/contracts';
import { router } from 'expo-router';
import { useEffect } from 'react';
import { AccessibilityInfo, Platform, StyleSheet, Text, View } from 'react-native';

import { ErrorNotice } from '@/components/ErrorNotice';
import { Field } from '@/components/Field';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Screen } from '@/components/Screen';
import { TextButton } from '@/components/TextButton';
import { playCallFeedback } from '@/platform/haptics';
import { changeRule } from '@/settings/username';
import { useUsername } from '@/settings/use-username';
import { space, type, usePalette } from '@/theme/tokens';

/** Settings, Username: one name, checked while it is typed (ADR-066). */
export default function UsernameScreen() {
  const palette = usePalette();
  const form = useUsername(() => {
    playCallFeedback('connected');
    router.back();
  });
  const { identity, line } = form;
  // iPhones have no live region: VoiceOver is told the answer. Android reads the line itself.
  const answer = line.settled ? line.text : undefined;
  useEffect(() => {
    if (Platform.OS === 'ios' && answer !== undefined)
      AccessibilityInfo.announceForAccessibility(answer);
  }, [answer]);
  const locked = identity !== undefined && identity.username_change_at !== null;
  const tone = { plain: palette.textSecondary, good: palette.accent, bad: palette.danger };

  return (
    <Screen
      title="Username"
      back
      footer={
        identity !== undefined && !locked ? (
          <PrimaryButton
            label={form.saving ? 'Saving…' : 'Save'}
            disabled={form.saving || line.blocked}
            onPress={form.save}
          />
        ) : undefined
      }
    >
      <View style={styles.body}>
        {identity !== undefined && (
          <Text style={[type.body, { color: palette.textSecondary }]}>
            Only you and Twring support can see it. {changeRule(identity, new Date())}
          </Text>
        )}
        {locked && (
          <Text selectable style={[type.title, { color: palette.textPrimary }]}>
            @{identity.username}
          </Text>
        )}
        {identity !== undefined && !locked && (
          <View style={styles.name}>
            <Field
              label="Username"
              placeholder="yourname"
              value={form.typed}
              onChangeText={form.setTyped}
              maxLength={USERNAME_MAX_LENGTH}
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              autoComplete="off"
              importantForAutofill="no"
              returnKeyType="done"
              onSubmitEditing={form.save}
            />
            <Text accessibilityLiveRegion="polite" style={[type.body, { color: tone[line.tone] }]}>
              {line.text}
            </Text>
            {line.suggestions.length > 0 && (
              <View style={styles.suggestions}>
                {line.suggestions.map((name) => (
                  <TextButton
                    key={name}
                    label={name}
                    accessibilityLabel={`Use ${name}`}
                    onPress={() => form.setTyped(name)}
                  />
                ))}
              </View>
            )}
          </View>
        )}
        {form.error !== undefined && <ErrorNotice error={form.error} onRetry={form.save} />}
        {form.loadError !== undefined && identity === undefined && (
          <ErrorNotice error={form.loadError} onRetry={form.reload} />
        )}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  body: { gap: space.lg, paddingTop: space.lg },
  name: { gap: space.sm },
  suggestions: { flexDirection: 'row', flexWrap: 'wrap', columnGap: space.lg },
});

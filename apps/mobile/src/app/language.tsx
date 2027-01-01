import { isTrialLanguage, type SpeakerLanguage, type VoiceListResponse } from '@twring/contracts';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { apiErrorCopy, twringApi, type ErrorCopy } from '@/api';
import { ErrorNotice } from '@/components/ErrorNotice';
import { Icon } from '@/components/Icon';
import { NoticeLine } from '@/components/NoticeLine';
import { Screen } from '@/components/Screen';
import {
  LANGUAGE_EXPLANATION,
  defaultVoiceGapNote,
  languageAccessibilityLabel,
  languageName,
  offeredLanguages,
  switchesNote,
} from '@/language/language';
import { languageStore, useLanguageState } from '@/language/store';
import { playCallFeedback } from '@/platform/haptics';
import { radius, space, type, usePalette } from '@/theme/tokens';

/** Settings, Language you speak: tapping a language saves it at once. */
export default function LanguageScreen() {
  const palette = usePalette();
  const current = useLanguageState();
  const [saving, setSaving] = useState<SpeakerLanguage | undefined>(undefined);
  const [error, setError] = useState<{ copy: ErrorCopy; language: SpeakerLanguage }>();
  const selected = current.status === 'loaded' ? current.language : undefined;
  const languages = offeredLanguages(
    current.status === 'loaded' ? current.trialLanguages : undefined,
  );
  const switches = current.status === 'loaded' ? switchesNote(current.switchesTo ?? []) : undefined;
  // The server's voices: the note under the list needs the default voice. Read again when a trial
  // language is chosen, since only then does the server list the voices that speak it (ADR-059).
  const trial = selected !== undefined && isTrialLanguage(selected);
  const [voices, setVoices] = useState<VoiceListResponse>();
  useEffect(() => {
    const controller = new AbortController();
    twringApi()
      ?.listVoices(controller.signal)
      .then(
        (list) => setVoices(list),
        () => undefined,
      );
    return () => controller.abort();
  }, [trial]);
  const shown = saving ?? selected;
  const voiceNote =
    voices === undefined || shown === undefined
      ? undefined
      : defaultVoiceGapNote(voices.voices, voices.default_voice_id, shown);

  function choose(language: SpeakerLanguage) {
    const api = twringApi();
    if (api?.setLanguage === undefined || saving !== undefined || language === selected) return;
    setSaving(language);
    setError(undefined);
    languageStore
      .save(language)
      .then(
        () => {
          playCallFeedback('connected');
        },
        (reason: unknown) => {
          const copy = apiErrorCopy(reason);
          setError({
            language,
            copy: {
              ...copy,
              message: `${languageName(language)} was not saved. ${copy.message}`,
            },
          });
          playCallFeedback('error');
        },
      )
      .finally(() => setSaving(undefined));
  }

  return (
    <Screen back title="Language you speak">
      <Text style={[type.body, { color: palette.textSecondary }]}>{LANGUAGE_EXPLANATION}</Text>
      {switches !== undefined && (
        <Text style={[type.body, { color: palette.textSecondary }]}>{switches}</Text>
      )}
      {error !== undefined && (
        <ErrorNotice error={error.copy} onRetry={() => choose(error.language)} />
      )}
      {voiceNote !== undefined && <NoticeLine text={voiceNote} />}
      <View accessibilityRole="radiogroup" accessibilityLabel="Languages" style={styles.choices}>
        {languages.map((language) => {
          const chosen = shown === language;
          return (
            <Pressable
              key={language}
              accessibilityRole="radio"
              accessibilityLabel={languageAccessibilityLabel(language)}
              accessibilityState={{ checked: chosen, busy: saving === language }}
              onPress={() => choose(language)}
              style={({ pressed }) => [
                styles.row,
                {
                  backgroundColor: chosen ? palette.accentTint : palette.surface,
                  borderColor: chosen ? palette.borderAccent : 'transparent',
                  opacity: pressed ? 0.7 : 1,
                },
              ]}
            >
              <Text style={[type.body, styles.label, { color: palette.textPrimary }]}>
                {languageName(language)}
              </Text>
              {saving === language ? (
                <ActivityIndicator
                  accessibilityLabel={`Saving ${languageName(language)}`}
                  color={palette.textSecondary}
                />
              ) : (
                chosen && <Icon name="check" size={18} color={palette.accent} />
              )}
            </Pressable>
          );
        })}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  choices: { gap: space.sm },
  row: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: space.md,
  },
  label: { flex: 1 },
});

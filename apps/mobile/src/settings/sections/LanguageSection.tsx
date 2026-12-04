import { router } from 'expo-router';

import { SettingsGroup, SettingsRow } from '@/components/SettingsGroup';
import { UnavailableRow } from '@/components/UnavailableRow';
import { languageName } from '@/language/language';
import { languageStore, useLanguageState } from '@/language/store';

import type { SettingsGroupSpec } from '../groups';

const LANGUAGE_LABEL = 'Language you speak';

/**
 * The language you speak. Hidden while unknown and on a server with no such setting; when the
 * server cannot be reached the row keeps its place and offers Try again.
 */
export function LanguageSection({ group }: { group: SettingsGroupSpec }) {
  const language = useLanguageState();
  if (language.status === 'failed')
    return (
      <SettingsGroup title={group.title}>
        <UnavailableRow
          label={LANGUAGE_LABEL}
          divider={false}
          onRetry={() => languageStore.load(true)}
        />
      </SettingsGroup>
    );
  if (language.status !== 'loaded') return null;
  return (
    <SettingsGroup title={group.title}>
      <SettingsRow
        label={LANGUAGE_LABEL}
        value={languageName(language.language)}
        accessibilityHint="Opens the list of languages"
        onPress={() => router.push('/language')}
        divider={false}
      />
    </SettingsGroup>
  );
}

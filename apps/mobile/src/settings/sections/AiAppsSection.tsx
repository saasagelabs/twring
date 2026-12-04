import { router } from 'expo-router';

import { SettingsGroup, SettingsRow } from '@/components/SettingsGroup';

import type { SettingsGroupSpec } from '../groups';

/** The AI apps that can ring and message you. */
export function AiAppsSection({ group }: { group: SettingsGroupSpec }) {
  return (
    <SettingsGroup title={group.title}>
      <SettingsRow
        label="Connected AI apps"
        value="Manage apps that can ring and message you"
        layout="stacked"
        onPress={() => router.push('/settings/connected-apps')}
        divider={false}
      />
    </SettingsGroup>
  );
}

import { router } from 'expo-router';

import { startCall } from '@/call/start';
import { SettingsGroup, SettingsRow } from '@/components/SettingsGroup';
import { mobileEnv } from '@/config/env';
import { activeServerUrl } from '@/servers/active';

import type { SettingsGroupSpec } from '../groups';

/** Development builds only: the server in use, a test line and the component gallery. */
export function DeveloperSection({ group }: { group: SettingsGroupSpec }) {
  return (
    <SettingsGroup title={group.title}>
      {mobileEnv.ok && (
        <>
          <SettingsRow label="Server address" value={activeServerUrl()} />
          <SettingsRow label="Environment" value={mobileEnv.env.CORD_ENV} />
        </>
      )}
      <SettingsRow
        label="Call test line"
        value="Development builds only. Twring says back what it heard."
        layout="stacked"
        onPress={() => startCall()}
      />
      {__DEV__ && (
        <SettingsRow
          label="Component gallery"
          value="Preview shared components"
          layout="stacked"
          onPress={() => router.push('/dev-components')}
          divider={false}
        />
      )}
    </SettingsGroup>
  );
}

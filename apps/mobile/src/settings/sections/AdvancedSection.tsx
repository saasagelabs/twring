import { router } from 'expo-router';

import { SettingsGroup, SettingsRow } from '@/components/SettingsGroup';
import { UnavailableRow } from '@/components/UnavailableRow';

import { rowDivider, type SettingsGroupSpec } from '../groups';

/** For people who run their own pieces: voice accounts, private chats and their own server. */
export function AdvancedSection({
  group,
  voiceServiceUnavailable = false,
  onRetryVoiceService,
}: {
  group: SettingsGroupSpec;
  /** The server has voice services but did not answer: the row stays and offers Try again. */
  voiceServiceUnavailable?: boolean;
  onRetryVoiceService?: () => void | Promise<void>;
}) {
  const has = (id: (typeof group.rows)[number]) => group.rows.includes(id);
  return (
    <SettingsGroup title={group.title}>
      {has('voice-service') && voiceServiceUnavailable && (
        <UnavailableRow
          label="Use your own voice service"
          divider={rowDivider(group.rows, 'voice-service')}
          onRetry={() => onRetryVoiceService?.()}
        />
      )}
      {has('voice-service') && !voiceServiceUnavailable && (
        <SettingsRow
          label="Use your own voice service"
          value="Use your own Deepgram, Cartesia or xAI"
          layout="stacked"
          onPress={() => router.push('/settings/voice-accounts')}
          divider={rowDivider(group.rows, 'voice-service')}
        />
      )}
      {has('private-chats') && (
        <SettingsRow
          label="Private chats"
          value="Devices and recovery key"
          layout="stacked"
          onPress={() => router.push('/private/devices')}
          divider={rowDivider(group.rows, 'private-chats')}
        />
      )}
      {has('own-server') && (
        <SettingsRow
          label="Use my own server"
          value="Connect to a Twring server you run"
          layout="stacked"
          accessibilityHint="Opens the page where you add your server"
          onPress={() => router.push('/pair')}
          divider={rowDivider(group.rows, 'own-server')}
        />
      )}
    </SettingsGroup>
  );
}

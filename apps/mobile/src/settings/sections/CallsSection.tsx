import { RingSettings } from '@/components/RingSettings';
import { SettingsGroup } from '@/components/SettingsGroup';

import type { Usage } from '../use-settings-data';
import { usageRow } from './usage-row';

/** Ring settings and today's calling (the Calls rows). */
export function CallsSection({
  title,
  signedIn,
  usage,
  selfhosted,
  chatsAvailable,
  onRetryUsage,
}: {
  title: string;
  signedIn: boolean;
  /** A self-hosted server keeps no daily allowance, so there is nothing to show or retry. */
  selfhosted: boolean;
  usage: Usage;
  chatsAvailable: boolean;
  onRetryUsage: () => void | Promise<void>;
}) {
  const row = selfhosted || !signedIn ? undefined : usageRow(usage, onRetryUsage);
  if (signedIn) return <RingSettings footer={row} chatsAvailable={chatsAvailable} />;
  return row === undefined ? null : <SettingsGroup title={title}>{row}</SettingsGroup>;
}

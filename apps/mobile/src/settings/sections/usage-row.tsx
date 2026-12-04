import { SettingsRow } from '@/components/SettingsGroup';
import { Skeleton } from '@/components/Skeleton';
import { UnavailableRow } from '@/components/UnavailableRow';
import { usageResetLine, usageSummary } from '@/usage/copy';

import type { Usage } from '../use-settings-data';

const USAGE_LABEL = "Today's calling";

/** Today's calling: always in its place, as a skeleton, the numbers, or an honest "unavailable". */
export function usageRow(usage: Usage, retry: () => void | Promise<void>) {
  if (usage.state === 'loading') return <Skeleton height={52} />;
  if (usage.state === 'unavailable')
    return <UnavailableRow label={USAGE_LABEL} divider={false} onRetry={retry} />;
  const reset = usageResetLine(usage.usage);
  return (
    <SettingsRow
      label={USAGE_LABEL}
      value={[usageSummary(usage.usage), reset].filter((line) => line !== undefined).join('\n')}
      layout="stacked"
      divider={false}
    />
  );
}

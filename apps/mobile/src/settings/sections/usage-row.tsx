import { SettingsRow } from '@/components/SettingsGroup';
import { Skeleton } from '@/components/Skeleton';
import { UnavailableRow } from '@/components/UnavailableRow';
import { usageRowCopy } from '@/usage/copy';

import type { Usage } from '../use-settings-data';

const USAGE_LABEL = "Today's calling";

/** Today's calling (or voice minutes left, with paid plans on): always in its place, as a skeleton, the numbers, or an honest "unavailable". */
export function usageRow(usage: Usage, retry: () => void | Promise<void>) {
  if (usage.state === 'loading') return <Skeleton height={52} />;
  if (usage.state === 'unavailable')
    return <UnavailableRow label={USAGE_LABEL} divider={false} onRetry={retry} />;
  const copy = usageRowCopy(usage.usage);
  return <SettingsRow label={copy.label} value={copy.value} layout="stacked" divider={false} />;
}

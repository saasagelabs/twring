import type { MeUsagePlan } from '@twring/contracts';
import { useCallback, useEffect, useState } from 'react';

import { twringApi, type TwringApi } from '@/api';
import { profileStore } from '@/servers/profiles';

/**
 * The person's plan, only while billing is on and on Twring's own service. Self-host, billing off
 * or shadow, an older server and a failed read all give undefined: the app then looks as before.
 */
export async function loadPlan(
  api: Pick<TwringApi, 'usage'> | undefined,
  hosted: boolean,
  signal?: AbortSignal,
): Promise<MeUsagePlan | undefined> {
  if (!hosted || api === undefined) return undefined;
  try {
    const plan = (await api.usage(signal)).plan;
    return plan?.billing === 'on' ? plan : undefined;
  } catch {
    return undefined;
  }
}

/** With `wanted` false nothing is read: a screen that needs the plan only sometimes. */
export function usePlan(wanted = true): {
  plan: MeUsagePlan | undefined;
  loading: boolean;
  reload: () => void;
} {
  const [plan, setPlan] = useState<MeUsagePlan | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    void loadPlan(twringApi(), profileStore.active().kind === 'hosted', controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return;
        setPlan(next);
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [attempt, wanted]);

  const reload = useCallback(() => {
    setLoading(true);
    setAttempt((n) => n + 1);
  }, []);
  return { plan, loading: wanted && loading, reload };
}

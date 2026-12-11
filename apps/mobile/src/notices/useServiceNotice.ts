import type { ServiceNotice } from '@twring/contracts';
import { useCallback, useState } from 'react';

import { twringApi } from '@/api';
import type { TwringApi } from '@/api/client';
import { useFocusRefresh } from '@/hooks/foreground';
import { secureStore } from '@/platform/secure-store';

/** One SecureStore item per dismissed notice id (ids are letters, digits and dashes). */
export function dismissedKey(id: string): string {
  return `twring.notice_dismissed.${id}`;
}

type Store = Pick<typeof secureStore, 'getItemAsync' | 'setItemAsync'>;

/**
 * The banner to show now, or null. Never throws: an old server (404), a failed or malformed
 * answer, or an unreadable store all mean no banner, so the Agents screen is never blocked.
 */
export async function readServiceNotice(
  api: Pick<TwringApi, 'notice'> | undefined,
  store: Store,
  signal?: AbortSignal,
): Promise<ServiceNotice | null> {
  try {
    const notice = (await api?.notice?.(signal)) ?? null;
    if (notice === null) return null;
    const dismissed = await store.getItemAsync(dismissedKey(notice.id));
    return dismissed === null ? notice : null;
  } catch {
    return null;
  }
}

/** Remembers a dismissal; a failed save only means the banner may show again later. */
export async function dismissServiceNotice(store: Store, id: string): Promise<void> {
  await store.setItemAsync(dismissedKey(id), '1').catch(() => undefined);
}

/** The Agents screen banner: read on focus and return to the foreground, hidden once dismissed. */
export function useServiceNotice(): { notice: ServiceNotice | null; dismiss: () => void } {
  const [notice, setNotice] = useState<ServiceNotice | null>(null);
  useFocusRefresh(() => {
    const controller = new AbortController();
    void readServiceNotice(twringApi(), secureStore, controller.signal).then((next) => {
      if (!controller.signal.aborted) setNotice(next);
    });
    return () => controller.abort();
  });
  const dismiss = useCallback(() => {
    if (notice === null) return;
    setNotice(null);
    void dismissServiceNotice(secureStore, notice.id);
  }, [notice]);
  return { notice, dismiss };
}

import { useRouter } from 'expo-router';
import { useEffect } from 'react';

import { startShortcutRouting } from './shortcuts';

/**
 * A long-press shortcut on the app icon opens /shortcut?agentId=... (spec 5.6). Use it only in a
 * component that renders once the navigator exists, never in the root layout while it is waiting.
 */
export function useShortcutRouting(): void {
  const router = useRouter();
  useEffect(
    () => startShortcutRouting((href) => router.navigate(href, { withAnchor: true })),
    [router],
  );
}

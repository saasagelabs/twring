import { addBeforeSignOut } from '../auth';
import { secureStore } from '../platform/secure-store';
import { onActiveServerChanged } from '../servers/active';

import type { createDemoLine } from './demo-line';
import { demoLine } from './demo-line';

const KEY = 'twring.demo_enabled';

/** The remembered flag, so a launch offers (or hides) the demo at once. Failures read as unknown. */
export const rememberDemoEnabled = (enabled: boolean): void => {
  void secureStore.setItemAsync(KEY, enabled ? '1' : '0').catch(() => undefined);
};

/** Wires a store to sign-out, server changes and the remembered flag. Returns the undo. */
export function wireDemoLine(
  store: Pick<ReturnType<typeof createDemoLine>, 'reset' | 'hydrate' | 'setRemember'>,
): () => void {
  store.setRemember(rememberDemoEnabled);
  // The next account or server on this phone must not inherit this one's counts.
  const offServer = onActiveServerChanged(() => store.reset());
  addBeforeSignOut(() => {
    store.reset();
    return Promise.resolve();
  });
  void secureStore
    .getItemAsync(KEY)
    .then((value) => {
      if (value === '1' || value === '0') store.hydrate(value === '1');
    })
    .catch(() => undefined);
  return offServer;
}

wireDemoLine(demoLine);

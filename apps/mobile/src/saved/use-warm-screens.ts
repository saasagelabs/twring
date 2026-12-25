import { useEffect } from 'react';

import { twringApi } from '@/api';
import { languageStore } from '@/language/store';
import { warmReadiness } from '@/ring/use-readiness';
import { currentScope } from '@/threads/chats';

import { savedScreens } from './screens';

/** Gets Recents and Settings ready behind Agents: saved copies first, then what was never saved. */
export async function warmScreens(): Promise<void> {
  void warmReadiness();
  await savedScreens.warm();
  void languageStore.load();
  const api = twringApi();
  if (api === undefined) return;
  // History and usage are already read by Agents. A failure here is retried by Settings itself.
  if (savedScreens.peek('ring') === undefined)
    void api.ringSettings().then(savedScreens.saver('ring'), () => undefined);
  if (savedScreens.peek('voice') === undefined) {
    const save = savedScreens.saver('voice');
    void api.listSpeechKeys().then(
      () => save('on'),
      () => undefined,
    );
  }
}

/** Runs once per account and server while the tabs are up. */
export function useWarmScreens(): void {
  const scope = currentScope();
  useEffect(() => {
    if (scope !== undefined) void warmScreens();
  }, [scope]);
}

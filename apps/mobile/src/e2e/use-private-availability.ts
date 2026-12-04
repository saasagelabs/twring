import { useEffect, useState } from 'react';

import { twringApi } from '@/api';
import { activeServerUrl } from '@/servers/active';
import { currentScope } from '@/threads/chats';

import { privateAvailability } from '@/e2e/private-availability';

/**
 * Whether private chats are on for this account (asked once per session per server and account).
 * Unknown (offline, a server error) reads as off for now and is asked again later. `refreshKey`
 * asks again when it changes (back from pairing).
 */
export function usePrivateAvailability(refreshKey?: unknown): boolean {
  const key = `${activeServerUrl()}|${currentScope() ?? ''}`;
  const [available, setAvailable] = useState(() => privateAvailability.peek(key) === 'on');
  useEffect(() => {
    let current = true;
    const api = twringApi();
    if (api?.privateChatsStatus !== undefined)
      void privateAvailability
        .ask(key, () => api.privateChatsStatus!())
        .then((status) => {
          if (current) setAvailable(status === 'on');
        });
    return () => {
      current = false;
    };
  }, [key, refreshKey]);
  return available;
}

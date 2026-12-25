import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking, Platform } from 'react-native';

import type { MicrophonePermission } from '@/call/transport';
import { microphonePermission } from '@/platform/microphone';
import { ringPlatform } from '@/platform/ring';

import { readinessRows, type ReadinessId, type ReadinessRow } from './readiness';
import { allowNotifications } from './service';

function manufacturer(): string | undefined {
  const constants = Platform.constants as { Manufacturer?: unknown };
  return typeof constants.Manufacturer === 'string' ? constants.Manufacturer : undefined;
}

/** The last microphone answer: a screen opened later starts from it instead of a blank value. */
let lastMicrophone: MicrophonePermission | undefined;

/** Reads the microphone permission ahead of the first screen that shows it. */
export async function warmReadiness(): Promise<void> {
  lastMicrophone = await microphonePermission.status().catch(() => lastMicrophone);
}

/** The readiness rows, re-read whenever the app comes back (from system settings, usually). */
export function useReadiness(): {
  rows: ReadinessRow[];
  /** False until the first read has finished: rows before that are guesses, so show none. */
  read: boolean;
  /** Reads permissions again (a screen gaining focus). */
  refresh(): Promise<void>;
  fix(id: ReadinessId): Promise<void>;
} {
  const [ring, setRing] = useState(() => ringPlatform.permissions());
  const [microphone, setMicrophone] = useState<MicrophonePermission>(
    () => lastMicrophone ?? 'undetermined',
  );
  const [read, setRead] = useState(() => lastMicrophone !== undefined);
  const active = useRef(true);
  const refresh = useCallback(() => {
    // A failed microphone read keeps the previous microphone state; ring permissions are re-read.
    return microphonePermission
      .status()
      .then(
        (status): MicrophonePermission | undefined => status,
        () => undefined,
      )
      .then((status) => {
        if (!active.current) return;
        setRing(ringPlatform.permissions());
        if (status !== undefined) {
          lastMicrophone = status;
          setMicrophone(status);
        }
        setRead(true);
      });
  }, []);
  useEffect(() => {
    active.current = true;
    void refresh();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    return () => {
      active.current = false;
      subscription.remove();
    };
  }, [refresh]);

  const fixOne = useCallback(
    async (id: ReadinessId) => {
      switch (id) {
        case 'notifications':
          if (ring.notifications || !(await allowNotifications())) {
            ringPlatform.openNotificationSettings();
          }
          break;
        case 'microphone': {
          // iOS (prompt() exists): once iOS has recorded a denial it shows no prompt again, so a
          // blocked status means only Settings can help. Otherwise show the prompt and never open
          // Settings on that tap, even when it comes back blocked: a person who just tapped "Don't
          // Allow" is not thrown into Settings.
          // Android (no prompt()): status() cannot tell a denial from "never asked", so always try
          // the request. Open system settings only when blocked. A second tap re-prompts, and
          // Android's second decline comes back as blocked, so the button never does nothing twice.
          if (microphonePermission.prompt) {
            if ((await microphonePermission.status()) === 'blocked') {
              await Linking.openSettings();
            } else {
              await microphonePermission.prompt();
            }
            break;
          }
          const result = await microphonePermission.request();
          const stuck =
            result === 'blocked' ||
            (result === 'undetermined' && (await microphonePermission.status()) === 'blocked');
          if (stuck) await Linking.openSettings();
          break;
        }
        case 'fullScreen':
          ringPlatform.openFullScreenIntentSettings();
          break;
        case 'battery':
          ringPlatform.openAppSettings();
          break;
        case 'dnd':
          ringPlatform.openRingChannelSettings();
          break;
      }
    },
    [ring.notifications],
  );

  const fix = useCallback(
    async (id: ReadinessId) => {
      try {
        await fixOne(id);
      } catch {
        // A platform call that fails leaves the row as it was; the re-read below shows the truth.
      } finally {
        void refresh();
      }
    },
    [fixOne, refresh],
  );

  const rows = readinessRows({
    platform: Platform.OS === 'ios' ? 'ios' : 'android',
    ringSupported: ringPlatform.supported,
    ring,
    microphone,
    ...(Platform.OS === 'android' && { manufacturer: manufacturer() }),
  });
  return { rows, read, refresh, fix };
}

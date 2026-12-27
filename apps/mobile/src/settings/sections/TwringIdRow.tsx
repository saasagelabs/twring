import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo } from 'react-native';

import { SettingsRow } from '@/components/SettingsGroup';
import { playMenuFeedback } from '@/platform/haptics';

const COPIED_MS = 2_000;

/** The code a person gives Twring support, so nobody has to ask for an email. A tap copies it. */
export function TwringIdRow({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    try {
      const Clipboard = await import('expo-clipboard');
      await Clipboard.setStringAsync(id);
    } catch {
      return;
    }
    setCopied(true);
    playMenuFeedback();
    AccessibilityInfo.announceForAccessibility('Twring ID copied');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  }

  return (
    <SettingsRow
      label="Twring ID"
      value={`${id}\n${copied ? 'Copied' : 'Give us this code when you ask for help'}`}
      layout="stacked"
      action={copied ? 'check' : 'copy'}
      // Read one character at a time, as it would be said to someone.
      accessibilityLabel={`Twring ID, ${[...id.replaceAll('-', '')].join(' ')}`}
      accessibilityHint="Copies the code. Give it to us when you ask for help"
      onPress={() => void copy()}
    />
  );
}

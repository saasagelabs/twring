import type { Agent } from '@twring/contracts';
import { router } from 'expo-router';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import { twringApi } from '@/api';
import { ErrorNotice } from '@/components/ErrorNotice';
import { GhostButton } from '@/components/GhostButton';
import { SettingsGroup, SettingsRow } from '@/components/SettingsGroup';
import { Sheet } from '@/components/Sheet';
import { loadTrusted, type TrustedDevice } from '@/e2e/pairing';
import {
  confirmPrivateCopy,
  PRIVATE_ROW_LABEL,
  showPrivateRow,
  turnOnPrivate,
} from '@/e2e/private-state';
import { usePrivateAvailability } from '@/e2e/use-private-availability';
import { playCallFeedback } from '@/platform/haptics';
import { privateKeychain } from '@/threads/chats';
import { type, usePalette } from '@/theme/tokens';

/**
 * "Make chats private" on a computer agent (ADR-044). Hidden unless private chats are on for this
 * account (asked once per session per server and account); with no paired computer it pairs first, and pairing returns here with `ask` set.
 */
export function PrivateChatsRow({
  agent,
  isPrivate,
  ask,
  inGroup = false,
  lastDivider = false,
  onTurnedOn,
}: {
  agent: Pick<Agent, 'id' | 'name' | 'protocol' | 'endpoint_url'>;
  isPrivate: boolean;
  /** Back from pairing: open the confirmation at once. */
  ask: boolean;
  /** Rows only, for a group the caller already draws (the agent page's Chat group). */
  inGroup?: boolean;
  /** With `inGroup`: whether a row follows these in the group, so the last one draws a divider. */
  lastDivider?: boolean;
  onTurnedOn: () => void;
}) {
  const palette = usePalette();
  const available = usePrivateAvailability(ask);
  const [trusted, setTrusted] = useState<TrustedDevice[]>([]);
  // Back from pairing: the question opens at once.
  const [visible, setVisible] = useState(ask && !isPrivate);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    let current = true;
    void loadTrusted(privateKeychain())
      .then((found) => {
        if (current) setTrusted(found);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [ask]);

  if (!showPrivateRow({ available, agent })) return null;
  const copy = confirmPrivateCopy(agent.name);

  const confirm = async () => {
    const api = twringApi();
    if (api?.setPrivate === undefined) return;
    setBusy(true);
    setError(undefined);
    const result = await turnOnPrivate({
      agentId: agent.id,
      endpointUrl: agent.endpoint_url,
      trusted: await loadTrusted(privateKeychain()).catch(() => trusted),
      nav: router,
      api: { setPrivate: (id) => api.setPrivate!(id) },
      consent: privateKeychain(),
    });
    setBusy(false);
    if (result.status === 'failed') {
      playCallFeedback('error');
      setError(result.message);
      return;
    }
    setVisible(false);
    if (result.status === 'on') {
      playCallFeedback('connected');
      onTurnedOn();
    }
  };

  const Wrap = inGroup ? Fragment : PrivacyGroup;
  return (
    <Wrap>
      {isPrivate ? (
        <SettingsRow label="Private chats" value="On" />
      ) : (
        <SettingsRow
          label={PRIVATE_ROW_LABEL}
          accessibilityHint="Asks before making new messages private"
          onPress={() => {
            setError(undefined);
            setVisible(true);
          }}
        />
      )}
      <SettingsRow
        label="Devices"
        accessibilityHint="Shows the phones and computers that can read private chats"
        divider={inGroup && lastDivider}
        onPress={() => router.push('/private/devices')}
      />
      <Sheet
        visible={visible}
        title={copy.title}
        onClose={() => {
          if (!busy) setVisible(false);
        }}
      >
        <View style={styles.sheet}>
          {error !== undefined && <ErrorNotice error={{ message: error, retryable: true }} />}
          <Text style={[type.body, { color: palette.textSecondary }]}>{copy.body}</Text>
          <GhostButton label={copy.confirm} disabled={busy} onPress={() => void confirm()} />
          {busy && <ActivityIndicator accessibilityLabel="Turning on" />}
          <GhostButton label="Cancel" disabled={busy} onPress={() => setVisible(false)} />
        </View>
      </Sheet>
    </Wrap>
  );
}

function PrivacyGroup({ children }: { children: ReactNode }) {
  return <SettingsGroup title="Privacy">{children}</SettingsGroup>;
}

const styles = StyleSheet.create({ sheet: { gap: 14 } });

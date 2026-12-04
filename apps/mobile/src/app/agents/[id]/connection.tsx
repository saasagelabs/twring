import type { Agent } from '@twring/contracts';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import { connectionState, connectionSummary, protocolLabel } from '@/agents/labels';
import { canEditAgent } from '@/agents/shared';
import { twringApi } from '@/api';
import { ErrorNotice } from '@/components/ErrorNotice';
import { GhostButton } from '@/components/GhostButton';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Row } from '@/components/Row';
import { Screen } from '@/components/Screen';
import { useNow } from '@/hooks/useNow';
import { useResource } from '@/hooks/useResource';
import { usePhoneOnline } from '@/net/usePhoneOnline';
import { radius, space, type, usePalette, type Palette } from '@/theme/tokens';

export const COMPUTER_OFFLINE_COPY =
  "Twring can't reach your computer. Make sure it's on and Twring is running there.";
export const COMPUTER_REMOVED_COPY =
  'This computer was removed. Pair it again to keep using this agent.';
export const COMPUTER_VIEW_ONLY_COPY =
  "Twring can't reach this computer. Ask its owner to check it.";
export const WEB_ATTENTION_COPY =
  "Twring couldn't reach this agent's web address. Check it is right and online.";
export const AI_APP_COPY = 'This AI app connects to Twring from its own settings.';
export const WORKING_COPY = 'Everything is working.';
export const PHONE_OFFLINE_COPY = 'Connect your phone to the internet to check this agent.';
export const UNTESTED_COPY = 'Call it once to check it works.';

type Repair = { label: string; hint: string; open: () => void };

/** The one sentence under the summary, read from the same state as the summary line. */
export function connectionSentence(agent: Agent, phoneOnline: boolean): string {
  const state = connectionState(agent, phoneOnline);
  if (state === 'phone-offline') return PHONE_OFFLINE_COPY;
  if (agent.protocol === 'mcp-app') return AI_APP_COPY;
  const computer = agent.protocol === 'cord-connector';
  const editable = canEditAgent(agent);
  switch (state) {
    case 'removed':
      return editable ? COMPUTER_REMOVED_COPY : COMPUTER_VIEW_ONLY_COPY;
    case 'offline':
      return editable ? COMPUTER_OFFLINE_COPY : COMPUTER_VIEW_ONLY_COPY;
    case 'failing':
      if (!computer) return WEB_ATTENTION_COPY;
      return editable ? COMPUTER_OFFLINE_COPY : COMPUTER_VIEW_ONLY_COPY;
    case 'untested':
      return UNTESTED_COPY;
    case 'ready':
      return WORKING_COPY;
  }
}

/** The repair for this kind of connection; none for an agent the person cannot edit. */
export function connectionRepair(agent: Agent): Repair | undefined {
  if (!canEditAgent(agent)) return undefined;
  switch (agent.protocol) {
    case 'cord-connector':
      // Only a removed computer can be paired again into this agent: the server hands the agent
      // to the same computer once its old link is gone. A merely offline one gets no button.
      if (agent.connector_removed !== true) return undefined;
      return {
        label: 'Pair again',
        hint: 'Pairs this computer with Twring again',
        open: () => router.push({ pathname: '/connect', params: { where: 'computer' } }),
      };
    case 'mcp-app':
      return {
        label: 'Reconnect the app',
        hint: 'Opens your connected AI apps',
        open: () => router.push('/settings/connected-apps'),
      };
    case 'cord-native':
    case 'cord-rest':
    case 'openai-chat':
      return {
        label: 'Change web address or key',
        hint: 'Change the address or key, then test again',
        open: () => router.push({ pathname: '/connect', params: { agentId: agent.id } }),
      };
  }
}

/** Connection: how Twring reaches this agent, what is wrong if anything, and the one repair. */
export default function ConnectionDetailsScreen() {
  const palette = usePalette();
  const now = useNow();
  const phoneOnline = usePhoneOnline();
  const params = useLocalSearchParams<{ id: string }>();
  const id = typeof params.id === 'string' ? params.id : '';
  const load = useCallback(
    async (signal: AbortSignal): Promise<Agent> => {
      const api = twringApi();
      if (api === undefined) throw new Error('not configured');
      return api.getAgent(id, signal);
    },
    [id],
  );
  const data = useResource(load);
  const agent = data.data;

  return (
    <Screen back title="Connection">
      {data.error !== undefined && <ErrorNotice error={data.error} onRetry={() => data.reload()} />}
      {agent === undefined ? (
        data.error === undefined && (
          <ActivityIndicator accessibilityLabel="Loading" color={palette.textSecondary} />
        )
      ) : (
        <View style={styles.page}>
          <View style={styles.summary}>
            <Text
              accessibilityRole="header"
              style={[type.bodyEmphasis, { color: palette.textPrimary }]}
            >
              {connectionSummary(agent, now, phoneOnline)}
            </Text>
            <Text style={[type.body, { color: palette.textSecondary }]}>
              {connectionSentence(agent, phoneOnline)}
            </Text>
          </View>
          {repairButton(agent, phoneOnline)}
          {connectionDetails(agent, palette)}
        </View>
      )}
    </Screen>
  );
}

function repairButton(agent: Agent, phoneOnline: boolean) {
  const repair = connectionRepair(agent);
  if (repair === undefined) return null;
  // The one cyan action only when something needs repairing; a healthy connection gets a quiet one.
  const Button = connectionState(agent, phoneOnline) === 'ready' ? GhostButton : PrimaryButton;
  return <Button label={repair.label} accessibilityHint={repair.hint} onPress={repair.open} />;
}

function connectionDetails(agent: Agent, palette: Palette) {
  const editable = canEditAgent(agent);
  const showAddress =
    editable && agent.protocol !== 'mcp-app' && agent.protocol !== 'cord-connector';
  const showModel = agent.protocol === 'openai-chat' && !!agent.model;
  const showKey = editable && agent.protocol !== 'mcp-app';
  return (
    <View style={styles.details}>
      <Text accessibilityRole="header" style={[type.caption, { color: palette.textSecondary }]}>
        Details
      </Text>
      <View
        style={[styles.group, { backgroundColor: palette.surface, borderColor: palette.border }]}
      >
        <Row
          label="Connection method"
          value={protocolLabel(agent.protocol)}
          divider={showAddress || showModel || showKey}
        />
        {showAddress && (
          <Row
            label="Address"
            value={agent.endpoint_url}
            layout="stacked"
            divider={showModel || showKey}
          />
        )}
        {showModel && <Row label="Model" value={agent.model} divider={showKey} />}
        {showKey && (
          <Row
            label="Key"
            value={agent.has_credential ? 'Saved (hidden)' : 'None'}
            divider={false}
          />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { gap: space.lg },
  summary: { gap: space.xs },
  details: { gap: space.sm },
  group: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
});

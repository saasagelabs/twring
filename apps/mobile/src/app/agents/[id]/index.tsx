import type { Agent, CallHistoryItem } from '@twring/contracts';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useState } from 'react';
import * as Haptics from 'expo-haptics';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { DEFAULT_VOICE_LABEL, savedVoiceLabel } from '@/agents/voice-groups';
import { keytermSummary } from '@/agents/keyterms';
import { canEditAgent, SHARED_AGENT_NOTE } from '@/agents/shared';
import {
  aiAppReachability,
  canCall,
  isAiApp,
  removeAiAppCopy,
  showComputerCallHint,
} from '@/agents/ai-app';
import { connectionRepair } from './connection';
import { agentStatusFor, connectionSummary, historyRow } from '@/agents/labels';
import { PHONE_OFFLINE_LABEL, usePhoneOnline } from '@/net/usePhoneOnline';
import { loadNotice, useReloadWhenOnline } from '@/net/load-notices';
import { apiErrorCopy, twringApi, type ErrorCopy } from '@/api';
import { plannedLabel } from '@/call/planned-ring';
import { usePlannedRing } from '@/call/use-planned-ring';
import { callAgent } from '@/call/call-agent';
import { Avatar } from '@/components/Avatar';
import { PlannedRingSheet } from '@/components/call/PlannedRingSheet';
import { CallPill } from '@/components/CallPill';
import { ComputerCallHint } from '@/components/ComputerCallHint';
import { ConfirmSheet } from '@/components/ConfirmSheet';
import { Icon } from '@/components/Icon';
import { ErrorNotice } from '@/components/ErrorNotice';
import { OfflineHelp } from '@/components/OfflineHelp';
import { PrivateChatsRow } from '@/components/PrivateChatsRow';
import { Screen } from '@/components/Screen';
import { SettingsGroup, SettingsRow } from '@/components/SettingsGroup';
import { StatusLabel } from '@/components/StatusLabel';
import { useNow } from '@/hooks/useNow';
import { STATUS_POLL_MS, useResource } from '@/hooks/useResource';
import { space, type, usePalette } from '@/theme/tokens';
import { chatController, useChatList } from '@/threads/chats';
import { useChatExport } from '@/threads/useChatExport';

interface Detail {
  agent: Agent;
  calls: CallHistoryItem[];
  voiceLabel: string | undefined;
}

/** Agent detail (UX_UI_SPEC §8): organized around Call, details below, never a dashboard. */
export default function AgentDetailScreen() {
  const palette = usePalette();
  const now = useNow();
  const params = useLocalSearchParams<{ id: string; private?: string }>();
  const id = typeof params.id === 'string' ? params.id : '';
  const [deleteVisible, setDeleteVisible] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<ErrorCopy | undefined>(undefined);
  const chats = useChatList();
  const [clearVisible, setClearVisible] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<ErrorCopy | undefined>();
  const [newVisible, setNewVisible] = useState(false);
  const [startingNew, setStartingNew] = useState(false);
  const [newError, setNewError] = useState<ErrorCopy | undefined>();

  const load = useCallback(
    async (signal: AbortSignal): Promise<Detail> => {
      const api = twringApi();
      if (api === undefined) throw new Error('not configured');
      const [agent, calls, voices] = await Promise.all([
        api.getAgent(id, signal),
        api.callHistory(signal).catch(() => [] as CallHistoryItem[]),
        api.listVoices(signal).catch(() => undefined),
      ]);
      return {
        agent,
        calls: calls.filter((call) => call.agent_id === id),
        voiceLabel:
          voices === undefined ? undefined : savedVoiceLabel(agent.voice_id, voices.voices),
      };
    },
    [id],
  );
  // Polled while open so the computer's online status stays current.
  const detail = useResource(load, { pollMs: STATUS_POLL_MS });
  const exporter = useChatExport(detail.data?.agent);
  const phoneOnline = usePhoneOnline();
  const failedLoad = loadNotice([detail], phoneOnline);
  useReloadWhenOnline(phoneOnline, [detail]);

  const ring = usePlannedRing(id === '' ? undefined : id);
  const [ringSheet, setRingSheet] = useState(false);

  function runDelete(agent: Agent) {
    setDeleteError(undefined);
    const api = twringApi();
    if (api === undefined) {
      setDeleteError(apiErrorCopy(new Error('not configured')));
      return;
    }
    setDeleting(true);
    api
      .deleteAgent(agent.id)
      .then(
        () => {
          setDeleteVisible(false);
          void chatController()?.forgetAgent(agent.id);
          // Past the agent's chat, which is usually underneath and has nobody left to talk to.
          router.dismissTo('/');
        },
        (reason: unknown) => setDeleteError(apiErrorCopy(reason)),
      )
      .finally(() => setDeleting(false));
  }

  if (detail.data === undefined) {
    return (
      <Screen back>
        {detail.error !== undefined ? (
          <ErrorNotice error={detail.error} onRetry={() => detail.reload()} />
        ) : (
          <ActivityIndicator accessibilityLabel="Loading agent" color={palette.textSecondary} />
        )}
      </Screen>
    );
  }

  const { agent, calls, voiceLabel } = detail.data;
  const aiApp = isAiApp(agent);
  // With no network on this phone, the computer's cached Online/Offline is stale.
  const status = phoneOnline
    ? agentStatusFor(agent)
    : { label: PHONE_OFFLINE_LABEL, tone: 'warning' as const };
  const editable = canEditAgent(agent);
  const offline = agent.connector_online === false || agent.connector_removed === true;
  const callDisabled = offline || !phoneOnline;
  const canStartNew = agent.protocol === 'cord-connector' || agent.protocol === 'openai-chat';

  const identity = (
    <>
      <Avatar
        id={agent.id}
        name={agent.name}
        avatarVersion={agent.avatar_version}
        size={84}
        online={phoneOnline ? agent.connector_online : undefined}
      />
      <View style={styles.identityText}>
        <Text
          accessibilityRole="header"
          numberOfLines={2}
          style={[type.detailName, { color: palette.textPrimary }]}
        >
          {agent.name}
        </Text>
        <StatusLabel label={status.label} tone={status.tone} />
      </View>
    </>
  );

  const starredRow = chats.stars(agent.id) && (
    <SettingsRow
      label="Starred"
      accessibilityHint="Shows the messages you starred in this chat"
      onPress={() =>
        router.push({
          pathname: '/agents/[id]/starred',
          params: { id: agent.id, name: agent.name },
        })
      }
    />
  );

  return (
    <Screen back refreshing={detail.refreshing} onRefresh={() => detail.reload({ refresh: true })}>
      {failedLoad !== undefined && (
        <ErrorNotice error={failedLoad.error} onRetry={failedLoad.retry} />
      )}

      <View style={styles.identityRow}>
        {editable ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Edit ${agent.name}, ${status.label}`}
            accessibilityHint="Change the name or photo"
            onPress={() => router.push({ pathname: '/agents/[id]/edit', params: { id: agent.id } })}
            style={({ pressed }) => [
              styles.identity,
              styles.identityTap,
              { opacity: pressed ? 0.6 : 1 },
            ]}
          >
            {identity}
            <View importantForAccessibility="no" accessibilityElementsHidden>
              <Icon name="pencil" size={16} color={palette.textTertiary} />
            </View>
          </Pressable>
        ) : (
          <View style={styles.identity}>{identity}</View>
        )}
        {canCall(agent) && (
          <CallPill
            wide
            accessibilityLabel={callDisabled ? `Call ${agent.name}, offline` : `Call ${agent.name}`}
            disabled={callDisabled}
            onPress={() => callAgent(agent)}
          />
        )}
      </View>

      {agent.connector_online === false && agent.connector_removed !== true && (
        <OfflineHelp protocol={agent.protocol} color={palette.textSecondary} />
      )}

      {aiApp && (
        <View style={styles.reach}>
          <Text style={[type.body, { color: palette.textSecondary }]}>
            {aiAppReachability(agent.name, showComputerCallHint(agent))}
          </Text>
          {showComputerCallHint(agent) && <ComputerCallHint name={agent.name} />}
        </View>
      )}

      {agent.shared === true && (
        <Text style={[type.caption, styles.note, { color: palette.textSecondary }]}>
          {SHARED_AGENT_NOTE}
        </Text>
      )}

      {!aiApp && editable && (
        <SettingsGroup title="Voice and words">
          <SettingsRow
            label="Voice"
            value={voiceLabel ?? DEFAULT_VOICE_LABEL}
            accessibilityHint="Choose how this agent sounds"
            onPress={() =>
              router.push({ pathname: '/agents/[id]/voice', params: { id: agent.id } })
            }
          />
          <SettingsRow
            label="Words to recognise"
            value={keytermSummary(agent.keyterms)}
            accessibilityHint="Add or remove names and places"
            divider={false}
            onPress={() =>
              router.push({ pathname: '/agents/[id]/words', params: { id: agent.id } })
            }
          />
        </SettingsGroup>
      )}

      {!aiApp && (
        <SettingsGroup title="Calls">
          {ring.state.planned !== null && (
            <SettingsRow
              label="Planned call"
              value={plannedLabel(ring.state.planned, now)}
              // Under the label: beside it, large text would cut the time.
              layout="stacked"
              accessibilityHint="Change the time, or cancel this call"
              onPress={() => {
                ring.model?.clearError();
                setRingSheet(true);
              }}
            />
          )}
          {calls.length === 0 && (
            <View accessible style={styles.history}>
              <Text style={[type.support, { color: palette.textSecondary }]}>{'No calls yet'}</Text>
            </View>
          )}
          {calls.slice(0, 5).map((call, index, shown) => {
            const row = historyRow(call, now);
            return (
              <Pressable
                key={row.key}
                accessibilityRole="button"
                accessibilityLabel={`Call ${agent.name} again, ${row.accessibilityLabel}`}
                accessibilityHint={
                  callDisabled
                    ? phoneOnline
                      ? 'Not available while the computer is offline'
                      : 'Not available without a network connection'
                    : 'Starts a call'
                }
                accessibilityState={{ disabled: callDisabled }}
                disabled={callDisabled}
                onPress={() => callAgent(agent)}
                style={({ pressed }) => [
                  styles.history,
                  {
                    borderColor: palette.border,
                    borderBottomWidth: index < shown.length - 1 ? StyleSheet.hairlineWidth : 0,
                    opacity: callDisabled ? 0.8 : pressed ? 0.6 : 1,
                  },
                ]}
              >
                <Text style={[type.rowLabel, styles.historyText, { color: palette.textPrimary }]}>
                  {row.when}
                </Text>
                <Text
                  style={[type.support, styles.historyText, { color: palette.textSecondary }]}
                >{`${row.duration} · ${row.outcome}`}</Text>
              </Pressable>
            );
          })}
        </SettingsGroup>
      )}

      {/* An AI app's messages can be starred too; the rest of the group is not for it. */}
      {aiApp && starredRow && <SettingsGroup title="Chat">{starredRow}</SettingsGroup>}
      {!aiApp && (chats.available || canStartNew) && (
        <SettingsGroup title="Chat">
          {chats.available && (
            <SettingsRow
              label="Photos and files"
              accessibilityHint="Shows every photo and file in this chat"
              onPress={() =>
                router.push({
                  pathname: '/agents/[id]/media',
                  params: { id: agent.id, name: agent.name },
                })
              }
            />
          )}
          {starredRow}
          {chats.available &&
            (exporter.progress === undefined ? (
              <SettingsRow
                label="Export chat"
                accessibilityHint="Shares the whole chat as a text file"
                onPress={exporter.start}
              />
            ) : (
              <SettingsRow
                label={`Preparing ${exporter.progress.toLocaleString('en-US')} messages`}
                value="Cancel"
                accessibilityHint="Stops the export"
                onPress={exporter.cancel}
              />
            ))}
          {chats.available && exporter.error !== undefined && (
            <ErrorNotice error={exporter.error} onRetry={exporter.start} />
          )}
          {chats.available && exporter.note !== undefined && (
            <Text style={[type.caption, styles.note, { color: palette.textSecondary }]}>
              {exporter.note}
            </Text>
          )}
          {canStartNew && (
            <SettingsRow
              label="Start new conversation"
              accessibilityHint="Asks before starting fresh"
              divider={chats.available || (editable && agent.protocol === 'cord-connector')}
              onPress={() => {
                setNewError(undefined);
                setNewVisible(true);
              }}
            />
          )}
          {editable && (
            <PrivateChatsRow
              inGroup
              lastDivider={chats.available}
              agent={agent}
              isPrivate={chats.threads.some((t) => t.agent_id === agent.id && t.private === true)}
              ask={params.private === 'ask'}
              onTurnedOn={() => chats.refresh()}
            />
          )}
          {chats.available && (
            <SettingsRow
              label="Clear chat"
              danger
              accessibilityHint="Asks before deleting your messages"
              divider={false}
              onPress={() => {
                setClearError(undefined);
                setClearVisible(true);
              }}
            />
          )}
        </SettingsGroup>
      )}

      <SettingsGroup title="Connection">
        <SettingsRow
          label="Connection"
          value={connectionSummary(agent, now, phoneOnline)}
          accessibilityLabel={`Connection, ${connectionSummary(agent, now, phoneOnline).replace(' · ', ', ')}`}
          accessibilityHint={
            connectionRepair(agent) !== undefined
              ? 'Opens the fix for this agent'
              : 'Shows how Twring reaches this agent'
          }
          layout="stacked"
          divider={editable}
          onPress={() =>
            router.push({ pathname: '/agents/[id]/connection', params: { id: agent.id } })
          }
        />
        {editable && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={aiApp ? `Remove ${agent.name}` : 'Delete agent'}
            accessibilityHint="Asks before removing this agent from Twring"
            accessibilityState={{ disabled: deleting }}
            disabled={deleting}
            onPress={() => {
              setDeleteError(undefined);
              setDeleteVisible(true);
            }}
            style={({ pressed }) => [
              styles.dangerRow,
              { opacity: deleting ? 0.5 : pressed ? 0.6 : 1 },
            ]}
          >
            <Text style={[type.rowLabel, { color: palette.danger }]}>
              {aiApp ? `Remove ${agent.name}` : 'Delete agent'}
            </Text>
          </Pressable>
        )}
      </SettingsGroup>

      {ring.model !== undefined && (
        <PlannedRingSheet
          visible={ringSheet}
          ring={{ state: ring.state, model: ring.model }}
          name={agent.name}
          canCancel
          onClose={() => setRingSheet(false)}
        />
      )}
      <ConfirmSheet
        visible={clearVisible}
        title={`Clear chat with ${agent.name}?`}
        message={`This deletes your messages with ${agent.name} from Twring. ${agent.name} keeps its own memory.`}
        confirmLabel="Clear chat"
        busy={clearing}
        error={clearError}
        onCancel={() => setClearVisible(false)}
        onConfirm={() => {
          setClearError(undefined);
          const api = twringApi();
          if (api === undefined) {
            setClearError(apiErrorCopy(new Error('not configured')));
            return;
          }
          setClearing(true);
          void api
            .clearChat(agent.id)
            .then(
              () => {
                setClearVisible(false);
                chatController()?.forgetChat(agent.id);
                chats.refresh();
              },
              (error: unknown) => setClearError(apiErrorCopy(error)),
            )
            .finally(() => setClearing(false));
        }}
      />
      <ConfirmSheet
        visible={deleteVisible}
        title={aiApp ? `Remove ${agent.name}?` : `Delete ${agent.name}?`}
        message={
          aiApp
            ? removeAiAppCopy(agent.name)
            : 'Twring removes its connection settings and saved key. Your agent itself is not changed.'
        }
        confirmLabel={aiApp ? 'Remove' : 'Delete'}
        busy={deleting}
        error={deleteError}
        onCancel={() => setDeleteVisible(false)}
        onConfirm={() => runDelete(agent)}
      />
      <ConfirmSheet
        visible={newVisible}
        title={`Start a new conversation with ${agent.name}?`}
        message={`${agent.name} starts fresh in Twring: it won't carry over what you said in earlier calls and chats here. Your messages stay. Use this if ${agent.name} seems stuck, or after you change its model or settings.`}
        confirmLabel="Start new conversation"
        tone="accent"
        busy={startingNew}
        error={newError}
        onCancel={() => setNewVisible(false)}
        onConfirm={() => {
          setStartingNew(true);
          setNewError(undefined);
          const api = twringApi();
          if (api === undefined) {
            setNewError(apiErrorCopy(new Error('not configured')));
            setStartingNew(false);
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(
              () => undefined,
            );
            return;
          }
          void api
            .newConversation(agent.id)
            .then(
              () => setNewVisible(false),
              (error: unknown) => {
                setNewError(apiErrorCopy(error));
                void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(
                  () => undefined,
                );
              },
            )
            .finally(() => setStartingNew(false));
        }}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  // Look v2: the photo and name on one line, the full-width Call button under them.
  identityRow: { gap: space.xl, paddingTop: space.lg },
  identity: { flexDirection: 'row', alignItems: 'center', gap: space.xl },
  identityTap: { minHeight: 84 },
  identityText: { flex: 1, gap: space.xs },
  reach: { gap: space.sm },
  note: { paddingHorizontal: space.lg, paddingVertical: space.sm },
  historyText: { flexShrink: 1 },
  history: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: space.sm,
    justifyContent: 'space-between',
    alignItems: 'center',
    minHeight: 56,
    marginHorizontal: space.lg,
    paddingVertical: space.md,
  },
  dangerRow: {
    minHeight: 56,
    paddingHorizontal: space.lg,
    paddingVertical: 14,
    justifyContent: 'center',
  },
});

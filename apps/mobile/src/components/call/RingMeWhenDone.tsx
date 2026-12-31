import type { Agent, CallState } from '@twring/contracts';
import { router } from 'expo-router';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Animated, { FadeIn, useReducedMotion } from 'react-native-reanimated';

import { apiErrorCopy } from '@/api/errors';
import { askToRing, canAskToRing, ringRequestState, type RingRequestState } from '@/call/ring-me';
import { ErrorNotice } from '@/components/ErrorNotice';
import { GhostButton } from '@/components/GhostButton';
import { TextButton } from '@/components/TextButton';
import { playCallFeedback } from '@/platform/haptics';
import { chatController } from '@/threads/chats';
import { callPalette as palette, space, type } from '@/theme/tokens';

const noopSubscribe = () => () => undefined;
const zero = () => 0;

type RingingAgent = Pick<Agent, 'id' | 'name' | 'protocol' | 'connector_removed'>;

export interface RingWhenDone {
  agent: RingingAgent;
  request: RingRequestState;
  ask: () => void;
  retry: () => void;
}

/** The request to ring when the task is done; undefined when this call cannot offer it. */
export function useRingWhenDone({
  call,
  connectedAt,
  agent,
}: {
  call: CallState;
  connectedAt: number | undefined;
  agent: RingingAgent | undefined;
}): RingWhenDone | undefined {
  // Reads a mutable controller after subscribing: the React Compiler must not cache those reads.
  'use no memo';
  const chats = chatController();
  const [clientId, setClientId] = useState<string | undefined>(undefined);
  const sentRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    void chats?.refreshList();
  }, [chats]);
  useSyncExternalStore(chats?.subscribe ?? noopSubscribe, chats?.getRevision ?? zero);

  const visible = canAskToRing({
    call,
    connectedAt,
    agent,
    chatsAvailable: chats?.getAvailability() === true,
  });
  if (!visible && clientId === undefined) return undefined;
  if (agent === undefined || chats === undefined) return undefined;

  return {
    agent,
    request: ringRequestState(clientId, chats.getPending(agent.id)),
    ask: () => {
      const before = sentRef.current;
      const sent = askToRing(sentRef, (text) => chats.send(agent.id, text));
      if (sent !== before) {
        setClientId(sent);
        playCallFeedback('connected');
      }
    },
    retry: () => {
      if (clientId !== undefined) chats.retry(clientId);
    },
  };
}

/** The request is on its way: says so, and opens the chat it went to. */
export function AskedToRing({ agent }: { agent: Pick<Agent, 'id' | 'name'> }) {
  return (
    <>
      <Text style={[type.body, styles.askedText]}>
        {`Asked ${agent.name} to ring you when it's done.`}
      </Text>
      <TextButton
        label="Open chat"
        accessibilityHint={`Opens your chat with ${agent.name}`}
        onPress={() => router.push({ pathname: '/chats/[agentId]', params: { agentId: agent.id } })}
      />
    </>
  );
}

/** After a call, one tap asks the agent (in its chat) to ring this phone when its task is done. */
export function RingMeWhenDone(props: {
  call: CallState;
  connectedAt: number | undefined;
  agent: RingingAgent | undefined;
}) {
  const reducedMotion = useReducedMotion();
  const whenDone = useRingWhenDone(props);
  if (whenDone === undefined) return null;
  const { agent, request, ask, retry } = whenDone;

  switch (request.kind) {
    case 'idle':
      return (
        <View style={styles.box}>
          <GhostButton
            label="Ring me when it's done"
            accessibilityHint={`Sends ${agent.name} a message asking it to ring you when it finishes`}
            onPress={ask}
          />
        </View>
      );
    case 'failed':
      return (
        <View style={styles.box}>
          <ErrorNotice error={apiErrorCopy(request.error)} onRetry={retry} />
        </View>
      );
    case 'asked':
      return (
        <Animated.View
          entering={reducedMotion ? undefined : FadeIn.duration(200)}
          accessibilityLiveRegion="polite"
          style={[styles.box, styles.asked]}
        >
          <AskedToRing agent={agent} />
        </Animated.View>
      );
  }
}

const styles = StyleSheet.create({
  box: { marginTop: space.lg },
  asked: { alignItems: 'center', gap: space.xs },
  askedText: { color: palette.textSecondary, textAlign: 'center' },
});

import type { Agent } from '@twring/contracts';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect } from 'react';

import { agentCache } from '@/agents/agent-cache';
import { twringApi } from '@/api';
import { startCall } from '@/call/start';
import { Screen } from '@/components/Screen';
import { shortcutAction } from '@/shortcuts/recent-targets';

const savedAgents = agentCache();

/** A long-press shortcut: decides once, then replaces itself with the call, the chat or Agents. */
export default function ShortcutScreen() {
  const params = useLocalSearchParams<{ agentId?: string }>();
  const agentId = typeof params.agentId === 'string' ? params.agentId : undefined;
  useEffect(() => {
    const controller = new AbortController();
    const decide = (agents: Agent[] | undefined) => {
      if (controller.signal.aborted) return;
      const action = shortcutAction(agentId, agents);
      router.replace('/');
      if (action.kind === 'call') startCall({ agentId: action.agentId, name: action.name });
      else if (action.kind === 'chat')
        router.push({ pathname: '/chats/[agentId]', params: { agentId: action.agentId } });
    };
    const fromSaved = () => savedAgents.load().then(decide, () => decide(undefined));
    const api = twringApi();
    if (api === undefined) void fromSaved();
    else void api.listAgents(controller.signal).then(decide, () => void fromSaved());
    return () => controller.abort();
  }, [agentId]);
  return <Screen title="Twring">{null}</Screen>;
}

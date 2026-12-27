import { useAuth } from '@/auth';
import { Screen } from '@/components/Screen';
import { demoExhausted, demoOff, useDemoLine } from '@/demo/demo-line';
import { usePrivateAvailability } from '@/e2e/use-private-availability';
import { accountToDeleteLabel } from '@/privacy/account-deletion';
import { useActiveServer } from '@/servers/active';
import { YourServer } from '@/servers/your-server';
import { settingsGroups, type SettingsState } from '@/settings/groups';
import {
  AboutSection,
  AdvancedSection,
  AiAppsSection,
  CallsSection,
  DeveloperSection,
  HelpSection,
  LanguageSection,
  PrivacyDataSection,
  YouSection,
} from '@/settings/sections';
import { useSettingsData } from '@/settings/use-settings-data';
import { useChatList } from '@/threads/chats';

/** Settings and privacy (UX spec 5.13): the groups come from `settingsGroups`, in order. */
export default function SettingsScreen() {
  const auth = useAuth();
  const server = useActiveServer();
  const demo = useDemoLine();
  const chatsAvailable = useChatList().available;
  const privateChats = usePrivateAvailability();
  const {
    usage,
    voiceAccounts,
    voiceAccountsUnavailable,
    hasAgents,
    identity,
    retryUsage,
    retryVoiceAccounts,
  } = useSettingsData();
  const selfhosted = server.kind === 'selfhost';
  const signedIn = auth.status === 'signed_in';
  const devBuild = __DEV__;
  const plan =
    !selfhosted && usage.state === 'loaded' && usage.usage.plan?.billing === 'on'
      ? usage.usage.plan
      : undefined;

  const state: SettingsState = {
    signedIn,
    selfhosted,
    demo: demoOff(demo) ? 'off' : demoExhausted(demo) ? 'exhausted' : 'on',
    voiceAccounts,
    hasAgents,
    privateChats,
    devBuild,
    billingOn: plan !== undefined,
    identity: identity !== undefined,
  };

  return (
    <Screen brand title="Settings">
      {settingsGroups(state).map((group) => {
        switch (group.id) {
          case 'your-server':
            // Self-hosted keeps the card where it always was, at the top (ruling R3).
            return server.kind === 'selfhost' ? (
              <YourServer key={group.id} profile={server} />
            ) : null;
          case 'you':
            return (
              <YouSection
                key={group.id}
                group={group}
                plan={plan}
                identity={identity}
                account={
                  auth.status === 'signed_in' ? (auth.email ?? accountToDeleteLabel(auth)) : ''
                }
              />
            );
          case 'calls':
            return (
              <CallsSection
                key={group.id}
                title={group.title}
                signedIn={signedIn}
                selfhosted={selfhosted}
                usage={usage}
                chatsAvailable={chatsAvailable}
                onRetryUsage={retryUsage}
              />
            );
          case 'language':
            return <LanguageSection key={group.id} group={group} />;
          case 'ai-apps':
            return <AiAppsSection key={group.id} group={group} />;
          case 'help':
            return (
              <HelpSection
                key={group.id}
                group={group}
                demoExhausted={state.demo === 'exhausted'}
              />
            );
          case 'privacy-data':
            return <PrivacyDataSection key={group.id} group={group} selfhosted={selfhosted} />;
          case 'advanced':
            return (
              <AdvancedSection
                key={group.id}
                group={group}
                voiceServiceUnavailable={voiceAccountsUnavailable}
                onRetryVoiceService={retryVoiceAccounts}
              />
            );
          case 'about':
            return <AboutSection key={group.id} group={group} />;
          case 'developer':
            return <DeveloperSection key={group.id} group={group} />;
        }
      })}
    </Screen>
  );
}

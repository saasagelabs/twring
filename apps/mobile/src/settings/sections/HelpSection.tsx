import { router } from 'expo-router';

import { startCall } from '@/call/start';
import { SettingsGroup, SettingsRow } from '@/components/SettingsGroup';
import { useDemoLine } from '@/demo/demo-line';
import { DEMO_TARGET } from '@/onboarding/first-run';
import { demoBackPhrase } from '@/usage/copy';

import { rowDivider, type SettingsGroupSpec } from '../groups';

/** The guide row: calls the Twring guide, or when today's calls are used up says when it is back. */
function DemoRow({ divider, exhausted }: { divider: boolean; exhausted: boolean }) {
  const demo = useDemoLine();
  const resetsAt = typeof demo === 'string' ? undefined : demo.resetsAt;
  if (exhausted)
    return (
      <SettingsRow
        label="Call the Twring guide"
        value={`Back ${demoBackPhrase(resetsAt, new Date())}`}
        layout="stacked"
        accessibilityHint="Opens Connect, so you can use your own agent"
        onPress={() => router.push('/connect')}
        divider={divider}
      />
    );
  return (
    <SettingsRow
      label="Call the Twring guide"
      value="Ask how Twring works, or get help connecting your agent."
      layout="stacked"
      onPress={() => startCall(DEMO_TARGET)}
      divider={divider}
    />
  );
}

/** Call the Twring guide, Send feedback and the privacy page. */
export function HelpSection({
  group,
  demoExhausted,
}: {
  group: SettingsGroupSpec;
  demoExhausted: boolean;
}) {
  const has = (id: (typeof group.rows)[number]) => group.rows.includes(id);
  return (
    <SettingsGroup title={group.title}>
      {has('demo-call') && (
        <DemoRow divider={rowDivider(group.rows, 'demo-call')} exhausted={demoExhausted} />
      )}
      {has('feedback') && (
        <SettingsRow
          label="Send feedback"
          value="Tell us what works and what doesn't"
          layout="stacked"
          onPress={() => router.push('/settings/feedback')}
          divider={rowDivider(group.rows, 'feedback')}
        />
      )}
      {has('privacy') && (
        <SettingsRow
          label="Privacy"
          value="What Twring keeps, who processes it, and for how long"
          layout="stacked"
          icon="globe"
          onPress={() => router.push('/privacy')}
          divider={rowDivider(group.rows, 'privacy')}
        />
      )}
    </SettingsGroup>
  );
}

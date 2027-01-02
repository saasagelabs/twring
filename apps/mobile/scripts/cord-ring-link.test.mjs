import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

// There is no Kotlin unit harness, so this checks that the names Ring.kt puts in the ring's link are
// the ones the incoming-call screen reads: with a typo the screen opens as "Your agent" again.
const here = dirname(fileURLToPath(import.meta.url));
const read = (path) => readFileSync(join(here, '..', path), 'utf8');

it('the Android ring link carries every detail the incoming-call screen reads', () => {
  const screen = read('src/app/incoming/[inviteId].tsx');
  const params = screen.slice(
    screen.indexOf('type Params = {'),
    screen.indexOf('function close()'),
  );
  const names = [...params.matchAll(/^ {2}(\w+)\??: string;/gm)].map((match) => match[1]);
  expect(names).toContain('agentName');

  const ring = read(
    'modules/cord-call-service/android/src/main/java/expo/modules/cordcallservice/Ring.kt',
  );
  const details = ring.slice(ring.indexOf('val details = mapOf('), ring.indexOf('val open ='));
  const sent = [...details.matchAll(/"(\w+)" to /g)].map((match) => match[1]);
  expect(sent.sort()).toEqual(names.filter((n) => n !== 'inviteId' && n !== 'answer').sort());
});

it('a ring for an app Android closed but kept in Recents shows over the lock screen', () => {
  // The activity comes back with its old intent and the ring arrives before JS runs (Moto, build 89).
  const listener = read(
    'modules/cord-call-service/android/src/main/java/expo/modules/cordcallservice/CordCallServicePackage.kt',
  );
  const onNewIntent = listener.slice(
    listener.indexOf('override fun onNewIntent'),
    listener.indexOf('override fun onResume'),
  );
  expect(onNewIntent).toContain('activity.intent = intent');
  // Both ways: a chat opened after an old ring must not stay visible over the lock screen.
  expect(onNewIntent).toContain('Ring.showWhenLocked(activity, Ring.isRingIntent(intent))');
});

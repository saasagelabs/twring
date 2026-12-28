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

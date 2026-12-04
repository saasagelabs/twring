import { expect, it } from 'vitest';

import { readinessRows, readyToRingValue, thingsToFix } from './readiness';

const allOn = {
  notifications: true,
  fullScreen: true,
  channel: true,
  battery: true,
  dndBypass: true,
};

it('lists the five Android rows in order, DND optional', () => {
  const rows = readinessRows({
    platform: 'android',
    ringSupported: true,
    ring: allOn,
    microphone: 'granted',
  });
  expect(rows.map((r) => r.id)).toEqual([
    'notifications',
    'microphone',
    'fullScreen',
    'battery',
    'dnd',
  ]);
  expect(rows.find((r) => r.id === 'dnd')!.optional).toBe(true);
  expect(rows.every((r) => r.done)).toBe(true);
  expect(thingsToFix(rows)).toBe(0);
});

it('lists Notifications and Microphone on iPhone', () => {
  const rows = readinessRows({
    platform: 'ios',
    ringSupported: true,
    ring: allOn,
    microphone: 'undetermined',
  });
  expect(rows.map((r) => r.id)).toEqual(['notifications', 'microphone']);
  expect(thingsToFix(rows)).toBe(1);
});

it('counts a muted ring channel as notifications not done', () => {
  const rows = readinessRows({
    platform: 'android',
    ringSupported: true,
    ring: { ...allOn, channel: false },
    microphone: 'granted',
  });
  expect(rows.find((r) => r.id === 'notifications')!.done).toBe(false);
});

it('never counts the optional DND row as a thing to fix', () => {
  const rows = readinessRows({
    platform: 'android',
    ringSupported: true,
    ring: { ...allOn, dndBypass: false },
    microphone: 'granted',
  });
  expect(thingsToFix(rows)).toBe(0);
});

it('shows only microphone when rings are not supported', () => {
  const rows = readinessRows({
    platform: 'android',
    ringSupported: false,
    ring: allOn,
    microphone: 'denied',
  });
  expect(rows.map((r) => r.id)).toEqual(['microphone']);
});

it('treats missing native keys as not done', () => {
  const rows = readinessRows({
    platform: 'android',
    ringSupported: true,
    ring: {
      notifications: true,
      fullScreen: true,
      channel: true,
      battery: false,
      dndBypass: false,
    },
    microphone: 'granted',
  });
  expect(rows.find((r) => r.id === 'battery')!.done).toBe(false);
});

it('adds the brand line on phones with aggressive battery savers', () => {
  const rows = readinessRows({
    platform: 'android',
    ringSupported: true,
    ring: allOn,
    microphone: 'granted',
    manufacturer: 'Xiaomi',
  });
  expect(rows.find((r) => r.id === 'battery')!.hint).toContain('On Xiaomi phones');
  const moto = readinessRows({
    platform: 'android',
    ringSupported: true,
    ring: allOn,
    microphone: 'granted',
    manufacturer: 'motorola',
  });
  expect(moto.find((r) => r.id === 'battery')!.hint).not.toContain('phones, also');
});

it('has plain copy: no jargon, no em dash', () => {
  const rows = readinessRows({
    platform: 'android',
    ringSupported: true,
    ring: allOn,
    microphone: 'granted',
    manufacturer: 'Samsung',
  });
  const text = rows.map((r) => `${r.title} ${r.reason} ${r.hint ?? ''}`).join(' ');
  expect(text).not.toMatch(/\u2014|intent|MCP|connector|API/);
});

it('says All set, 1 thing to fix, or N things to fix (DND never counts)', () => {
  const input = { ringSupported: true, microphone: 'granted' as const };
  const android = (ring: typeof allOn) => readinessRows({ ...input, platform: 'android', ring });
  expect(readyToRingValue(android({ ...allOn, dndBypass: false }))).toBe('All set');
  expect(readyToRingValue(android({ ...allOn, battery: false }))).toBe('1 thing to fix');
  expect(readyToRingValue(android({ ...allOn, battery: false, fullScreen: false }))).toBe(
    '2 things to fix',
  );
  // iOS has two rows, so at most two things to fix.
  const ios = readinessRows({
    ...input,
    platform: 'ios',
    ring: { ...allOn, notifications: false },
    microphone: 'denied',
  });
  expect(ios).toHaveLength(2);
  expect(readyToRingValue(ios)).toBe('2 things to fix');
});

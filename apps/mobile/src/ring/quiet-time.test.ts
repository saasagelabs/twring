import { expect, it } from 'vitest';

import { formFromSettings, withQuietTime } from './settings';

const form = formFromSettings({
  dnd: false,
  quiet_hours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' },
});

it('accepts a new start or end, overnight included', () => {
  expect(withQuietTime(form, 'start', '23:30')).toEqual({
    ok: true,
    form: { ...form, start: '23:30' },
  });
  expect(withQuietTime(form, 'end', '06:00')).toMatchObject({ ok: true });
});

it('refuses a range of no time at all, so it never saves', () => {
  expect(withQuietTime(form, 'end', '22:00')).toEqual({ ok: false, field: 'end' });
  expect(withQuietTime(form, 'start', '07:00')).toEqual({ ok: false, field: 'start' });
});

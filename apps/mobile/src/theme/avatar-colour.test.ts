import { expect, it } from 'vitest';

import { AVATAR_COLOURS, avatarColours } from './avatar-colour';

it('gives an agent the same colours every time', () => {
  expect(avatarColours('agent_1')).toBe(avatarColours('agent_1'));
  expect(AVATAR_COLOURS).toContain(avatarColours(''));
});

it('spreads agents over the colours', () => {
  const used = new Set(Array.from({ length: 60 }, (_, index) => avatarColours(`agent_${index}`)));
  expect(used.size).toBe(AVATAR_COLOURS.length);
});

import { describe, expect, it } from 'vitest';
import { canSend, composerAction, composerHeight, composerShownHeight } from './composer-state';

describe('composer action', () => {
  it('sends text, files, or both, and only shows mic when empty', () => {
    expect(canSend('   ', 0)).toBe(false);
    expect(canSend('   ', 1)).toBe(true);
    expect(composerAction('', false, 0)).toBe('mic');
    expect(composerAction('', false, 1)).toBe('send');
    expect(composerAction('hello', false, 1)).toBe('send');
    expect(composerAction('hello', true, 1)).toBe('none');
  });
});

describe('the message box height', () => {
  it('follows the text between one line and the most it may take', () => {
    expect([10, 60, 300].map(composerHeight)).toEqual([24, 60, 144]);
  });
  it('holds an empty box on Android under two lines at every text size', () => {
    for (const fontScale of [0.85, 1, 1.15, 1.3, 1.5, 2]) {
      const shown = composerShownHeight(144, { empty: true, fontScale, android: true });
      expect(shown).toBeGreaterThan(22 * fontScale);
      expect(shown).toBeLessThan(44 * fontScale);
    }
    // The real one-line height passes through.
    expect(composerShownHeight(24, { empty: true, fontScale: 1, android: true })).toBe(24);
  });
  it('leaves a box with text, and the iPhone, as reported', () => {
    expect(composerShownHeight(144, { empty: false, fontScale: 1, android: true })).toBe(144);
    expect(composerShownHeight(144, { empty: true, fontScale: 1, android: false })).toBe(144);
  });
});

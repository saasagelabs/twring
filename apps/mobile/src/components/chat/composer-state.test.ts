import { describe, expect, it } from 'vitest';
import { canSend, composerAction, composerBox, composerHeight } from './composer-state';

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
      const box = composerBox(144, { empty: true, fontScale, android: true }) as { height: number };
      expect(box.height).toBeGreaterThan(22 * fontScale);
      expect(box.height).toBeLessThan(44 * fontScale);
    }
    // The real one-line height passes through.
    expect(composerBox(24, { empty: true, fontScale: 1, android: true })).toEqual({ height: 24 });
  });
  it('gives a box with text the reported height on Android', () => {
    expect(composerBox(144, { empty: false, fontScale: 1, android: true })).toEqual({
      height: 144,
    });
  });
  it('changes its style on iPhone, and only there, when code changed the text', () => {
    const at = (remeasure: number, android: boolean) =>
      composerBox(24, { empty: true, fontScale: 1, android, remeasure });
    expect(at(1, false)).not.toEqual(at(0, false));
    expect(at(2, false)).not.toEqual(at(1, false));
    expect(at(1, true)).toEqual(at(0, true));
  });
  it('sets no height on iPhone, only the limits', () => {
    for (const empty of [true, false])
      expect(composerBox(144, { empty, fontScale: 1, android: false })).toEqual({
        minHeight: 24,
        maxHeight: 144,
        minWidth: 0,
      });
  });
});

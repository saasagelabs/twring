import { describe, expect, it, vi } from 'vitest';

import { callPalette as palette } from '../../theme/tokens';
import { bubbleTone } from './bubble-tone';

vi.mock('react-native', () => ({ Platform: { OS: 'android', select: () => undefined } }));
vi.mock('../../theme/fonts', () => ({ font: {} }));

type Rgba = [number, number, number, number];
function parse(colour: string): Rgba {
  if (colour.startsWith('#'))
    return [
      parseInt(colour.slice(1, 3), 16),
      parseInt(colour.slice(3, 5), 16),
      parseInt(colour.slice(5, 7), 16),
      1,
    ];
  const [r, g, b, a] = colour
    .replace(/rgba?\(|\)/g, '')
    .split(',')
    .map(Number);
  return [r, g, b, a ?? 1];
}
function over(top: string, under: string): string {
  const [r, g, b, a] = parse(top);
  const [ur, ug, ub] = parse(under);
  const mix = (x: number, y: number) =>
    Math.round(x * a + y * (1 - a))
      .toString(16)
      .padStart(2, '0');
  return `#${mix(r, ur)}${mix(g, ug)}${mix(b, ub)}`;
}
function luminance(colour: string): number {
  const [r, g, b] = parse(colour).map((value) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('bubbleTone', () => {
  it("draws the caller's own bubble in Twring's exact colour with no edge", () => {
    const tone = bubbleTone(palette, true);
    expect(tone.background).toBe('#19D6F2');
    expect(tone.border).toBe('transparent');
  });

  it('keeps everything inside the own cyan bubble at 4.5:1 or better', () => {
    const tone = bubbleTone(palette, true);
    const inset = over(tone.inset, tone.background);
    for (const ink of [
      tone.text,
      tone.secondary,
      tone.link,
      tone.action,
      tone.note,
      tone.quoteEdge,
    ])
      expect(contrast(ink, tone.background)).toBeGreaterThanOrEqual(4.5);
    // Code blocks and their Copy button sit on the inset.
    expect(contrast(tone.text, inset)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tone.action, inset)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the agent bubble on surface with light words and cyan links', () => {
    const tone = bubbleTone(palette, false);
    expect(tone.background).toBe(palette.surface);
    expect(tone.link).toBe(palette.accent);
    for (const ink of [tone.text, tone.secondary, tone.link, tone.note])
      expect(contrast(ink, tone.background)).toBeGreaterThanOrEqual(4.5);
  });

  it('draws a search hit on the dark tint with a cyan edge, own or not', () => {
    for (const own of [true, false]) {
      const tone = bubbleTone(palette, own, true);
      expect(tone.background).toBe(palette.accentTint);
      expect(tone.border).toBe(palette.accent);
      expect(contrast(tone.text, tone.background)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tone.link, tone.background)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

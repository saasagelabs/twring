import { Platform } from 'react-native';

/**
 * The space to keep free at the bottom of a screen. An iPhone reports 34 points for its home bar,
 * but the bar itself only takes the lowest 13: keeping all 34 leaves an empty black band.
 */
export function bottomEdge(inset: number, os: string = Platform.OS): number {
  return os === 'ios' ? Math.max(inset - 14, 8) : Math.max(inset, 8);
}

/** A flat deep fill and its bright letter, for an agent without a photo. No shine, no gradient. */
export const AVATAR_COLOURS = [
  { fill: '#1D4290', letter: '#C4DBFF' },
  { fill: '#4C3396', letter: '#DDD0FF' },
  { fill: '#12634A', letter: '#A9F5D3' },
  { fill: '#7C4517', letter: '#FFDDAE' },
  { fill: '#852648', letter: '#FFCBDA' },
  { fill: '#345068', letter: '#D3E6F7' },
] as const;

/** The same agent always gets the same colours, on every phone. */
export function avatarColours(id: string): (typeof AVATAR_COLOURS)[number] {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1)
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  return AVATAR_COLOURS[hash % AVATAR_COLOURS.length] ?? AVATAR_COLOURS[0];
}

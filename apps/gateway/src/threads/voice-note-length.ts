/** The longest voice note, in seconds (the phone stops recording here). */
const NOTE_CAP_S = 120;
/**
 * The bitrate the size estimate assumes: half the app's 32 kbps AAC, so the estimate is an upper
 * bound on the length for anything the app records.
 */
const ESTIMATE_BITS_PER_S = 16_000;
/**
 * The header is written by the phone, so it is believed only when the bytes could hold it: a note
 * needing more than four times the app's 32 kbps (beyond a little container overhead) for its
 * stated length is a forged or broken header, and the size estimate applies instead.
 */
const MAX_PLAUSIBLE_BITS_PER_S = 128_000;
const CONTAINER_OVERHEAD_BYTES = 16_000;

/**
 * The note's length from its MP4 movie header (`moov`/`mvhd`), in seconds; undefined when the bytes
 * are not a whole MP4 or the header is missing or empty. The boxes may come in any order.
 */
export function mp4DurationS(audio: Buffer): number | undefined {
  const moov = findBox(audio, 0, audio.length, 'moov');
  if (moov === undefined) return undefined;
  const mvhd = findBox(audio, moov.start, moov.end, 'mvhd');
  if (mvhd === undefined) return undefined;
  const { start, end } = mvhd;
  if (end - start < 4) return undefined;
  const version = audio.readUInt8(start);
  let timescale: number;
  let duration: number;
  if (version === 0) {
    if (end - start < 20) return undefined;
    timescale = audio.readUInt32BE(start + 12);
    duration = audio.readUInt32BE(start + 16);
  } else if (version === 1) {
    if (end - start < 32) return undefined;
    timescale = audio.readUInt32BE(start + 20);
    duration = Number(audio.readBigUInt64BE(start + 24));
  } else {
    return undefined;
  }
  if (timescale === 0 || duration === 0 || !Number.isFinite(duration)) return undefined;
  return duration / timescale;
}

/** The content range of the first `type` box between `from` and `to`. */
function findBox(
  audio: Buffer,
  from: number,
  to: number,
  type: string,
): { start: number; end: number } | undefined {
  let at = from;
  while (at + 8 <= to) {
    let size = audio.readUInt32BE(at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > to) return undefined;
      size = Number(audio.readBigUInt64BE(at + 8));
      header = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < header || at + size > to) return undefined;
    if (audio.toString('latin1', at + 4, at + 8) === type) {
      return { start: at + header, end: at + size };
    }
    at += size;
  }
  return undefined;
}

/**
 * The whole seconds a voice note costs (ADR-057): the length its MP4 header gives, measured on the
 * server. When that cannot be read, or is shorter than the bytes allow, the larger of the phone's
 * figure and a size-based upper estimate (stopping at the note cap), so such a note is never
 * charged less than the phone declared.
 */
export function voiceNoteBilledSeconds(audio: Buffer, clientMs: number): number {
  const measured = mp4DurationS(audio);
  const shortestS =
    (Math.max(0, audio.length - CONTAINER_OVERHEAD_BYTES) * 8) / MAX_PLAUSIBLE_BITS_PER_S;
  if (measured !== undefined && measured >= shortestS) return Math.ceil(measured);
  const estimateS = Math.min(NOTE_CAP_S, (audio.length * 8) / ESTIMATE_BITS_PER_S);
  return Math.ceil(Math.max(clientMs / 1_000, estimateS));
}

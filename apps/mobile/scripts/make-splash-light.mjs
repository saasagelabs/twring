// Writes assets/images/splash-icon.png: the native splash's first point of light (look v2, spec 9).
// It is the launch animation's first frame (src/components/LaunchCover.tsx at 0 ms), transparent
// everywhere else, so the handoff into the animation has no jump. The image stands for a square of
// SPLASH_IMAGE_WIDTH points centred on the screen, with the mark's crossing point at its centre.
// Run: node scripts/make-splash-light.mjs
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

// Keep in step with src/startup/launch.ts and src/startup/splash.ts.
const SPLASH_IMAGE_WIDTH = 76;
const MARK_WIDTH = 137;
const VIEWBOX_WIDTH = 72;
const STROKE = 4.6;
const FIRST_LIGHT = 2;
const GLOW_STROKES = [
  { widen: 3.2, opacity: 0.12 },
  { widen: 2, opacity: 0.25 },
];
const ACCENT = [0x19, 0xd6, 0xf2];

const SIZE = 1024;
const unitPx = (MARK_WIDTH / VIEWBOX_WIDTH) * (SIZE / SPLASH_IMAGE_WIDTH);
const centre = SIZE / 2;
// The stroke leaves the crossing up and to the right.
const dir = [Math.SQRT1_2, -Math.SQRT1_2];

/** Position along the stroke and distance from it, in path units. */
function local(x, y) {
  const dx = (x - centre) / unitPx;
  const dy = (y - centre) / unitPx;
  return { along: dx * dir[0] + dy * dir[1], across: Math.abs(-dx * dir[1] + dy * dir[0]) };
}

/** Square-capped segment from 0 to FIRST_LIGHT. */
function inMain(x, y) {
  const { along, across } = local(x, y);
  const half = STROKE / 2;
  return across <= half && along >= -half && along <= FIRST_LIGHT + half;
}

/** Round-capped segment of the given half width. */
function inCapsule(x, y, half) {
  const { along, across } = local(x, y);
  const t = Math.min(Math.max(along, 0), FIRST_LIGHT);
  return Math.hypot(along - t, across) <= half;
}

const SAMPLES = 4;
const rows = [];
for (let y = 0; y < SIZE; y += 1) {
  const row = Buffer.alloc(1 + SIZE * 4);
  for (let x = 0; x < SIZE; x += 1) {
    let alpha = 0;
    for (let sy = 0; sy < SAMPLES; sy += 1) {
      for (let sx = 0; sx < SAMPLES; sx += 1) {
        const px = x + (sx + 0.5) / SAMPLES;
        const py = y + (sy + 0.5) / SAMPLES;
        // Layers over each other, in the order the cover draws them.
        let a = 0;
        for (const layer of GLOW_STROKES) {
          if (inCapsule(px, py, (STROKE * layer.widen) / 2)) a = a + layer.opacity * (1 - a);
        }
        if (inMain(px, py)) a = 1;
        alpha += a;
      }
    }
    alpha /= SAMPLES * SAMPLES;
    const offset = 1 + x * 4;
    row[offset] = ACCENT[0];
    row[offset + 1] = ACCENT[1];
    row[offset + 2] = ACCENT[2];
    row[offset + 3] = Math.round(alpha * 255);
  }
  rows.push(row);
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(kind, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(kind, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

const header = Buffer.alloc(13);
header.writeUInt32BE(SIZE, 0);
header.writeUInt32BE(SIZE, 4);
header[8] = 8; // bit depth
header[9] = 6; // RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', header),
  chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
writeFileSync(new URL('../assets/images/splash-icon.png', import.meta.url), png);
console.log(`splash-icon.png written (${png.length} bytes)`);

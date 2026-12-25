// Cuts the full-size app icon (2048 px square, on black) into the launch's pictures:
//   splash-icon.png     the whole drawing, for the native splash
//   launch-base.png     the drawing with the eyes shut
//   launch-stencil.png  the same pixels, see-through only on the glass, so light shows only there
//   launch-pupils.png   the pupils alone, cut close
// Base, stencil and pupils over each other give the splash again, so the handoff cannot be seen
// (src/components/LaunchPicture.tsx draws them). Plain PNGs without colour profiles, so the system
// and the app show the same colours.
// Run: node scripts/make-launch-pictures.mjs <icon-2048.png>
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';

/** The square cut from the icon, and the pictures' size: about 3x of what a phone shows. */
const CROP = { x: 244, y: 250, size: 1560 };
const SIZE = 768;
/**
 * Everything fades to black between these distances from the centre. Android shows a splash icon
 * only inside a 192 dp circle: 368 px here, as SPLASH_IMAGE_WIDTH is 200 there.
 */
const FADE_FROM = 344;
const FADE_TO = 366;
/** The pupils' middles in the icon, and the box cut around both in the pictures. */
const PUPILS = [
  { x: 856, y: 1002 },
  { x: 1190, y: 1002 },
];
const PUPILS_BOX = { x: 276, y: 334, width: 216, height: 72 };
/** How much of the light the brightest glass lets through. */
const GLASS = 0.92;

function decode(file) {
  const png = readFileSync(file);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const channels = { 2: 3, 6: 4 }[png[25]];
  if (png[24] !== 8 || channels === undefined || png[28] !== 0)
    throw new Error('Needs a plain 8-bit RGB or RGBA PNG');
  const parts = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('ascii', at + 4, at + 8) === 'IDAT')
      parts.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  const data = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i += 1) {
      const a = i >= channels ? data[y * stride + i - channels] : 0;
      const b = y > 0 ? data[(y - 1) * stride + i] : 0;
      const c = i >= channels && y > 0 ? data[(y - 1) * stride + i - channels] : 0;
      const p = a + b - c;
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const add = [0, a, b, (a + b) >> 1, paeth][filter];
      data[y * stride + i] = raw[y * (stride + 1) + 1 + i] + add;
    }
  }
  return { width, height, channels, data };
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function chunk(kind, data) {
  const body = Buffer.concat([Buffer.from(kind, 'ascii'), data]);
  let c = 0xffffffff;
  for (const byte of body) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}

/** Each row with the filter that leaves the smallest differences. */
function encode(name, width, height, channels, data) {
  const stride = width * channels;
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    let best;
    for (const filter of [0, 1, 2, 4]) {
      const row = Buffer.alloc(stride + 1);
      row[0] = filter;
      let sum = 0;
      for (let i = 0; i < stride; i += 1) {
        const a = i >= channels ? data[y * stride + i - channels] : 0;
        const b = y > 0 ? data[(y - 1) * stride + i] : 0;
        const c = i >= channels && y > 0 ? data[(y - 1) * stride + i - channels] : 0;
        const p = a + b - c;
        const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
        const less = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : 0;
        const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        row[i + 1] = data[y * stride + i] - (filter === 4 ? paeth : less);
        sum += Math.min(row[i + 1], 256 - row[i + 1]);
      }
      if (best === undefined || sum < best.sum) best = { sum, row };
    }
    rows.push(best.row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  writeFileSync(new URL(`../assets/images/${name}`, import.meta.url), png);
  console.log(`${name} written (${png.length} bytes)`);
}

const smooth = (from, to, value) => {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

const source = process.argv[2];
if (source === undefined) throw new Error('Give the full-size icon: a 2048 px square PNG');
const icon = decode(source);
if (icon.width !== 2048 || icon.height !== 2048) throw new Error('The icon must be 2048 px square');

/** The cut square, made smaller: each pixel is the average of the area it covers. */
const scale = CROP.size / SIZE;
const picture = new Float64Array(SIZE * SIZE * 3);
for (let y = 0; y < SIZE; y += 1) {
  for (let x = 0; x < SIZE; x += 1) {
    const [x0, y0] = [CROP.x + x * scale, CROP.y + y * scale];
    const sum = [0, 0, 0];
    for (let sy = Math.floor(y0); sy < y0 + scale; sy += 1) {
      const h = Math.min(sy + 1, y0 + scale) - Math.max(sy, y0);
      for (let sx = Math.floor(x0); sx < x0 + scale; sx += 1) {
        const area = h * (Math.min(sx + 1, x0 + scale) - Math.max(sx, x0));
        const at = (sy * icon.width + sx) * icon.channels;
        for (let i = 0; i < 3; i += 1) sum[i] += icon.data[at + i] * area;
      }
    }
    const away = Math.hypot(x + 0.5 - SIZE / 2, y + 0.5 - SIZE / 2);
    const keep = (1 - smooth(FADE_FROM, FADE_TO, away)) / (scale * scale);
    for (let i = 0; i < 3; i += 1) picture[(y * SIZE + x) * 3 + i] = sum[i] * keep;
  }
}
const at = (x, y) => Array.from(picture.subarray((y * SIZE + x) * 3, (y * SIZE + x) * 3 + 3));

/** Where each white pupil really is: an upright pill. */
const pills = PUPILS.map((middle) => {
  const [mx, my] = [(middle.x - CROP.x) / scale, (middle.y - CROP.y) / scale];
  const box = { left: SIZE, right: 0, top: SIZE, bottom: 0 };
  for (let y = Math.round(my - 28); y < my + 28; y += 1) {
    for (let x = Math.round(mx - 15); x < mx + 15; x += 1) {
      const rgb = at(x, y);
      if (rgb[0] < 120 || Math.max(...rgb) - Math.min(...rgb) > 60) continue;
      box.left = Math.min(box.left, x);
      box.right = Math.max(box.right, x);
      box.top = Math.min(box.top, y);
      box.bottom = Math.max(box.bottom, y);
    }
  }
  const radius = (box.right - box.left) / 2;
  return {
    x: (box.left + box.right) / 2,
    radius,
    top: box.top + radius,
    bottom: box.bottom - radius,
  };
});
console.log('pupils', JSON.stringify(pills));

/** The dark glass beside the pupils: what shows where a shut eye was. */
const beside = pills.flatMap((pill) =>
  [-pill.radius - 15, pill.radius + 15].flatMap((dx) =>
    Array.from({ length: 30 }, (_, i) => at(Math.round(pill.x + dx), Math.round(pill.top) + i)),
  ),
);
const dark = [0, 1, 2].map(
  (i) => beside.map((rgb) => rgb[i]).sort((a, b) => a - b)[beside.length >> 1],
);

const byte = (value) => Math.min(255, Math.max(0, Math.round(value)));
const splash = Buffer.alloc(SIZE * SIZE * 3);
const base = Buffer.alloc(SIZE * SIZE * 3);
const stencil = Buffer.alloc(SIZE * SIZE * 4);
const pupils = Buffer.alloc(PUPILS_BOX.width * PUPILS_BOX.height * 4);
for (let y = 0; y < SIZE; y += 1) {
  for (let x = 0; x < SIZE; x += 1) {
    const rgb = at(x, y);
    // How much this pixel belongs to a pupil: all of it inside, fading over its soft halo.
    const eye = Math.max(
      ...pills.map((pill) => {
        const nearest = Math.min(pill.bottom, Math.max(pill.top, y));
        return 1 - smooth(3, 11, Math.hypot(x - pill.x, y - nearest) - pill.radius);
      }),
    );
    const shut = rgb.map((v, i) => byte(v * (1 - eye) + dark[i] * eye));
    const p = y * SIZE + x;
    splash.set(rgb.map(byte), p * 3);
    base.set(shut, p * 3);
    const light = eye > 0 ? 0 : GLASS * smooth(48, 150, Math.max(...rgb));
    stencil.set([...shut, byte(255 * (1 - light))], p * 4);
    if (eye === 0) continue;
    const [bx, by] = [x - PUPILS_BOX.x, y - PUPILS_BOX.y];
    if (bx < 0 || by < 0 || bx >= PUPILS_BOX.width || by >= PUPILS_BOX.height)
      throw new Error('A pupil reaches out of its box');
    // The colour that, this see-through over the shut eye, gives the drawing's own pixel.
    const own = rgb.map((v, i) => byte((v - shut[i] * (1 - eye)) / eye));
    pupils.set([...own, byte(255 * eye)], (by * PUPILS_BOX.width + bx) * 4);
  }
}
encode('splash-icon.png', SIZE, SIZE, 3, splash);
encode('launch-base.png', SIZE, SIZE, 3, base);
encode('launch-stencil.png', SIZE, SIZE, 4, stencil);
encode('launch-pupils.png', PUPILS_BOX.width, PUPILS_BOX.height, 4, pupils);

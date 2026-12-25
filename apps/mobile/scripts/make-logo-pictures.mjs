// Cuts every logo picture the app uses from the two masters of the final logo:
//   splash-icon.png               the logo on black: the native splash and the launch
//   launch-stencil.png            its middle rows, see-through only on the glass, so light shows only there
//   icon.png                      the app icon on iPhone and in the stores (no alpha: Apple refuses it)
//   android-icon-foreground.png   the logo inside Android's safe middle, on black like the background
//   android-icon-monochrome.png   its shape alone, for themed icons
//   twring-logo.png, @2x, @3x     the logo beside the wordmark
//   twring-guide.png              the Twring guide's photo
// The stencil over the splash gives the splash again, so the light has no visible edge
// (src/components/LaunchPicture.tsx draws them). Plain PNGs without colour profiles, so the system
// and the app show the same colours.
// Run: node scripts/make-logo-pictures.mjs <logo-on-black-2048.png> <logo-cutout.png>
// The two masters are kept with Twring's brand files (final logo, 2026-12-26), not in this repo.
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';

/** The logo in the master on black, and its middle. */
const LOGO_WIDTH = 1495;
const MIDDLE = { x: 1024, y: 1022 };
/** Its shape there: two squares on their corners, each with a square hole (middle to corner). */
const DIAMONDS = [684, 1363];
const OUTER = 408;
const HOLE = 268;
/** The clear edge around the cut-out. */
const CUTOUT_EDGE = 24;

/** The splash: about 3x of what a phone shows, cut from this many pixels of the master. */
const SPLASH = 768;
const SPLASH_CROP = 1728;
/**
 * The splash fades to black between these distances from the centre. Android shows a splash icon
 * only inside a 192 dp circle: 368 px here, as SPLASH_IMAGE_WIDTH is 200 there.
 */
const SPLASH_FADE = [344, 366];
/** How far the faint glow reaches from the logo there, in the master's pixels. */
const SPLASH_AIR = 320;
/** The stencil's rows. LaunchPicture places it: whole points at the launch's 264 pt size. */
const STENCIL = { top: 160, height: 448 };
/** The other pictures fade the glow out over the master's outer edge, so no box shows. */
const EDGE_FADE = [780, 980];
/** How much of the light the brightest glass lets through, and the air close around it. */
const GLASS = 0.92;
const AIR = 0.12;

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

/**
 * A box of the picture made smaller: each pixel is the average of the area it covers, with colours
 * weighed by how solid they are. Past the picture's edge it is clear black. Colours come back
 * already multiplied by alpha.
 */
function shrink(image, box, width, height) {
  const [across, down] = [box.width / width, box.height / height];
  const out = new Float64Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [x0, y0] = [box.x + x * across, box.y + y * down];
      const to = (y * width + x) * 4;
      for (let sy = Math.max(0, Math.floor(y0)); sy < Math.min(image.height, y0 + down); sy += 1) {
        const h = Math.min(sy + 1, y0 + down) - Math.max(sy, y0);
        for (
          let sx = Math.max(0, Math.floor(x0));
          sx < Math.min(image.width, x0 + across);
          sx += 1
        ) {
          const area = (h * (Math.min(sx + 1, x0 + across) - Math.max(sx, x0))) / (across * down);
          const at = (sy * image.width + sx) * image.channels;
          const solid = area * (image.channels === 4 ? image.data[at + 3] / 255 : 1);
          for (let i = 0; i < 3; i += 1) out[to + i] += image.data[at + i] * solid;
          out[to + 3] += solid;
        }
      }
    }
  }
  return out;
}

const byte = (value) => Math.min(255, Math.max(0, Math.round(value)));

/**
 * A square of the master around the logo, faded to black at `fade` (in the master's pixels). With
 * `airTo` the glow around the logo is gone that far from its outline, so it has no edge on black.
 */
function onBlack(size, crop, fade, airTo = Infinity) {
  const box = { x: MIDDLE.x - crop / 2, y: MIDDLE.y - crop / 2, width: crop, height: crop };
  const small = shrink(master, box, size, size);
  const pixels = [];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const [mx, my] = [(x + 0.5) * (crop / size) - crop / 2, (y + 0.5) * (crop / size) - crop / 2];
      const place = shape(mx + MIDDLE.x, my + MIDDLE.y);
      const keep =
        (1 - smooth(fade[0], fade[1], Math.hypot(mx, my))) * (1 - smooth(0, airTo, place.outside));
      const at = (y * size + x) * 4;
      const rgb = [0, 1, 2].map((i) => byte(small[at + i] * keep));
      pixels.push({ rgb, ...place });
    }
  }
  return pixels;
}

/** How far a point of the master is outside the logo's outline, and outside its holes. */
function shape(x, y) {
  const corner = Math.min(...DIAMONDS.map((middle) => Math.abs(x - middle)));
  const up = Math.abs(y - MIDDLE.y);
  const outside = (corner + up - OUTER) / Math.SQRT2;
  // Around a corner the distance is round, so the light in the air has no point of its own.
  const past = Math.max(0, (Math.abs(corner - up) - OUTER) / Math.SQRT2);
  return {
    outside: outside > 0 ? Math.hypot(outside, past) : outside,
    pastHole: (corner + up - HOLE) / Math.SQRT2,
  };
}

/** 1 on the glass band and its outer edge, 0 in the holes and outside. */
const band = ({ outside, pastHole }) => smooth(-2, 2, pastHole) * (1 - smooth(0, 5, outside));

const rgbOf = (pixels) => Buffer.from(pixels.flatMap(({ rgb }) => rgb));

const [masterFile, cutoutFile] = process.argv.slice(2);
if (cutoutFile === undefined) throw new Error('Give the logo on black (2048 px) and its cut-out');
const master = decode(masterFile);
if (master.width !== 2048 || master.height !== 2048) throw new Error('The logo must be 2048 px');
const cutout = decode(cutoutFile);
if (cutout.channels !== 4) throw new Error('The cut-out needs a clear background');

const splash = onBlack(
  SPLASH,
  SPLASH_CROP,
  SPLASH_FADE.map((px) => px * (SPLASH_CROP / SPLASH)),
  SPLASH_AIR,
);
encode('splash-icon.png', SPLASH, SPLASH, 3, rgbOf(splash));

const stencil = splash
  .slice(STENCIL.top * SPLASH, (STENCIL.top + STENCIL.height) * SPLASH)
  .flatMap((pixel) => {
    const glass = band(pixel);
    // Fades from the outline on, to nothing 14 px of the picture away.
    const air = pixel.outside > 0 ? Math.max(0, 1 - pixel.outside / 31) ** 2 : 0;
    const light = GLASS * smooth(15, 105, Math.max(...pixel.rgb)) * glass + AIR * air * (1 - glass);
    return [...pixel.rgb, byte(255 * (1 - light))];
  });
encode('launch-stencil.png', SPLASH, STENCIL.height, 4, Buffer.from(stencil));

encode('icon.png', 1024, 1024, 3, rgbOf(onBlack(1024, LOGO_WIDTH / 0.82, EDGE_FADE)));
const layer = onBlack(432, LOGO_WIDTH / 0.54, EDGE_FADE);
encode('android-icon-foreground.png', 432, 432, 3, rgbOf(layer));
const mono = layer.flatMap((pixel) => {
  const glass = band(pixel) * smooth(10, 60, Math.max(...pixel.rgb));
  // Well inside a hole only the pupils are this bright.
  const pupil = pixel.pastHole < -40 ? smooth(110, 200, Math.min(...pixel.rgb)) : 0;
  return [255, 255, 255, byte(255 * Math.max(glass, pupil))];
});
encode('android-icon-monochrome.png', 432, 432, 4, Buffer.from(mono));
encode('twring-guide.png', 288, 288, 3, rgbOf(onBlack(288, LOGO_WIDTH / 0.78, EDGE_FADE)));

const logo = {
  x: CUTOUT_EDGE,
  y: CUTOUT_EDGE,
  width: cutout.width - 2 * CUTOUT_EDGE,
  height: cutout.height - 2 * CUTOUT_EDGE,
};
for (const [name, times] of [
  ['twring-logo.png', 1],
  ['twring-logo@2x.png', 2],
  ['twring-logo@3x.png', 3],
]) {
  const [width, height] = [39 * times, 21 * times];
  const small = shrink(cutout, logo, width, height);
  const data = Buffer.alloc(width * height * 4);
  for (let at = 0; at < data.length; at += 4) {
    const solid = small[at + 3];
    if (solid === 0) continue;
    for (let i = 0; i < 3; i += 1) data[at + i] = byte(small[at + i] / solid);
    data[at + 3] = byte(255 * solid);
  }
  encode(name, width, height, 4, data);
}

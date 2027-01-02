/**
 * The "working" orb: dots travelling on tilted orbits, seen as a small turning globe.
 *
 * Geometry ported from thinking-orbs (https://github.com/haplollc/ThinkingOrbs), under this licence:
 *
 * MIT License
 *
 * Copyright (c) 2026 Haplo LLC
 * Copyright (c) 2026 Jakub Antalik (the original thinking-orbs designs and engine)
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const ORBITS = 3;
const TRACK_DOTS = 10;
const TRAVELLERS = 3;
const SPEED = 3.9;
const TILT = 0.3;
/** Where the clock starts: a still orb is then round, not a line of dots. */
export const ORB_START_S = 2.1;

/** The dots of one frame as two SVG paths: the faint tracks and the bright travellers. */
export function orbPaths(size: number, seconds: number): { track: string; travellers: string } {
  'worklet';
  const noise = (a: number, b: number) => {
    const h = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
    return h - Math.floor(h);
  };
  const t = seconds * SPEED;
  const sinYaw = Math.sin(t * 0.12);
  const cosYaw = Math.cos(t * 0.12);
  const sinTilt = Math.sin(TILT);
  const cosTilt = Math.cos(TILT);
  const dotScale = Math.pow(size / 300, 0.6);
  let track = '';
  let travellers = '';

  for (let i = 0; i < ORBITS; i += 1) {
    const h1 = noise(i, 1.7);
    const h2 = noise(i, 5.2);
    const h3 = noise(i, 8.9);
    const radius = (size / 2) * 0.82 * (0.45 + 0.52 * h1);
    const theta = h1 * 2 * Math.PI;
    const phi = Math.acos(2 * h2 - 1);
    // The orbit's own plane: u and v at right angles to its normal n.
    const nx = Math.sin(phi) * Math.cos(theta);
    const ny = Math.cos(phi);
    const nz = Math.sin(phi) * Math.sin(theta);
    const length = Math.max(1e-6, Math.hypot(ny, nx));
    const ux = -ny / length;
    const uy = nx / length;
    const vx = -nz * uy;
    const vy = nz * ux;
    const vz = nx * uy - ny * ux;
    const speed = (0.25 + 0.55 * h3) * (h3 > 0.5 ? 1 : -1);

    for (let k = 0; k < TRACK_DOTS + TRAVELLERS; k += 1) {
      const travels = k >= TRACK_DOTS;
      const angle = travels
        ? t * speed + ((k - TRACK_DOTS) / TRAVELLERS) * 2 * Math.PI + h2 * 6
        : (k / TRACK_DOTS) * 2 * Math.PI;
      const cos = Math.cos(angle) * radius;
      const sin = Math.sin(angle) * radius;
      const x = ux * cos + vx * sin;
      const y = uy * cos + vy * sin;
      const z = vz * sin;
      const turned = z * cosYaw - x * sinYaw;
      const cx = size / 2 + x * cosYaw + z * sinYaw;
      const cy = size / 2 - (y * cosTilt - turned * sinTilt);
      const depth = ((y * sinTilt + turned * cosTilt) / radius + 1) / 2;
      const r = (travels ? 4.4 + 5.4 * depth : 3.4) * dotScale;
      const d = (r * 2).toFixed(2);
      const half = r.toFixed(2);
      const dot = `M${(cx - r).toFixed(2)} ${cy.toFixed(2)}a${half} ${half} 0 1 0 ${d} 0a${half} ${half} 0 1 0 -${d} 0`;
      if (travels) travellers += dot;
      else track += dot;
    }
  }
  return { track, travellers };
}

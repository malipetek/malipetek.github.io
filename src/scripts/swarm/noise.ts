/* ————————————————————————————————————————————————
   Gusts. A small seeded 3-D value noise with two octaves —
   cheap enough to sample once per bot per frame. Simplex would
   be finer grain, but the storm wants soft, weatherly swirls,
   not crisp perlin marbling.
   ———————————————————————————————————————————————— */

const PERM = 256;

export interface Noise3 {
  /** single-octave value noise, roughly -1 … 1 */
  n1(x: number, y: number, z: number): number;
  /** two octaves, roughly -1 … 1 */
  n2(x: number, y: number, z: number): number;
}

export function makeNoise(seed = 7): Noise3 {
  // xorshift-seeded permutation table.
  const perm = new Uint8Array(PERM * 2);
  let s = seed | 0 || 1;
  const rnd = () => {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    return ((s >>> 0) % 1000) / 1000;
  };
  const p = new Uint8Array(PERM);
  for (let i = 0; i < PERM; i++) p[i] = i;
  for (let i = PERM - 1; i > 0; i--) {
    const j = (rnd() * (i + 1)) | 0;
    const t = p[i]; p[i] = p[j]; p[j] = t;
  }
  for (let i = 0; i < PERM * 2; i++) perm[i] = p[i & (PERM - 1)];

  const vals = new Float32Array(PERM);
  for (let i = 0; i < PERM; i++) vals[i] = rnd() * 2 - 1;

  const fade = (t: number) => t * t * (3 - 2 * t);

  function n1(x: number, y: number, z: number): number {
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    const xf = fade(x - xi), yf = fade(y - yi), zf = fade(z - zi);
    const X = xi & (PERM - 1), Y = yi & (PERM - 1), Z = zi & (PERM - 1);
    const a = perm[X] + Y, aa = perm[a & (PERM - 1)] + Z, ab = perm[(a + 1) & (PERM - 1)] + Z;
    const b = perm[(X + 1) & (PERM - 1)] + Y, ba = perm[b & (PERM - 1)] + Z, bb = perm[(b + 1) & (PERM - 1)] + Z;
    const v000 = vals[perm[aa & (PERM - 1)]], v100 = vals[perm[ba & (PERM - 1)]];
    const v010 = vals[perm[ab & (PERM - 1)]], v110 = vals[perm[bb & (PERM - 1)]];
    const v001 = vals[perm[(aa + 1) & (PERM - 1)]], v101 = vals[perm[(ba + 1) & (PERM - 1)]];
    const v011 = vals[perm[(ab + 1) & (PERM - 1)]], v111 = vals[perm[(bb + 1) & (PERM - 1)]];
    const x00 = v000 + (v100 - v000) * xf, x10 = v010 + (v110 - v010) * xf;
    const x01 = v001 + (v101 - v001) * xf, x11 = v011 + (v111 - v011) * xf;
    const y0 = x00 + (x10 - x00) * yf, y1 = x01 + (x11 - x01) * yf;
    return y0 + (y1 - y0) * zf;
  }

  return {
    n1,
    n2(x, y, z) {
      return n1(x, y, z) * 0.66 + n1(x * 2.13 + 31.7, y * 2.13 + 17.3, z * 2.13 + 53.1) * 0.34;
    },
  };
}

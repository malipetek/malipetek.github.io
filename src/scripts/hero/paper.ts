/*
 * HERO NETWORK — the vellum sheet.
 *
 * A warm, gently foxed sheet of paper with a soft glow under the portrait,
 * faint astronomical/engraver's guide rings and an old-plate vignette. It is
 * painted once per resize/theme on its own canvas, so the moving ink layer
 * never pays for paper texture.
 */

import {
  clamp,
  lerp,
  mulberry32,
  rgba,
  TAU,
  type InkPalette,
  type Point,
} from "./scene";

export interface PaperOptions {
  palette: InkPalette;
  width: number;
  height: number;
  dpr: number;
  center: Point;
  medalR: number;
  rIn: number;
  rOut: number;
  tilt: number;
  squash: number;
  compact: boolean;
}

const TILE_CSS = 168;
const grainCache = new Map<string, HTMLCanvasElement>();

function grainTile(palette: InkPalette, dpr: number): HTMLCanvasElement {
  const key = `${palette.theme}:${dpr}`;
  const cached = grainCache.get(key);
  if (cached) return cached;

  const size = Math.max(64, Math.round(TILE_CSS * dpr));
  const tile = document.createElement("canvas");
  tile.width = size;
  tile.height = size;
  const ctx = tile.getContext("2d");
  if (!ctx) return tile;

  const rand = mulberry32(palette.theme === "light" ? 0x9e11 : 0xda2c);
  const image = ctx.createImageData(size, size);
  const data = image.data;
  const coarse = dpr > 1 ? 0.72 : 1;
  for (let i = 0; i < size * size; i++) {
    const r = rand();
    const light = rand() < 0.46;
    const strength = Math.pow(r, 2.5) * (light ? 0.34 : 0.42) * coarse;
    const rgb = light ? palette.grainLight : palette.grainDark;
    const o = i * 4;
    data[o] = rgb[0];
    data[o + 1] = rgb[1];
    data[o + 2] = rgb[2];
    data[o + 3] = Math.round(clamp(strength, 0, 1) * 255);
  }
  ctx.putImageData(image, 0, 0);
  grainCache.set(key, tile);
  return tile;
}

function fillCircle(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
}

export function paintPaper(canvas: HTMLCanvasElement, o: PaperOptions): void {
  const { palette: pal, width, height, dpr, center, medalR, rIn, rOut, tilt, squash } = o;
  const pixelW = Math.max(1, Math.round(width * dpr));
  const pixelH = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== pixelW) canvas.width = pixelW;
  if (canvas.height !== pixelH) canvas.height = pixelH;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, width, height);

  const light = pal.theme === "light";
  const rand = mulberry32(0x7e11a4d5);
  const longest = Math.max(width, height);

  /* — 1 · the warm sheet itself — */
  ctx.fillStyle = pal.paperBase;
  ctx.fillRect(0, 0, width, height);
  const wash = ctx.createRadialGradient(
    center.x,
    center.y - height * 0.06,
    medalR * 0.25,
    center.x,
    center.y,
    longest * 0.82,
  );
  wash.addColorStop(0, pal.paperGlow);
  wash.addColorStop(0.4, pal.paperBase);
  wash.addColorStop(1, pal.paperEdge);
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, width, height);

  /* — 2 · soft mottling, like uneven sizing on hand-made paper — */
  const mottleCount = clamp(Math.round((width * height) / 55000), 8, 18);
  for (let i = 0; i < mottleCount; i++) {
    const x = rand() * width;
    const y = rand() * height;
    const r = 90 + rand() * longest * 0.3;
    const dark = rand() < 0.56;
    const rgb: readonly [number, number, number] = dark
      ? pal.shade
      : light
        ? [255, 251, 240]
        : [232, 208, 166];
    const alpha = dark
      ? (light ? 0.028 : 0.1) + rand() * (light ? 0.035 : 0.1)
      : (light ? 0.028 : 0.022) + rand() * (light ? 0.03 : 0.018);
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, rgba(rgb, alpha));
    g.addColorStop(0.55, rgba(rgb, alpha * 0.55));
    g.addColorStop(1, rgba(rgb, 0));
    ctx.fillStyle = g;
    fillCircle(ctx, x, y, r);
  }

  /* — 3 · foxing, tiny specks and paper fibres — */
  const fox = light ? ([132, 94, 48] as const) : ([196, 152, 94] as const);
  for (let i = 0; i < 10; i++) {
    const x = rand() * width;
    const y = rand() * height;
    const r = 12 + rand() * 46;
    const a = (light ? 0.022 : 0.02) + rand() * (light ? 0.034 : 0.025);
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, rgba(fox, a));
    g.addColorStop(0.6, rgba(fox, a * 0.5));
    g.addColorStop(1, rgba(fox, 0));
    ctx.fillStyle = g;
    fillCircle(ctx, x, y, r);
  }
  for (let i = 0; i < 38; i++) {
    ctx.fillStyle = rgba(fox, 0.05 + rand() * 0.08);
    fillCircle(ctx, rand() * width, rand() * height, 0.45 + rand() * 0.95);
  }

  const fiberCount = clamp(Math.round((width * height) / 6100), 48, 210);
  ctx.lineCap = "round";
  for (let i = 0; i < fiberCount; i++) {
    const x = rand() * width;
    const y = rand() * height;
    const len = 4 + Math.pow(rand(), 1.7) * 24;
    const ang = rand() * TAU;
    const bend = (rand() - 0.5) * 8;
    const x2 = x + Math.cos(ang) * len;
    const y2 = y + Math.sin(ang) * len;
    const mx = (x + x2) * 0.5 - Math.sin(ang) * bend;
    const my = (y + y2) * 0.5 + Math.cos(ang) * bend;
    ctx.strokeStyle = rgba(
      light ? pal.ink : pal.ink,
      (light ? 0.022 : 0.026) + rand() * (light ? 0.042 : 0.038),
    );
    ctx.lineWidth = 0.45 + rand() * 0.4;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(mx, my, x2, y2);
    ctx.stroke();
  }

  /* — 4 · the engraver's measuring rings around the portrait — */
  ctx.save();
  ctx.translate(center.x, center.y);

  /* A low, warm shadow so the printed medallion sits on the sheet. */
  const halo = ctx.createRadialGradient(0, 0, medalR * 0.8, 0, 0, medalR + 70);
  halo.addColorStop(0, rgba(pal.shade, light ? 0.16 : 0.46));
  halo.addColorStop(0.55, rgba(pal.shade, light ? 0.07 : 0.2));
  halo.addColorStop(1, rgba(pal.shade, 0));
  ctx.fillStyle = halo;
  fillCircle(ctx, 0, 0, medalR + 70);

  const guide = rgba(pal.ink, light ? 0.25 : 0.26);
  const guideSoft = rgba(pal.ink, light ? 0.15 : 0.17);

  /* thin inner circle */
  const r1 = medalR + 27;
  ctx.strokeStyle = guide;
  ctx.lineWidth = 0.72;
  ctx.beginPath();
  ctx.arc(0, 0, r1, 0, TAU);
  ctx.stroke();

  /* engraved tick ring: every 5°, longer every 15° */
  const r2 = medalR + 37;
  ctx.strokeStyle = rgba(pal.ink, light ? 0.3 : 0.3);
  ctx.lineWidth = 0.56;
  ctx.beginPath();
  for (let deg = 0; deg < 360; deg += 5) {
    const a = (-deg * Math.PI) / 180;
    const long = deg % 15 === 0;
    const rOuter = r2 + (long ? 6.4 : 2.8);
    ctx.moveTo(Math.cos(a) * r2, Math.sin(a) * r2);
    ctx.lineTo(Math.cos(a) * rOuter, Math.sin(a) * rOuter);
  }
  ctx.stroke();

  /* broken outer orbit, a little larger than the tick ring */
  const r3 = medalR + 53;
  ctx.strokeStyle = guideSoft;
  ctx.lineWidth = 0.66;
  ctx.setLineDash([1.6, 5.4]);
  ctx.beginPath();
  ctx.arc(0, 0, r3, 0, TAU);
  ctx.stroke();
  ctx.setLineDash([]);

  /* two hairline orbit guides echoing the coming Saturn ring */
  ctx.save();
  ctx.rotate(tilt);
  ctx.scale(1, squash);
  const orbitA = lerp(rIn, rOut, 0.31);
  const orbitB = lerp(rIn, rOut, 0.85);
  ctx.strokeStyle = rgba(pal.ink, light ? 0.11 : 0.13);
  ctx.lineWidth = 0.72;
  ctx.setLineDash([1.4, 6.4]);
  ctx.beginPath();
  ctx.arc(0, 0, orbitA, 0, TAU);
  ctx.stroke();
  ctx.strokeStyle = rgba(pal.ink, light ? 0.125 : 0.14);
  ctx.setLineDash([2.2, 5.8]);
  ctx.beginPath();
  ctx.arc(0, 0, orbitB, 0, TAU);
  ctx.stroke();
  ctx.setLineDash([]);

  /* graduation ticks around the outer ellipse, like an armillary band */
  ctx.strokeStyle = rgba(pal.ink, light ? 0.19 : 0.2);
  ctx.lineWidth = 0.64;
  ctx.beginPath();
  for (let deg = 0; deg < 360; deg += 10) {
    const a = (-deg * Math.PI) / 180;
    const long = deg % 30 === 0;
    const rr = orbitB - (long ? 8.5 : 4.4);
    ctx.moveTo(Math.cos(a) * orbitB, Math.sin(a) * orbitB);
    ctx.lineTo(Math.cos(a) * rr, Math.sin(a) * rr);
  }
  ctx.stroke();
  ctx.restore();

  ctx.restore();

  /* — 5 · grain laid over the ink, like paper tooth — */
  const tile = grainTile(pal, dpr);
  const pattern = ctx.createPattern(tile, "repeat");
  if (pattern) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = light ? 0.82 : 0.78;
    ctx.fillStyle = pattern;
    ctx.fillRect(0, 0, pixelW, pixelH);
    ctx.restore();
  }
  ctx.globalAlpha = 1;

  /* — 6 · edge shade; the component's fade then melts the sheet into bone — */
  const vignette = ctx.createRadialGradient(
    center.x,
    center.y - height * 0.04,
    Math.min(width, height) * 0.34,
    center.x,
    center.y,
    Math.max(width, height) * 0.77,
  );
  vignette.addColorStop(0, rgba(pal.shade, 0));
  vignette.addColorStop(0.62, rgba(pal.shade, light ? 0.02 : 0.08));
  vignette.addColorStop(1, rgba(pal.shade, light ? 0.13 : 0.46));
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, width, height);
}

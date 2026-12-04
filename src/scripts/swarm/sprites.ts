/* ————————————————————————————————————————————————
   The agents themselves, drawn like a Leonardo engineering sketch: a
   small hex gear body, two ornithopter wing struts that flutter, a
   sensor dot, an antenna. Pre-rendered into a sprite atlas (frames ×
   pens) at 2× so the per-frame cost is one drawImage per agent.
   ———————————————————————————————————————————————— */

import type { PaperPal } from './paper';

const TAU = Math.PI * 2;
/** Wing flutter frames per pen. */
export const FRAMES = 5;
/** Pens: 0 = iron-gall, 1 = red chalk. */
export const PENS = 2;
/** Logical size of one atlas cell; drawn at 2× and scaled down. */
const CELL = 34;
const OVER = 2;

export interface Atlas {
  canvas: HTMLCanvasElement;
  cell: number;
}

export function buildAtlas(pal: PaperPal): Atlas {
  const cell = CELL * OVER;
  const canvas = document.createElement('canvas');
  canvas.width = cell * FRAMES;
  canvas.height = cell * PENS;
  const ctx = canvas.getContext('2d')!;
  ctx.lineCap = 'round';

  for (let pen = 0; pen < PENS; pen++) {
    const body = pen === 0 ? pal.ink : pal.accent;
    const sensor = pen === 0 ? pal.accent : pal.ink;
    for (let f = 0; f < FRAMES; f++) {
      ctx.save();
      ctx.translate(f * cell + cell / 2, pen * cell + cell / 2);
      ctx.scale(OVER, OVER);
      // Wings beat together, like an ornithopter's.
      const flap = Math.cos((f / FRAMES) * TAU) * 7.5;

      // Wing struts: thin lines out from the body sides, with the
      // little membrane tick near the tip.
      ctx.strokeStyle = body;
      ctx.lineWidth = 1.1;
      ctx.globalAlpha = 0.9;
      ctx.beginPath();
      for (const side of [-1, 1]) {
        ctx.moveTo(side * 3.4, -0.6);
        ctx.lineTo(side * 10.6, flap - 0.6);
        // membrane hint
        ctx.moveTo(side * 7.4, (flap - 0.6) * 0.68);
        ctx.lineTo(side * 7.4, (flap - 0.6) * 0.68 + 2.6 * side);
      }
      ctx.stroke();

      // The gear body: a small hexagon, hollow like a sketch.
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * TAU + TAU / 12;
        const x = Math.cos(a) * 4.6, y = Math.sin(a) * 4.6;
        if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fillStyle = body;
      ctx.globalAlpha = 0.14;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.stroke();

      // The sensor dot, and the antenna above.
      ctx.beginPath();
      ctx.arc(0, 0, 1.7, 0, TAU);
      ctx.fillStyle = sensor;
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(0, -4.6);
      ctx.lineTo(0, -9);
      ctx.strokeStyle = body;
      ctx.lineWidth = 0.9;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, -9.6, 1.1, 0, TAU);
      ctx.fillStyle = body;
      ctx.fill();
      ctx.restore();
    }
  }
  return { canvas, cell };
}

/** Draws one agent at device-pixel coordinates. The caller's transform
    must be identity (we set it here and leave it set for the next
    call — clear with setTransform(1,0,0,1,0,0) when done). */
export function drawBot(
  ctx: CanvasRenderingContext2D, atlas: Atlas,
  x: number, y: number, rot: number, frame: number, pen: number, scale: number,
) {
  const cell = atlas.cell;
  const c = Math.cos(rot), s = Math.sin(rot);
  ctx.setTransform(c * scale, s * scale, -s * scale, c * scale, x, y);
  ctx.drawImage(
    atlas.canvas,
    frame * cell, pen * cell, cell, cell,
    -CELL / 2, -CELL / 2, CELL, CELL,
  );
}

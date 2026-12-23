/* ————————————————————————————————————————————————
   The code atlas, drawn on a canvas in the workshop's own pens so the
   whole storm reads as one hand: the real code tokens the agents
   write as they fly (const, =>, await, 0x1f, …) in iron-gall ink, a
   few duplicated in sanguine.

   Redrawn when the theme (or the mono font) changes; the texture is
   owned by the storm engine.
   ———————————————————————————————————————————————— */

import type { PaperPal } from './paper';

/** Real code tokens the agents write, iron-gall ink. */
export const CODE_TOKENS = [
  'const', '=>', '{', '}', ';', 'fn', 'await', '</>',
  '0x1f', 'if', 'return', '[]', '()',
];
/** Sanguine duplicates of four tokens, indices 13…16. */
const ACCENT_OF = ['=>', ';', 'fn', '{'];
/** Brighter bolt cells, indices 17…18. */
const BOLT_OF = ['</>', '0x1f'];
export const CODE_COLS = 10;
export const CODE_ROWS = 2;
export const CODE_COUNT = CODE_COLS * CODE_ROWS; // 20 cells
/** First accent (sanguine) cell index. */
export const CODE_ACCENT_BASE = CODE_TOKENS.length; // 13
export const CODE_BOLT_BASE = CODE_ACCENT_BASE + ACCENT_OF.length; // 17

/** Logical cell (code atlas), aspect 2:1. */
export const CODE_CELL_W = 128;
export const CODE_CELL_H = 64;

/** Token weights: short punctuation writes more often than keywords. */
const WEIGHTS = [3, 6, 6, 6, 8, 4, 2, 3, 2, 4, 2, 4, 5];

export interface Atlas {
  canvas: HTMLCanvasElement;
  cols: number;
  rows: number;
}

/** Weighted token pick: mostly ink, some sanguine; `bolt` forces the bright cells. */
export function pickToken(rnd: number, sanguineChance = 0.14, bolt = false): number {
  if (bolt) return CODE_BOLT_BASE + ((rnd * BOLT_OF.length) | 0);
  if (rnd < sanguineChance * 0.999) {
    // inside the accent share, re-roll into the accent cells
    return CODE_ACCENT_BASE + (((rnd / sanguineChance) * ACCENT_OF.length) | 0);
  }
  let x = rnd;
  let total = 0;
  for (let i = 0; i < WEIGHTS.length; i++) total += WEIGHTS[i];
  x = (x * 7919) % 1;
  let acc = 0;
  for (let i = 0; i < WEIGHTS.length; i++) {
    acc += WEIGHTS[i];
    if (x <= acc / total) return i;
  }
  return 4;
}

const OVER = 2; // drawn at 2×, sampled down

function monoFont(px: number, weight = 600) {
  return `${weight} ${px}px "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace`;
}

/** Code-token atlas: 10 × 2 cells; 13 ink, 4 sanguine, 2 bolt. */
export function buildCodeAtlas(pal: PaperPal): Atlas {
  const cw = CODE_CELL_W * OVER, ch = CODE_CELL_H * OVER;
  const canvas = document.createElement('canvas');
  canvas.width = cw * CODE_COLS;
  canvas.height = ch * CODE_ROWS;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const cell = (idx: number, text: string, color: string, glow: number) => {
    const cx = (idx % CODE_COLS) * cw + cw / 2;
    const cy = Math.floor(idx / CODE_COLS) * ch + ch / 2;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.font = monoFont(ch * 0.44);
    if (glow > 0) {
      ctx.shadowColor = color;
      ctx.shadowBlur = glow;
    }
    ctx.fillStyle = color;
    ctx.fillText(text, 0, 0);
    if (glow > 0) ctx.fillText(text, 0, 0); // double for a hot core
    ctx.restore();
  };

  CODE_TOKENS.forEach((t, i) => cell(i, t, pal.ink, 0));
  ACCENT_OF.forEach((t, i) => cell(CODE_ACCENT_BASE + i, t, pal.accent, 0));
  BOLT_OF.forEach((t, i) => cell(CODE_BOLT_BASE + i, t, pal.accent, 12 * OVER * 0.8));
  return { canvas, cols: CODE_COLS, rows: CODE_ROWS };
}

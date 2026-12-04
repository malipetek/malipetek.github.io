/* ————————————————————————————————————————————————
   The two code atlases, drawn on canvases in the workshop's
   own pens so the whole storm reads as one hand:

   · screen atlas — the tiny terminal glyphs shown on each
     bot's face plate (</>, { }, >_, =>, fn, ;) with a thin
     engraved bezel, like an automaton's speculum.
   · code atlas — the real code tokens the bots write as they
     fly (const, =>, await, 0x1f, …) in iron-gall ink, a few
     duplicated in sanguine, and two brighter bolt cells for
     the lightning cracks.

   Both are redrawn when the theme (or the mono font) changes;
   textures are owned by the storm engine.
   ———————————————————————————————————————————————— */

import type { PaperPal } from './paper';

/** Glyphs on the bots' screen faces. */
export const SCREEN_GLYPHS = ['</>', '{ }', '>_', '=>', 'fn', ';'];
export const SCREEN_COLS = 6;
/** Logical cell (screen atlas): wide enough for '</>'. */
export const SCREEN_CELL_W = 128;
export const SCREEN_CELL_H = 96;

/** Real code tokens the bots write, iron-gall ink. */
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

/** Six happy faces for the bots' screens: closed ^ ^ eyes, dot eyes,
    a wink, a grin, blush in red chalk. Drawn centred at the origin. */
function drawHappy(ctx: CanvasRenderingContext2D, v: number, cw: number, ch: number, pal: PaperPal) {
  const u = Math.min(cw, ch);
  const ex = u * 0.17, ey = -u * 0.08, lw = u * 0.055;
  ctx.strokeStyle = pal.ink;
  ctx.fillStyle = pal.ink;
  ctx.lineWidth = lw;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const caret = (x: number) => {
    ctx.beginPath();
    ctx.moveTo(x - u * 0.075, ey + u * 0.04);
    ctx.lineTo(x, ey - u * 0.045);
    ctx.lineTo(x + u * 0.075, ey + u * 0.04);
    ctx.stroke();
  };
  const dot = (x: number) => { ctx.beginPath(); ctx.arc(x, ey, u * 0.05, 0, Math.PI * 2); ctx.fill(); };
  const wink = (x: number) => { ctx.beginPath(); ctx.moveTo(x - u * 0.07, ey); ctx.lineTo(x + u * 0.07, ey); ctx.stroke(); };
  // eyes
  if (v === 0 || v === 4) { caret(-ex); caret(ex); }
  else if (v === 2) { dot(-ex); wink(ex); }
  else { dot(-ex); dot(ex); }
  // mouth
  const my = u * 0.1;
  if (v === 1 || v === 4) {
    // open grin
    ctx.beginPath();
    ctx.moveTo(-u * 0.17, my);
    ctx.lineTo(u * 0.17, my);
    ctx.arc(0, my, u * 0.17, 0, Math.PI);
    ctx.closePath();
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.arc(0, my - u * 0.04, u * 0.16, Math.PI * 0.15, Math.PI * 0.85);
    ctx.stroke();
  }
  // blush
  if (v === 3 || v === 0) {
    ctx.fillStyle = pal.accent;
    ctx.globalAlpha = 0.55;
    for (const sx of [-1, 1]) {
      ctx.beginPath();
      ctx.ellipse(sx * u * 0.29, u * 0.06, u * 0.06, u * 0.035, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
}

/** Screen-face atlas: 6 cells, one per glyph, engraved bezel. */
export function buildScreenAtlas(pal: PaperPal): Atlas {
  const cw = SCREEN_CELL_W * OVER, ch = SCREEN_CELL_H * OVER;
  const canvas = document.createElement('canvas');
  canvas.width = cw * SCREEN_COLS;
  canvas.height = ch;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < SCREEN_GLYPHS.length; i++) {
    ctx.save();
    ctx.translate(i * cw + cw / 2, ch / 2);
    // engraved bezel: a thin instrument frame on the face plate
    ctx.strokeStyle = pal.ink;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = OVER * 1.4;
    ctx.beginPath();
    ctx.rect(-cw * 0.36, -ch * 0.36, cw * 0.72, ch * 0.72);
    ctx.stroke();
    // a happy face on every screen, six moods of glad
    ctx.globalAlpha = 1;
    drawHappy(ctx, i, cw, ch, pal);
    ctx.restore();
  }
  return { canvas, cols: SCREEN_COLS, rows: 1 };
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

/* ————————————————————————————————————————————————
   The sheet the agents draw on: a warm vellum made procedurally —
   grain, fibres, foxing at the edges, a soft vignette — light theme is
   the page by daylight, dark theme the same page by candlelight.
   ———————————————————————————————————————————————— */

export interface PaperPal {
  /** vellum ground */
  base: string;
  /** the wash the grain sits on (slightly deeper, toward one corner) */
  baseDeep: string;
  /** paper fibres, rgba */
  fiber: string;
  /** foxing blob colour, as 'r,g,b' */
  fox: string;
  /** vignette tint, 'r,g,b' (alpha appended per stop) */
  vign: string;
  /** iron-gall ink */
  ink: string;
  /** red chalk (sanguine) */
  accent: string;
  /** construction hairlines */
  cons: string;
}

export const PAPERS: Record<'light' | 'dark', PaperPal> = {
  light: {
    base: '#f4ecdb',
    baseDeep: '#ecdfc4',
    fiber: 'rgba(122,98,62,0.05)',
    fox: '139,97,46',
    vign: '92,70,38',
    ink: '#2b2318',
    accent: '#9c3d2b',
    cons: 'rgba(43,35,24,0.5)',
  },
  dark: {
    base: '#251d12',
    baseDeep: '#2c2113',
    fiber: 'rgba(216,198,164,0.045)',
    fox: '97,71,38',
    vign: '0,0,0',
    ink: '#e6dcc4',
    accent: '#cf9273',
    cons: 'rgba(230,220,196,0.5)',
  },
};

/** Draws the sheet at device resolution (w,h are device pixels).
    Called once per theme and per resize — never per frame. */
export function drawPaper(
  ctx: CanvasRenderingContext2D, w: number, h: number, pal: PaperPal,
) {
  // The wash: a diagonal from clean vellum toward the deeper corner,
  // like a sheet that has been handled more at one edge.
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, pal.base);
  g.addColorStop(1, pal.baseDeep);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);

  // Grain: two octaves of one small noise tile, drawn at different
  // scales so the paper reads fine-grained, not speckled.
  const nw = Math.max(2, Math.floor(w / 4));
  const nh = Math.max(2, Math.floor(h / 4));
  const nc = document.createElement('canvas');
  nc.width = nw; nc.height = nh;
  const nctx = nc.getContext('2d')!;
  const img = nctx.createImageData(nw, nh);
  const d = img.data;
  let seed = 0x9e3779b9;
  for (let i = 0; i < d.length; i += 4) {
    // xorshift32: fast, no allocations, good enough for grain.
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    const v = (seed & 0xff) - 128;
    d[i] = d[i + 1] = d[i + 2] = v > 0 ? v : -v;
    d[i + 3] = v > 0 ? 26 : 22;
  }
  nctx.putImageData(img, 0, 0);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.globalAlpha = 0.5;
  ctx.drawImage(nc, 0, 0, w, h);
  ctx.globalAlpha = 0.22;
  ctx.drawImage(nc, -w * 0.37, -h * 0.31, w * 1.8, h * 1.6);
  ctx.restore();

  // Fibres: short faint strokes, lying mostly with the sheet's grain.
  ctx.strokeStyle = pal.fiber;
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  const nf = Math.floor((w * h) / 26000);
  for (let i = 0; i < nf; i++) {
    const x = Math.random() * w, y = Math.random() * h;
    const len = 8 + Math.random() * 26;
    const a = (Math.random() - 0.5) * 0.45;
    ctx.moveTo(x, y);
    ctx.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len);
  }
  ctx.stroke();

  // Foxing: soft rust blooms, weighted toward the edges and corners,
  // as on a sheet that has aged in the air.
  for (let i = 0; i < 16; i++) {
    const edge = Math.random();
    const x = edge < 0.5 ? (Math.random() < 0.5 ? w * Math.random() * 0.18 : w * (1 - Math.random() * 0.18)) : w * Math.random();
    const y = Math.random() < 0.5 ? h * Math.random() * 0.22 : h * (1 - Math.random() * 0.22);
    const rr = 18 + Math.random() * 70;
    const fg = ctx.createRadialGradient(x, y, 0, x, y, rr);
    fg.addColorStop(0, `rgba(${pal.fox},${0.028 + Math.random() * 0.03})`);
    fg.addColorStop(1, `rgba(${pal.fox},0)`);
    ctx.fillStyle = fg;
    ctx.fillRect(x - rr, y - rr, rr * 2, rr * 2);
  }

  // Vignette: the sheet darkens toward its corners, quietly.
  const vg = ctx.createRadialGradient(
    w * 0.5, h * 0.44, Math.min(w, h) * 0.22,
    w * 0.5, h * 0.5, Math.hypot(w, h) * 0.62,
  );
  vg.addColorStop(0, `rgba(${pal.vign},0)`);
  vg.addColorStop(0.72, `rgba(${pal.vign},0.05)`);
  vg.addColorStop(1, `rgba(${pal.vign},0.16)`);
  ctx.fillStyle = vg;
  ctx.fillRect(0, 0, w, h);
}

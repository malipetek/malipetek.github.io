/*
 * Renders what resolveVisual() chose. Shared by the Admin workbench and the
 * Client Portal, so like onboarding-visuals.jsx it is plain SVG driven by
 * tokens with portal fallbacks, needs no stylesheet, and reads in light and
 * dark. Every picture of a real site is a real capture (shot.url); the only
 * drawn objects are representational (rack, flow, monogram, diagrams).
 *
 *   small  viewBox 0 0 160 120   tiles, rows, pickers, strip cells
 *   large  viewBox 0 0 600 340   main areas, destination cards, ticket body
 */
import { initials as initialsOf } from './visual-resolver.mjs';

const ACCENT = 'var(--ui-accent, var(--orange))';
const OK = 'var(--ui-ok, var(--cp-ok))';
const OK_INK = 'color-mix(in srgb, var(--ui-ok, var(--cp-ok)) 62%, var(--ui-ink, var(--ink)))';
const BAD = 'var(--ui-bad, var(--cp-bad))';
const WARN = 'var(--ui-warn, var(--orange))';
const SURFACE = 'var(--ui-bg, var(--cp-card-solid))';
const PANEL = 'var(--ui-bg-subtle, var(--cp-hover))';
const BORDER = 'var(--ui-border-strong, var(--rule-strong))';
const INK = 'var(--ui-ink, var(--ink))';
const SANS = 'system-ui, sans-serif';

const BOX = { small: [160, 120], large: [600, 340] };

/* SVG ids are document-global. A salted counter keeps them unique across
   React roots and static renders; no hook, because the desktop host's React
   shim does not export useId. Ids only link a clip/marker to its own frame. */
const SALT = Math.random().toString(36).slice(2, 7);
let seq = 0;
const useSvgId = (prefix) => `${prefix}${SALT}${(seq += 1)}`;

const DEFAULT_LABELS = {
  before: 'Before',
  after: 'After',
  was: 'Was',
  now: 'Now',
  changed: 'Changed',
  of: 'of',
  steps: { new: 'Received', approved: 'Planned', in_progress: 'Building', review: 'Ready for review', done: 'Shipped' },
  state: { ok: 'OK', failed: 'Failed', expired: 'Expired', offline: 'Offline', paused: 'Paused', warn: 'Check' },
};

const clip = (text, max) => {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s;
};


/* ——— frames ——————————————————————————————————————————————— */

/** The browser bar height a frame of height h uses; annotations sit below it. */
const barOf = (h, device) => (device === 'phone' ? 0 : Math.max(6, Math.round(h * 0.07)));

function Shot({ shot, x, y, w, h, device = 'browser' }) {
  const id = useSvgId('vshot');
  const phone = device === 'phone';
  const bar = barOf(h, device);
  const r = phone ? Math.round(w * 0.14) : 6;
  return (
    <g>
      <defs>
        <clipPath id={id}>
          <rect x={x} y={y + bar} width={w} height={h - bar} rx={phone ? r : 0} />
        </clipPath>
      </defs>
      <rect x={x} y={y} width={w} height={h} rx={r} fill={PANEL} stroke={BORDER} strokeWidth="1.5" />
      {bar ? (
        <g>
          <circle cx={x + bar * 0.9} cy={y + bar / 2} r={bar * 0.2} fill={BORDER} />
          <circle cx={x + bar * 1.6} cy={y + bar / 2} r={bar * 0.2} fill={BORDER} />
          <circle cx={x + bar * 2.3} cy={y + bar / 2} r={bar * 0.2} fill={BORDER} />
        </g>
      ) : null}
      {shot?.url ? (
        <image
          href={shot.url}
          x={x}
          y={y + bar}
          width={w}
          height={h - bar}
          preserveAspectRatio="xMidYMin slice"
          clipPath={`url(#${id})`}
        />
      ) : null}
    </g>
  );
}

function Label({ x, y, children, size = 12, anchor = 'start', fill = INK, weight = 400, opacity = 1 }) {
  return (
    <text x={x} y={y} fontFamily={SANS} fontSize={Math.max(11, size)} fontWeight={weight} textAnchor={anchor} fill={fill} opacity={opacity}>
      {children}
    </text>
  );
}

/* ——— representational objects ——————————————————————————————— */

function Rack({ w, h }) {
  const uw = w * 0.46;
  const uh = h * 0.16;
  const x = (w - uw) / 2;
  const y0 = h * 0.2;
  return (
    <g>
      <rect x={x - 6} y={y0 - 8} width={uw + 12} height={uh * 3 + 28} rx="6" fill={PANEL} stroke={BORDER} strokeWidth="1.5" />
      {[0, 1, 2].map((i) => (
        <g key={i}>
          <rect x={x} y={y0 + i * (uh + 6)} width={uw} height={uh} rx="3" fill={SURFACE} stroke={BORDER} strokeWidth="1.2" />
          <circle cx={x + uw - 10} cy={y0 + i * (uh + 6) + uh / 2} r={Math.max(2.5, uh * 0.14)} fill={OK} />
          {[0, 1, 2, 3].map((j) => (
            <rect key={j} x={x + 8 + j * 7} y={y0 + i * (uh + 6) + uh * 0.3} width="3" height={uh * 0.4} rx="1" fill={BORDER} />
          ))}
        </g>
      ))}
    </g>
  );
}

function Flow({ w, h, labels = [] }) {
  const arrow = useSvgId('varrow');
  const n = 3;
  const r = Math.min(w, h) * 0.12;
  const cy = h / 2;
  const xs = Array.from({ length: n }, (_, i) => (w / (n + 1)) * (i + 1));
  return (
    <g>
      {xs.slice(0, -1).map((cx, i) => (
        <line key={i} x1={cx + r} y1={cy} x2={xs[i + 1] - r - 4} y2={cy} stroke={BORDER} strokeWidth="2" markerEnd={`url(#${arrow})`} />
      ))}
      <defs>
        <marker id={arrow} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0 0 L10 5 L0 10 z" fill={BORDER} />
        </marker>
      </defs>
      {xs.map((cx, i) => (
        <g key={i}>
          <circle cx={cx} cy={cy} r={r} fill={i === 1 ? ACCENT : SURFACE} stroke={BORDER} strokeWidth="1.5" />
          {labels[i] ? <Label x={cx} y={cy + r + 16} anchor="middle" size={11} opacity={0.72}>{clip(labels[i], 14)}</Label> : null}
        </g>
      ))}
    </g>
  );
}

function Monogram({ w, h, text }) {
  const s = Math.min(w, h) * 0.62;
  return (
    <g>
      <rect x={(w - s) / 2} y={(h - s) / 2} width={s} height={s} rx={s * 0.18} fill={PANEL} stroke={BORDER} strokeWidth="1.5" />
      <Label x={w / 2} y={h / 2 + s * 0.13} anchor="middle" size={s * 0.36} weight={600}>
        {text}
      </Label>
    </g>
  );
}

/** A row of the project's own parts; `changed` is highlighted. */
function Parts({ w, h, parts = [], changed = null, small = false }) {
  const names = (parts.length ? parts : ['Request', 'Build', 'Preview', 'Live']).map((p) => (typeof p === 'string' ? p : p?.name ?? ''));
  // A changed part the project map does not list yet is added, so the
  // highlight always lands on something named.
  if (typeof changed === 'string' && changed && !names.includes(changed)) names.push(changed);
  const max = small ? 3 : 5;
  const list = typeof changed === 'string' && names.indexOf(changed) >= max ? [...names.slice(0, max - 1), changed] : names.slice(0, max);
  const gap = small ? 6 : 14;
  const bw = (w - 20 - gap * (list.length - 1)) / list.length;
  const bh = small ? h * 0.36 : h * 0.3;
  const y = (h - bh) / 2;
  return (
    <g>
      {list.map((p, i) => {
        const name = p;
        const hot = changed != null && (changed === name || changed === i);
        const x = 10 + i * (bw + gap);
        return (
          <g key={i}>
            {i > 0 ? <line x1={x - gap} y1={y + bh / 2} x2={x} y2={y + bh / 2} stroke={BORDER} strokeWidth="1.5" /> : null}
            <rect x={x} y={y} width={bw} height={bh} rx={small ? 4 : 8} fill={hot ? ACCENT : SURFACE} stroke={hot ? ACCENT : BORDER} strokeWidth={hot ? 2.5 : 1.5} />
            <Label x={x + bw / 2} y={y + bh / 2 + 4} anchor="middle" size={small ? 11 : 12} fill={hot ? SURFACE : INK} weight={hot ? 600 : 400}>
              {clip(name, Math.max(3, Math.floor(bw / (small ? 6.5 : 8))))}
            </Label>
          </g>
        );
      })}
    </g>
  );
}

/* ——— data visuals ———————————————————————————————————————— */

const valueOf = (p) => Number(typeof p === 'object' ? p?.value : p);
const PREFIX = new Set(['$', '€', '£', '₺']);
/** 80 with '$' reads $80; with 's' reads 80s. */
const fmt = (value, unit = '') => (PREFIX.has(unit) ? `${unit}${value}` : `${value}${unit}`);
const labelOf = (p, i) => (typeof p === 'object' && p?.label != null ? String(p.label) : String(i + 1));

function Chart({ w, h, metric }) {
  const pts = (metric?.points ?? []).filter((p) => Number.isFinite(valueOf(p)));
  const target = metric?.target ?? metric?.limit;
  const vals = pts.map(valueOf).concat(target != null ? [Number(target)] : []);
  const max = Math.max(...vals, 0) || 1;
  const left = 48;
  const top = metric?.name ? 50 : 30;
  const cw = w - left - 48;
  const ch = h - top - 44;
  const xs = pts.map((_, i) => left + (pts.length === 1 ? cw / 2 : (cw / (pts.length - 1)) * i));
  const ys = pts.map((p) => top + ch - (valueOf(p) / max) * ch);
  const unit = metric?.unit ?? '';
  return (
    <g>
      <line x1={left} y1={top + ch} x2={left + cw} y2={top + ch} stroke={BORDER} strokeWidth="1.5" />
      {target != null ? (
        <g>
          <line x1={left} y1={top + ch - (Number(target) / max) * ch} x2={left + cw} y2={top + ch - (Number(target) / max) * ch} stroke={WARN} strokeWidth="1.5" strokeDasharray="6 4" />
          <Label x={left + cw} y={top + ch - (Number(target) / max) * ch - 6} anchor="end" size={11} opacity={0.72}>{fmt(target, unit)}</Label>
        </g>
      ) : null}
      <polyline points={xs.map((x, i) => `${x},${ys[i]}`).join(' ')} fill="none" stroke={ACCENT} strokeWidth="3" strokeLinejoin="round" />
      {xs.map((x, i) => (
        <g key={i}>
          <circle cx={x} cy={ys[i]} r="5" fill={ACCENT} />
          <Label x={x} y={ys[i] - 10} anchor="middle" size={12} weight={600}>{fmt(valueOf(pts[i]), unit)}</Label>
          <Label x={x} y={top + ch + 20} anchor="middle" size={11} opacity={0.72}>{clip(labelOf(pts[i], i), 10)}</Label>
        </g>
      ))}
      {metric?.name ? <Label x={left} y={14} size={12} weight={600}>{clip(metric.name, 48)}</Label> : null}
    </g>
  );
}

/** The headline figure. */
function GaugeValue({ x, y, size, value, unit }) {
  return (
    <Label x={x} y={y} anchor="middle" size={size} weight={700}>
      {fmt(value, unit)}
    </Label>
  );
}

/** The bar itself: the limit as a track, the value as a fill. */
function GaugeTrack({ x, y, w, h, ratio, bad }) {
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx={h / 2} fill={PANEL} stroke={BORDER} strokeWidth="1" />
      {ratio > 0 ? <rect x={x} y={y} width={Math.max(h, w * ratio)} height={h} rx={h / 2} fill={bad ? BAD : OK} /> : null}
    </g>
  );
}

/** What the bar is measured against. The metric's name only fits at large size. */
function GaugeCaption({ x, y, size, labels, limit, unit, name }) {
  return (
    <Label x={x} y={y} anchor="middle" size={size} opacity={0.72}>
      {`${labels.of} ${fmt(limit, unit)}${name ? ` · ${name}` : ''}`}
    </Label>
  );
}

/** A value reads badly only against a limit: a low-is-better metric has none. */
function isBadGauge(metric, value, limit, ratio) {
  if (metric?.lowerIsBetter === true) return value > limit;
  return ratio >= 0.9 && metric?.limit != null;
}

const captionNameOf = (metric, small) => (metric?.name && !small ? clip(metric.name, 40) : null);

/** A gauge sits lower and tighter in a small frame than in a large one. */
function gaugeGeometry(w, h, small) {
  const bx = small ? 12 : 30;
  const by = small ? h * 0.58 : h * 0.55;
  const bh = small ? 12 : 22;
  return {
    bx,
    bw: w - bx * 2,
    by,
    bh,
    valueY: small ? h * 0.42 : h * 0.38,
    valueSize: small ? 22 : 44,
    captionY: by + bh + (small ? 16 : 26),
    captionSize: small ? 11 : 13,
  };
}

function Gauge({ w, h, metric, small, labels }) {
  const points = metric?.points ?? [];
  const value = valueOf(points[points.length - 1]);
  const limit = Number(metric?.limit ?? metric?.target);
  const unit = metric?.unit ?? '';
  const bounded = Number.isFinite(limit) && limit > 0;
  const ratio = bounded ? Math.min(1, value / limit) : 0;
  const bad = isBadGauge(metric, value, limit, ratio);
  const g = gaugeGeometry(w, h, small);
  return (
    <g>
      <GaugeValue x={w / 2} y={g.valueY} size={g.valueSize} value={value} unit={unit} />
      {bounded ? <GaugeTrack x={g.bx} y={g.by} w={g.bw} h={g.bh} ratio={ratio} bad={bad} /> : null}
      {bounded ? (
        <GaugeCaption x={w / 2} y={g.captionY} size={g.captionSize} labels={labels} limit={limit} unit={unit} name={captionNameOf(metric, small)} />
      ) : null}
    </g>
  );
}

function Stepper({ w, h, steps, current, labels }) {
  const idx = Math.max(0, steps.indexOf(current));
  const n = steps.length;
  const xs = steps.map((_, i) => 40 + ((w - 80) / Math.max(1, n - 1)) * i);
  const cy = h * 0.45;
  return (
    <g>
      <line x1={xs[0]} y1={cy} x2={xs[n - 1]} y2={cy} stroke={BORDER} strokeWidth="2" />
      <line x1={xs[0]} y1={cy} x2={xs[idx]} y2={cy} stroke={OK} strokeWidth="3" />
      {steps.map((s, i) => {
        const done = i < idx;
        const now = i === idx;
        const name = typeof s === 'string' ? labels.steps[s] ?? s : s?.label ?? '';
        return (
          <g key={i}>
            <circle cx={xs[i]} cy={cy} r={now ? 14 : 10} fill={done ? OK : now ? ACCENT : SURFACE} stroke={done ? OK : now ? ACCENT : BORDER} strokeWidth="2" />
            <Label x={xs[i]} y={cy + 36} anchor="middle" size={12} weight={now ? 600 : 400} fill={done ? OK_INK : INK} opacity={now || done ? 1 : 0.72}>
              {clip(name, 16)}
            </Label>
          </g>
        );
      })}
    </g>
  );
}

function Timeline({ w, h, events }) {
  const list = events.slice(-6);
  const xs = list.map((_, i) => 30 + ((w - 60) / Math.max(1, list.length - 1)) * i);
  const cy = h * 0.42;
  return (
    <g>
      <line x1={xs[0]} y1={cy} x2={xs[xs.length - 1]} y2={cy} stroke={BORDER} strokeWidth="2" />
      {list.map((e, i) => (
        <g key={i}>
          <circle cx={xs[i]} cy={cy} r="7" fill={e.state === 'failed' ? BAD : i === list.length - 1 ? ACCENT : SURFACE} stroke={BORDER} strokeWidth="1.5" />
          <Label x={xs[i]} y={cy - 16} anchor="middle" size={11} opacity={0.72}>{clip(e.when ?? '', 12)}</Label>
          <Label x={xs[i]} y={cy + 28} anchor="middle" size={12}>{clip(e.label ?? '', 14)}</Label>
        </g>
      ))}
    </g>
  );
}

function StatusRows({ w, h, items, labels }) {
  const list = items.slice(0, 7);
  const rh = Math.min(40, (h - 16) / Math.max(1, list.length));
  return (
    <g>
      {list.map((it, i) => {
        const state = it.state ?? 'ok';
        const color = state === 'ok' ? OK : state === 'paused' || state === 'warn' ? WARN : BAD;
        const y = 8 + i * rh;
        return (
          <g key={i}>
            <rect x="8" y={y} width={w - 16} height={rh - 6} rx="6" fill={i % 2 ? SURFACE : PANEL} />
            <circle cx="26" cy={y + (rh - 6) / 2} r="6" fill={color} />
            <Label x="42" y={y + (rh - 6) / 2 + 5} size={13}>{clip(it.label ?? '', 40)}</Label>
            <Label x={w - 20} y={y + (rh - 6) / 2 + 5} anchor="end" size={12} fill={state === 'ok' ? OK_INK : INK} weight={600}>
              {labels.state[state] ?? state}
            </Label>
          </g>
        );
      })}
    </g>
  );
}

function TextDiff({ w, h, oldText, newText, labels }) {
  return (
    <g>
      <rect x="10" y="14" width={w - 20} height={h / 2 - 22} rx="8" fill={PANEL} />
      <Label x="26" y="38" size={11} opacity={0.72}>{labels.was}</Label>
      <text x="26" y={h / 4 + 18} fontFamily={SANS} fontSize="20" fill={INK} opacity="0.72" textDecoration="line-through">
        {clip(oldText, 46)}
      </text>
      <rect x="10" y={h / 2 + 8} width={w - 20} height={h / 2 - 22} rx="8" fill={SURFACE} stroke={ACCENT} strokeWidth="2" />
      <Label x="26" y={h / 2 + 32} size={11} fill={ACCENT} weight={600}>{labels.now}</Label>
      <Label x="26" y={(h * 3) / 4 + 22} size={20} weight={600}>{clip(newText, 46)}</Label>
    </g>
  );
}

/* ——— the switch ———————————————————————————————————————————— */

function ScreenshotBody({ d, w, h, small }) {
  const phone = d.device === 'phone';
  const fw = phone ? h * 0.48 : w - (small ? 12 : 40);
  const fh = h - (small ? 12 : 30);
  return <Shot shot={d.shot} device={d.device} x={(w - fw) / 2} y={(h - fh) / 2} w={fw} h={fh} />;
}

const DEFAULT_MARK = { x: 0.1, y: 0.1, w: 0.8, h: 0.3 };

function AnnotatedBody({ d, w, h }) {
  const m = d.mark ?? DEFAULT_MARK;
  const fx = 20;
  const fy = 15;
  const fw = w - 40;
  const fh = h - 30;
  const bar = barOf(fh, d.device);
  return (
    <g>
      <Shot shot={d.shot} device={d.device} x={fx} y={fy} w={fw} h={fh} />
      <rect
        x={fx + m.x * fw}
        y={fy + bar + m.y * (fh - bar)}
        width={m.w * fw}
        height={m.h * (fh - bar)}
        rx="6"
        fill="none"
        stroke={ACCENT}
        strokeWidth="3"
      />
    </g>
  );
}

function BeforeAfterBody({ d, w, h, labels }) {
  const fw = (w - 50) / 2;
  const fh = h - 50;
  return (
    <g>
      <Label x={20} y={20} size={12} opacity={0.72}>{labels.before}</Label>
      <Shot shot={d.before} device={d.device} x={20} y={30} w={fw} h={fh} />
      <Label x={30 + fw} y={20} size={12} fill={ACCENT} weight={600}>{labels.after}</Label>
      <Shot shot={d.after} device={d.device} x={30 + fw} y={30} w={fw} h={fh} />
      <rect x={30 + fw} y={30} width={fw} height={fh} rx="6" fill="none" stroke={ACCENT} strokeWidth="2" />
    </g>
  );
}

function RackBody({ w, h }) {
  return <Rack w={w} h={h} />;
}

/** Flow labels are a large-size affordance: a small frame has room for the dots only. */
function FlowBody({ d, w, h, small }) {
  const labels = small ? [] : d.labels ?? [];
  return <Flow w={w} h={h} labels={labels} />;
}

function DiagramBody({ d, w, h, small }) {
  return <Parts w={w} h={h} parts={d.parts ?? d.project?.parts ?? []} changed={d.changed ?? null} small={small} />;
}

function DeltaBody({ d, w, h, small }) {
  return <Parts w={w} h={h} parts={d.parts ?? []} changed={d.changed ?? null} small={small} />;
}

function MonogramBody({ d, w, h }) {
  return <Monogram w={w} h={h} text={d.initials ?? initialsOf(d.name)} />;
}

function StepperBody({ d, w, h, labels }) {
  return <Stepper w={w} h={h} steps={d.steps ?? []} current={d.current} labels={labels} />;
}

function ChartBody({ d, w, h }) {
  return <Chart w={w} h={h} metric={d.metric} />;
}

function GaugeBody({ d, w, h, small, labels }) {
  return <Gauge w={w} h={h} metric={d.metric} small={small} labels={labels} />;
}

function TimelineBody({ d, w, h }) {
  return <Timeline w={w} h={h} events={d.events ?? []} />;
}

function StatusBody({ d, w, h, labels }) {
  return <StatusRows w={w} h={h} items={d.items ?? []} labels={labels} />;
}

function TextDiffBody({ d, w, h, labels }) {
  return <TextDiff w={w} h={h} oldText={d.oldText} newText={d.newText} labels={labels} />;
}

/** One painter per visual, so the switch lives in a table rather than in branches. */
const BODY_BY_VISUAL = new Map([
  ['identity.screenshot', ScreenshotBody],
  ['screenshot', ScreenshotBody],
  ['screenshot.annotated', AnnotatedBody],
  ['before_after', BeforeAfterBody],
  ['identity.rack', RackBody],
  ['identity.flow', FlowBody],
  ['identity.diagram', DiagramBody],
  ['pipeline', DiagramBody],
  ['diagram.delta', DeltaBody],
  ['identity.monogram', MonogramBody],
  ['stepper', StepperBody],
  ['chart', ChartBody],
  ['gauge', GaugeBody],
  ['timeline', TimelineBody],
  ['status_list', StatusBody],
  ['text_diff', TextDiffBody],
]);

function Body({ spec, w, h, labels }) {
  const View = BODY_BY_VISUAL.get(spec.visual);
  if (!View) return null;
  return <View d={spec.data ?? {}} w={w} h={h} small={spec.size === 'small'} labels={labels} />;
}

/**
 * <Visual spec={resolveVisual(...)} alt="…" labels={{…}} />
 * Renders nothing for 'none'. `alt` states the same fact in words.
 */
export function Visual({ spec, alt = '', labels: given, className = '' }) {
  if (!spec || spec.visual === 'none') return null;
  const labels = { ...DEFAULT_LABELS, ...given, steps: { ...DEFAULT_LABELS.steps, ...given?.steps }, state: { ...DEFAULT_LABELS.state, ...given?.state } };
  if (spec.visual === 'strip') {
    const cells = spec.data?.cells ?? [];
    const cw = 160;
    const gap = 12;
    const w = cells.length * cw + (cells.length - 1) * gap;
    return (
      <svg className={`v-visual v-strip ${className}`.trim()} viewBox={`0 0 ${w} 150`} width="100%" role="img" aria-label={alt}>
        {cells.map((cell, i) => (
          <g key={i} transform={`translate(${i * (cw + gap)} 0)`}>
            <rect x="0" y="0" width={cw} height="120" rx="8" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <Body spec={{ ...cell, size: 'small' }} w={cw} h={120} labels={labels} />
            <Label x={cw / 2} y={140} anchor="middle" size={12}>{clip(cell.title, 20)}</Label>
          </g>
        ))}
      </svg>
    );
  }
  const [w, h] = BOX[spec.size === 'small' ? 'small' : 'large'];
  return (
    <svg className={`v-visual v-${spec.visual.replace('.', '-')} ${className}`.trim()} viewBox={`0 0 ${w} ${h}`} width="100%" role="img" aria-label={alt}>
      <Body spec={spec} w={w} h={h} labels={labels} />
    </svg>
  );
}

/*
 * Illustrated miniature "where you are in the product" diagrams, one per
 * onboarding step. Shared by the Admin Setup tab (packages/admin-ui) and the
 * Client Portal Onboarding Guide (src/components/portal), so everything here is
 * token-driven and works on both surfaces, in light and dark.
 *
 * Geometry contract — viewBox 0 0 600 280, identical for all 11 diagrams:
 *   frame     x 10‥590 · y 10‥270 · r 10 · 36px title bar, content starts 58
 *   content   x 26‥574 · bottom edge 258 — cards never leave this band
 *   cards     r 10 · 16px inner padding · 6px inner controls
 *   type      14 diagram title · 13 card title · 12 body · 11 caption (never < 11)
 *   badges    r 13, riding the card's top edge: centred on the top edge for
 *             3-up rows, on the top-right corner otherwise, so no line of text
 *             ever has to stop short of one except the card title, which is
 *             indented below the corner disc.
 *   hierarchy  titles use --ui-ink; secondary copy is that same ink at 0.72.
 *             The portal has no --ui-ink-2, and ink-2 faded to 0.72 measures
 *             3.4:1 on bone, so the opacity alone does the receding (6.9:1 on
 *             bone, ~8:1 on the dark surface).
 *   greens    OK strokes/fills for shapes, OK_INK for text: --ui-ok alone is
 *             ~3:1 on light surfaces and unreadable at 11px. Text on a filled
 *             green/orange control uses ON_ACCENT over a darkened mix, which
 *             also flips correctly in dark mode.
 *   names     every project name goes through fit(), a width budget in px, so
 *             a wide 20-character name truncates instead of crossing an edge.
 */

const ACCENT = 'var(--ui-accent, var(--orange))';
/* Filled controls: mixed toward ink, so ON_ACCENT (the surface token) keeps
   contrast in both themes instead of white-on-orange at 2.9:1. */
const ACCENT_FILL = 'color-mix(in srgb, var(--ui-accent, var(--orange)) 78%, var(--ui-ink, var(--ink)))';
const ON_ACCENT = 'var(--ui-bg, var(--bone))';
const OK = 'var(--ui-ok, var(--cp-ok))';
const OK_FILL = 'color-mix(in srgb, var(--ui-ok, var(--cp-ok)) 78%, var(--ui-ink, var(--ink)))';
const OK_INK = 'color-mix(in srgb, var(--ui-ok, var(--cp-ok)) 62%, var(--ui-ink, var(--ink)))';
const WARN = 'var(--ui-warn, var(--orange))';
const BAD = 'var(--ui-bad, var(--cp-bad))';
const SURFACE = 'var(--ui-bg, var(--cp-card-solid))';
const PANEL = 'var(--ui-bg-subtle, var(--cp-hover))';
const BORDER = 'var(--ui-border-strong, var(--rule-strong))';
const INK = 'var(--ui-ink, var(--ink))';
const MUTED = 'var(--ui-ink, var(--ink))';
const SANS = 'system-ui, sans-serif';
const MONO = 'ui-monospace, SFMono-Regular, monospace';

/* ——— width-aware text fitting ————————————————————————————————
   Character budgets drift with the glyph: 20 "W"s are twice as wide as 20
   "i"s, so clipping by length is what lets a real name cross a card edge.
   These advances approximate SF Pro / Segoe UI closely; the audit harness
   measures the rendered bbox and confirms every slot with ≥12px of slack. */
const ADVANCE = { space: 0.205, narrow: 0.26, lower: 0.52, upper: 0.66, digit: 0.6, other: 0.75 };
const NARROW = new Set([...'iljtfrI.,:;!|’\'`()[]']);
const SOLO = { W: 0.95, M: 0.87, '@': 0.9, m: 0.82, w: 0.74 };

function advance(ch) {
  if (SOLO[ch]) return SOLO[ch];
  if (ch === ' ') return ADVANCE.space;
  if (NARROW.has(ch)) return ADVANCE.narrow;
  if (ch >= '0' && ch <= '9') return ADVANCE.digit;
  if (ch >= 'A' && ch <= 'Z') return ADVANCE.upper;
  if (ch >= 'a' && ch <= 'z') return ADVANCE.lower;
  return ADVANCE.other;
}

/** Width in px at `size`; monospace is a fixed 0.602em. Never under-estimates. */
function textWidth(text, size, mono) {
  if (mono) return [...text].length * size * 0.602;
  let em = 0;
  for (const ch of text) em += advance(ch);
  return em * size;
}

/** Trim `text` to `maxPx` in the given font, appending an ellipsis if cut. */
function fit(text, maxPx, size, mono = false) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  if (textWidth(raw, size, mono) * 1.1 <= maxPx) return raw;
  let out = '';
  for (const ch of raw) {
    if (textWidth(`${out}${ch}…`, size, mono) * 1.1 > maxPx) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

/** Text with the shared type roles. `muted` is always the 72% secondary. */
function T({ x, y, size = 11, weight, fill = INK, muted = false, anchor, mono = false, children }) {
  return (
    <text
      x={x}
      y={y}
      fill={muted ? MUTED : fill}
      opacity={muted ? '0.72' : undefined}
      fontSize={size}
      fontWeight={weight}
      textAnchor={anchor}
      fontFamily={mono ? MONO : SANS}
    >
      {children}
    </text>
  );
}

/** Numbered step marker riding the card's top edge. */
function Badge({ x, y, n }) {
  return (
    <g>
      <circle cx={x} cy={y} r="13" fill={ACCENT_FILL} />
      <text x={x} y={y + 4.3} textAnchor="middle" fill={ON_ACCENT} fontSize="12" fontWeight="700" fontFamily={SANS}>
        {n}
      </text>
    </g>
  );
}

/** Finished-state disc: the tick always contrasts with the disc in both themes. */
function Check({ x, y, r = 9, tone = OK_INK }) {
  return (
    <g>
      <circle cx={x} cy={y} r={r} fill={tone} />
      <path
        d={`M ${x - r * 0.36} ${y + 0.6} L ${x - r * 0.06} ${y + r * 0.38} L ${x + r * 0.44} ${y - r * 0.32}`}
        fill="none"
        stroke={ON_ACCENT}
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </g>
  );
}

/**
 * A card with 16px inner padding. `badge` sits on the top edge: centred when
 * `badgeAt="top"`, on the top-right corner otherwise (never over the title,
 * which starts at y+32 and only runs to x+w-40 while a corner badge is set).
 */
function Card({ x, y, w, h, tone = BORDER, fill = PANEL, fillOpacity, stroke = 1.2, dash = false, badge, badgeAt = 'corner', children }) {
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx="10" fill={fill} fillOpacity={fillOpacity} stroke={tone} strokeWidth={stroke} strokeDasharray={dash ? '5 3' : undefined} />
      {children}
      {badge != null ? <Badge x={badgeAt === 'top' ? x + w / 2 : x + w - 4} y={badgeAt === 'top' ? y : y - 4} n={badge} /> : null}
    </g>
  );
}

/** Horizontal flow arrow whose head ends exactly at `to`. */
function Arrow({ from, to, y, tone = ACCENT }) {
  const head = 8;
  return (
    <g>
      <line x1={from} y1={y} x2={to - head} y2={y} stroke={tone} strokeWidth="2.2" strokeLinecap="round" />
      <polygon points={`${to - head},${y - 5} ${to},${y} ${to - head},${y + 5}`} fill={tone} />
    </g>
  );
}

/** Small chevron for the 22px gap between 3-up cards. */
function Chevron({ x, y, tone = ACCENT }) {
  return (
    <path
      d={`M ${x} ${y - 6} L ${x + 7} ${y} L ${x} ${y + 6}`}
      fill="none"
      stroke={tone}
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

/** The browser chrome shared by every diagram. */
function BrowserFrame({ url, children }) {
  return (
    <g>
      <rect x="13" y="14" width="580" height="260" rx="10" fill={BORDER} opacity="0.3" />
      <rect x="10" y="10" width="580" height="260" rx="10" fill={SURFACE} stroke={BORDER} strokeWidth="1.2" />
      <path d="M 10 20 A 10 10 0 0 1 20 10 H 580 A 10 10 0 0 1 590 20 V 46 H 10 Z" fill={PANEL} />
      <line x1="10" y1="46" x2="590" y2="46" stroke={BORDER} strokeWidth="1" />
      <circle cx="30" cy="28" r="4.5" fill={BAD} opacity="0.7" />
      <circle cx="46" cy="28" r="4.5" fill={WARN} opacity="0.7" />
      <circle cx="62" cy="28" r="4.5" fill={OK} opacity="0.7" />
      <rect x="84" y="17" width="430" height="22" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
      <g opacity="0.55" stroke={MUTED} strokeWidth="1.1" fill="none">
        <path d="M 95.5 25.6 v-1.7 a 2.4 2.4 0 0 1 4.8 0 v1.7" />
        <rect x="94.5" y="25.1" width="6.8" height="5.6" rx="1.2" fill={MUTED} stroke="none" />
      </g>
      <T x={108} y={32} mono muted>{fit(url, 384, 11, true)}</T>
      <g fill={MUTED} opacity="0.45">
        <circle cx="559" cy="28" r="1.5" />
        <circle cx="565" cy="28" r="1.5" />
        <circle cx="571" cy="28" r="1.5" />
      </g>
      {children}
    </g>
  );
}

/**
 * Every diagram's accessible name, so the SVG says in words what it draws.
 * An unknown step reads as the choice of project type.
 */
const LABEL_BY_VISUAL = {
  'app-store-connect': 'Visual guide: App Store Connect API Individual Key vs Team Key and .p8 file drop',
  'xcode-cloud': 'Visual guide: Enable Xcode Cloud once and let PTech create your TestFlight workflow',
  'github': 'Visual guide: Install the PTech GitHub App on just this repository',
  'cloudflare': 'Visual guide: Adopt an existing Cloudflare Pages or Workers site via OAuth',
  'github-actions': 'Visual guide: Automated GitHub Actions build pipeline',
  'eas': 'Visual guide: Expo EAS cloud builds for iOS and Android',
  'google-play': 'Visual guide: Google Cloud service account JSON and Play Console invite',
  'shopify': 'Visual guide: Create a Shopify custom app and copy the Admin API token',
  'owner': 'Visual guide: Assign the project owner so their OAuth connections carry the project',
  'ready': 'Visual guide: Project fully onboarded and ready for changes',
  'solutions': 'Visual guide: Choose your project type to load the tailored onboarding steps',
};

/** One diagram per onboarding step; an unknown step shows the project-type choice. */
function onboardingContent(visual, name) {
  let content = null;

  switch (visual) {
    case 'app-store-connect':
      content = (
        <BrowserFrame url="appstoreconnect.apple.com/access/integrations/api">
          <T x={26} y={70} muted>Users and Access › Integrations › App Store Connect API</T>

          <Card x={26} y={92} w={284} h={146} tone={ACCENT} stroke={1.5} badge="1">
            <T x={42} y={116} size={14} weight={700}>Generate API Key</T>
            <rect x="42" y="124" width="88" height="28" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={86} y={143} size={12} anchor="middle" muted>Team Keys</T>
            <rect x="130" y="124" width="164" height="28" rx="6" fill={ACCENT} fillOpacity="0.14" stroke={ACCENT} strokeWidth="1.4" />
            <T x={212} y={143} size={12} weight={700} anchor="middle">Individual Keys (1 app)</T>
            <T x={42} y={172} muted>{`Scoped to ${fit(name, 118, 11)} · App Manager`}</T>
            <rect x="42" y="180" width="252" height="26" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={52} y={198} mono>AuthKey_WL2X.p8</T>
            <T x={42} y={226} muted>Download once — keep it safe</T>
          </Card>

          <path d="M 310 208 C 322 208, 322 172, 336 172" fill="none" stroke={ACCENT} strokeWidth="2.2" strokeDasharray="5 3" />
          <polygon points="336,166 346,172 336,178" fill={ACCENT} />

          <Card x={336} y={92} w={238} h={146} tone={OK} stroke={1.5} dash badge="2">
            <T x={455} y={120} size={14} weight={700} anchor="middle">Drop .p8 here</T>
            <T x={455} y={142} muted anchor="middle">Auto-verified on drop</T>
            <rect x="352" y="152" width="206" height="26" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={455} y={170} mono anchor="middle">AuthKey_WL2X.p8</T>
            <T x={455} y={208} size={12} weight={700} fill={OK_INK} anchor="middle">Key ID: WL2X ✓</T>
          </Card>

          <T x={26} y={252} muted>Leave Issuer ID blank for Individual Keys; add it only for Team Keys.</T>
        </BrowserFrame>
      );
      break;

    case 'xcode-cloud':
      content = (
        <BrowserFrame url="appstoreconnect.apple.com/apps › Xcode Cloud">
          <Card x={26} y={84} w={268} h={164} tone={ACCENT} stroke={1.5} badge="1">
            <T x={42} y={116} size={14} weight={700}>App Store Connect</T>
            <T x={42} y={138} muted>{`Open ${fit(name, 112, 11)} → Xcode Cloud`}</T>
            <rect x="42" y="148" width="236" height="36" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={160} y={171} size={12} weight={600} anchor="middle">Get Started → Grant GitHub</T>
            <rect x="42" y="194" width="236" height="46" rx="6" fill={OK} fillOpacity="0.12" />
            <T x={56} y={213} size={11} weight={600} fill={OK_INK}>✓ 25 free build hrs / month</T>
            <T x={56} y={233} size={11} weight={600} fill={OK_INK}>✓ Apple auto-manages signing</T>
          </Card>

          <Arrow from={294} to={322} y={166} />

          <Card x={322} y={84} w={252} h={164} badge="2">
            <T x={338} y={116} size={14} weight={700}>Back in PTech</T>
            <T x={338} y={138} muted>PTech creates the workflow</T>
            <rect x="338" y="148" width="220" height="36" rx="6" fill={ACCENT_FILL} />
            <T x={448} y={171} size={12} weight={700} fill={ON_ACCENT} anchor="middle">Create TestFlight workflow</T>
            <T x={338} y={208} mono>push main → Archive iOS</T>
            <T x={338} y={234} size={12} weight={700} fill={OK_INK}>→ TestFlight build ready ✓</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'github':
      content = (
        <BrowserFrame url="github.com/apps/malipetek-dev/installations/new">
          <T x={26} y={76} size={14} weight={700}>Install PTech GitHub App</T>
          <T x={26} y={98} muted>Scoped OAuth access — revoke anytime.</T>

          <Card x={26} y={112} w={336} h={136} badge="1">
            <T x={42} y={138} muted>Repository access</T>
            <rect x="42" y="148" width="304" height="34" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <circle cx="60" cy="165" r="5.5" fill="none" stroke={MUTED} strokeWidth="1.4" />
            <T x={78} y={170} size={12}>All repositories</T>

            <rect x="42" y="188" width="304" height="52" rx="8" fill={ACCENT} fillOpacity="0.1" stroke={ACCENT} strokeWidth="1.4" />
            <circle cx="60" cy="214" r="5.5" fill={ACCENT} />
            <circle cx="60" cy="214" r="2" fill={SURFACE} />
            <T x={78} y={208} size={12} weight={700}>Only select repositories</T>
            <rect x="78" y="216" width="238" height="20" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={88} y={230} mono fill={OK_INK}>{`${fit(name, 186, 11, true)} ✓`}</T>
          </Card>

          <Card x={380} y={112} w={194} h={136} badge="2">
            <T x={396} y={144} size={13} weight={700}>Approve access</T>
            <T x={396} y={166} muted>Scoped to this repo</T>
            <rect x="396" y="176" width="162" height="38" rx="6" fill={OK_FILL} />
            <T x={477} y={201} size={12} weight={700} fill={ON_ACCENT} anchor="middle">Install &amp; Authorize</T>
            <T x={396} y={234} muted>You stay in control</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'cloudflare':
      content = (
        <BrowserFrame url="dash.cloudflare.com/oauth2/auth · Ptech Solutions">
          <Card x={26} y={84} w={268} h={164} tone={ACCENT} stroke={1.5} badge="1">
            <T x={42} y={116} size={13} weight={700}>Ptech Solutions OAuth</T>
            <T x={42} y={138} muted>Adopts your existing Pages &amp;</T>
            <T x={42} y={156} muted>Workers project automatically.</T>
            <rect x="42" y="174" width="236" height="38" rx="6" fill={ACCENT_FILL} />
            <T x={160} y={198} size={12} weight={700} fill={ON_ACCENT} anchor="middle">Allow access</T>
          </Card>

          <Arrow from={294} to={322} y={166} tone={OK} />

          <Card x={322} y={84} w={252} h={164} tone={OK} stroke={1.4} badge="2">
            <T x={338} y={116} size={13} weight={700} fill={OK_INK}>Safe preview workflow ✓</T>
            <rect x="338" y="130" width="220" height="32" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={352} y={151} mono>preview branch → review</T>
            <rect x="338" y="170" width="220" height="32" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={352} y={191} mono fill={OK_INK}>you approve → live site</T>
            <T x={338} y={226} muted>Live site stays untouched first.</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'github-actions':
    case 'eas':
      content = (
        <BrowserFrame url={visual === 'eas' ? 'expo.dev/settings/access-tokens' : 'github.com › .github/workflows/ci-release.yml'}>
          <T x={26} y={76} size={14} weight={700}>Automatic build pipeline</T>
          <T x={574} y={76} anchor="end" muted>Runs on every push</T>

          {[
            { x: 26, n: '1', title: 'Code push / PR', sub: fit(name, 132, 11) },
            { x: 216, n: '2', title: visual === 'eas' ? 'Expo EAS Cloud' : 'GitHub Actions', sub: 'Builds & tests' },
            { x: 406, n: '3', title: 'Test build ready', sub: 'TestFlight / Play ✓', good: true },
          ].map((box) => (
            <g key={box.n}>
              <Card x={box.x} y={104} w={168} h={100} badgeAt="top" badge={box.n} tone={box.good ? OK : box.n === '2' ? ACCENT : BORDER} stroke={box.good || box.n === '2' ? 1.5 : 1.1}>
                <T x={box.x + 16} y={140} size={13} weight={700}>{box.title}</T>
                <T x={box.x + 16} y={164} muted={!box.good} fill={OK_INK}>{box.sub}</T>
              </Card>
              {box.n !== '3' ? <Chevron x={box.x + 174} y={154} /> : null}
            </g>
          ))}

          <T x={26} y={232} muted>TestFlight and Play Console update from the same workflow.</T>
        </BrowserFrame>
      );
      break;

    case 'google-play':
      content = (
        <BrowserFrame url="play.google.com/console › Users and permissions">
          <Card x={26} y={98} w={176} h={144} badgeAt="top" badge="1">
            <T x={42} y={132} size={13} weight={700}>Google Cloud</T>
            <T x={42} y={156} muted>Create a service</T>
            <T x={42} y={174} muted>account &amp; key</T>
            <rect x="42" y="186" width="144" height="30" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <circle cx="56" cy="201" r="3" fill={ACCENT} />
            <T x={66} y={205} mono>key.json</T>
          </Card>

          <Card x={212} y={98} w={176} h={144} badgeAt="top" badge="2">
            <T x={228} y={132} size={13} weight={700}>Play Console</T>
            <T x={228} y={156} muted>Invite the service</T>
            <T x={228} y={174} muted>{`email to ${fit(name, 74, 11)}`}</T>
            <rect x="228" y="186" width="144" height="30" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <circle cx="242" cy="201" r="3" fill={ACCENT} />
            <T x={252} y={205} mono>service account</T>
          </Card>

          <Card x={398} y={98} w={176} h={144} tone={OK} stroke={1.5} badgeAt="top" badge="3">
            <T x={414} y={132} size={13} weight={700} fill={OK_INK}>Drop .json</T>
            <T x={414} y={156} muted>Encrypted at rest</T>
            <T x={414} y={174} muted>verified instantly ✓</T>
            <rect x="414" y="186" width="144" height="30" rx="6" fill={OK} fillOpacity="0.1" stroke={OK} strokeWidth="1.2" strokeDasharray="5 3" />
            <T x={486} y={205} size={11} weight={600} fill={OK_INK} anchor="middle">Browse files</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'shopify':
      content = (
        <BrowserFrame url="admin.shopify.com › Settings › Apps › Develop apps">
          <Card x={26} y={84} w={256} h={156} tone={ACCENT} stroke={1.5} badge="1">
            <T x={42} y={118} size={13} weight={700}>Custom App Scopes</T>
            <T x={42} y={146} size={11} weight={600} fill={OK_INK}>✓ Themes (read &amp; write)</T>
            <T x={42} y={168} size={11} weight={600} fill={OK_INK}>✓ Products (read &amp; write)</T>
            <line x1="42" y1="182" x2="266" y2="182" stroke={BORDER} strokeWidth="1" />
            <T x={42} y={204} muted>Admin API access</T>
            <T x={42} y={226} mono>store.myshopify.com</T>
          </Card>

          <Card x={310} y={84} w={264} h={156} tone={OK} stroke={1.4} badge="2">
            <T x={326} y={118} size={13} weight={700}>Install &amp; paste token</T>
            <rect x="326" y="134" width="232" height="34" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={340} y={156} mono>shpat_••••••••••••••</T>
            <T x={326} y={200} size={12} weight={700} fill={OK_INK}>Verified against store ✓</T>
            <T x={326} y={226} muted>Used for publish previews</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'owner':
      content = (
        <BrowserFrame url="ptechsolutions.net/portal/admin › Setup › People">
          <Card x={26} y={84} w={236} h={154} tone={ACCENT} stroke={1.6} badge="1">
            <T x={42} y={116} size={13} weight={700}>Client Account</T>
            <T x={42} y={138} muted>Select the account owner</T>
            <rect x="42" y="150" width="204" height="36" rx="6" fill={ACCENT_FILL} />
            <T x={144} y={174} size={12} weight={700} fill={ON_ACCENT} anchor="middle">Make owner</T>
            <T x={42} y={214} muted>OAuth follows this person</T>
          </Card>

          <Arrow from={262} to={288} y={161} tone={OK} />

          <Card x={288} y={84} w={286} h={154} tone={OK} stroke={1.4} badge="2">
            <T x={304} y={116} size={13} weight={700} fill={OK_INK}>Owner’s OAuth Keys ✓</T>
            <T x={304} y={146} size={12} weight={700} fill={OK_INK}>✓</T>
            <T x={318} y={146} size={12}>GitHub App repositories</T>
            <T x={304} y={168} size={12} weight={700} fill={OK_INK}>✓</T>
            <T x={318} y={168} size={12}>Cloudflare hosting</T>
            <T x={304} y={190} size={12} weight={700} fill={OK_INK}>✓</T>
            <T x={318} y={190} size={12}>App Store Connect</T>
            <T x={304} y={216} muted>Never mixes client accounts</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'ready':
      content = (
        <BrowserFrame url={`ptechsolutions.net/portal · ${name}`}>
          <Check x={36} y={74} />
          <T x={54} y={79} size={14} weight={700}>Project ready</T>
          <T x={574} y={79} anchor="end" muted>All four stages connected</T>

          {[
            { x: 28, title: 'Code', sub: 'GitHub ✓' },
            { x: 168, title: 'Accounts', sub: 'Verified ✓' },
            { x: 308, title: 'Builds', sub: 'Preview ✓' },
            { x: 448, title: 'Release', sub: 'You approve ✓' },
          ].map((node, i) => (
            <g key={node.title}>
              <Card x={node.x} y={104} w={124} h={96} tone={OK} stroke={1.4} fill={OK} fillOpacity="0.09">
                <T x={node.x + 62} y={144} size={13} weight={700} anchor="middle">{node.title}</T>
                <T x={node.x + 62} y={170} size={12} weight={600} fill={OK_INK} anchor="middle">{node.sub}</T>
              </Card>
              {i < 3 ? <Chevron x={node.x + 128} y={152} tone={OK} /> : null}
            </g>
          ))}

          <rect x="26" y="214" width="548" height="36" rx="6" fill={OK} fillOpacity="0.1" stroke={OK} strokeWidth="1.2" />
          <T x={300} y={237} size={12} weight={700} fill={OK_INK} anchor="middle">Preview first — you approve every release.</T>
        </BrowserFrame>
      );
      break;

    case 'solutions':
    default:
      content = (
        <BrowserFrame url={`ptechsolutions.net · ${name}`}>
          <T x={26} y={78} size={14} weight={700}>Choose a project type</T>
          <T x={574} y={78} anchor="end" muted>You can add more later</T>

          {[
            { x: 26, y: 90, title: 'Website', sub: 'GitHub + Cloudflare' },
            { x: 214, y: 90, title: 'iOS app', sub: 'ASC + Xcode Cloud', on: true },
            { x: 402, y: 90, title: 'Shopify', sub: 'Admin API + Preview' },
            { x: 26, y: 176, title: 'Android', sub: 'Play Console + CI' },
            { x: 214, y: 176, title: 'Cross-platform', sub: 'Expo EAS + Stores' },
            { x: 402, y: 176, title: 'Cloud / Server', sub: 'AWS · GCP · Docker' },
          ].map((card) => (
            <g key={card.title}>
              <Card
                x={card.x}
                y={card.y}
                w={172}
                h={74}
                tone={card.on ? ACCENT : BORDER}
                stroke={card.on ? 1.6 : 1.1}
                fill={card.on ? ACCENT : PANEL}
                fillOpacity={card.on ? 0.07 : undefined}
              >
                <T x={card.x + 16} y={card.y + 32} size={13} weight={700}>{card.title}</T>
                <T x={card.x + 16} y={card.y + 54} muted>{card.sub}</T>
                {card.on ? <Check x={card.x + 150} y={card.y + 18} tone={ACCENT_FILL} /> : null}
              </Card>
            </g>
          ))}
        </BrowserFrame>
      );
      break;
  }

  return content;
}

export function OnboardingVisual({ visual, projectName = 'Your project' }) {
  const name = fit(String(projectName || '').trim() || 'Your project', 400, 12);
  const key = Object.hasOwn(LABEL_BY_VISUAL, visual) ? visual : 'solutions';
  return (
    <svg viewBox="0 0 600 280" role="img" aria-label={LABEL_BY_VISUAL[key]} className="aw-onb__svg">
      {onboardingContent(key, name)}
    </svg>
  );
}

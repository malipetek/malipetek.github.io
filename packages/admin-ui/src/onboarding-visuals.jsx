/*
 * Illustrated miniature UI diagrams for each onboarding step.
 * Shared by both the Admin Setup tab and the Client Portal Onboarding Guide.
 *
 * Pure SVG built from CSS theme tokens only (--ui-* with Client Portal
 * fallbacks), on a 600×280 canvas. Every diagram follows the same frame:
 * 28px side padding, a 10px card radius (6px inner controls), step badges on
 * the card's top-right corner, and secondary labels at 72% opacity so the
 * hierarchy holds in Admin and Portal, light and dark. Type stays at or above
 * the 11px floor, and every project name is clipped to its slot so a long
 * name can never cross a card edge.
 */

const ACCENT = 'var(--ui-accent, var(--orange))';
const ON_ACCENT = 'var(--ui-bg, var(--bone))';
const OK = 'var(--ui-ok, var(--cp-ok))';
const WARN = 'var(--ui-warn, var(--orange))';
const BAD = 'var(--ui-bad, var(--cp-bad))';
const SURFACE = 'var(--ui-bg, var(--cp-card-solid))';
const PANEL = 'var(--ui-bg-subtle, var(--cp-hover))';
const BORDER = 'var(--ui-border-strong, var(--rule-strong))';
const INK = 'var(--ui-ink, var(--ink))';
const MUTED = 'var(--ui-ink-2, var(--ink))';
const SANS = 'system-ui, sans-serif';
const MONO = 'ui-monospace, SFMono-Regular, monospace';

/** Clip a string to a character budget, with an ellipsis when it is cut. */
function clip(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

/** One line of text. `muted` is always 72% so the fallback (portal ink) recedes. */
function T({ x, y, size = 11, weight, tone = INK, muted = false, anchor, mono = false, children }) {
  return (
    <text
      x={x}
      y={y}
      fill={muted ? MUTED : tone}
      opacity={muted ? 0.72 : undefined}
      fontSize={size}
      fontWeight={weight}
      textAnchor={anchor}
      fontFamily={mono ? MONO : SANS}
    >
      {children}
    </text>
  );
}

/** Numbered step marker, sitting on the card's top-right corner. */
function Badge({ x, y, n }) {
  return (
    <g>
      <circle cx={x} cy={y} r="13" fill={ACCENT} />
      <text x={x} y={y + 4.2} textAnchor="middle" fill={ON_ACCENT} fontSize="12" fontWeight="700" fontFamily={SANS}>
        {n}
      </text>
    </g>
  );
}

/** Green success disc used for a finished state or a selected option. */
function Check({ x, y, r = 8.5, tone = OK }) {
  return (
    <g>
      <circle cx={x} cy={y} r={r} fill={tone} />
      <path
        d={`M ${x - r * 0.38} ${y + 0.4} L ${x - r * 0.08} ${y + r * 0.36} L ${x + r * 0.42} ${y - r * 0.34}`}
        fill="none"
        stroke={ON_ACCENT}
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </g>
  );
}

/** Panel with a soft offset base for depth. Content is positioned by the caller. */
function Card({ x, y, w, h, tone = BORDER, stroke = 1.2, fill = PANEL, fillOpacity, rx = 10, dash = false, badge, shadow = true, children }) {
  return (
    <g>
      {shadow ? <rect x={x + 1} y={y + 2.5} width={w} height={h} rx={rx} fill={BORDER} opacity="0.32" /> : null}
      <rect
        x={x}
        y={y}
        width={w}
        height={h}
        rx={rx}
        fill={fill}
        fillOpacity={fillOpacity}
        stroke={tone}
        strokeWidth={stroke}
        strokeDasharray={dash ? '5 3' : undefined}
      />
      {badge != null ? <Badge x={x + w - 3} y={y + 3} n={badge} /> : null}
      {children}
    </g>
  );
}

/** Horizontal flow arrow: a stem plus a solid head. */
function Arrow({ from, to, y, tone = ACCENT, dash = false }) {
  const head = 8;
  return (
    <g>
      <line
        x1={from}
        y1={y}
        x2={to - head}
        y2={y}
        stroke={tone}
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeDasharray={dash ? '5 3' : undefined}
      />
      <polygon points={`${to - head},${y - 5} ${to},${y} ${to - head},${y + 5}`} fill={tone} />
    </g>
  );
}

/** The browser chrome shared by every diagram. */
function BrowserFrame({ url, children }) {
  return (
    <g>
      <rect x="13" y="14" width="580" height="260" rx="12" fill={BORDER} opacity="0.3" />
      <rect x="10" y="10" width="580" height="260" rx="12" fill={SURFACE} stroke={BORDER} strokeWidth="1.2" />
      <path d="M 10 22 A 12 12 0 0 1 22 10 H 578 A 12 12 0 0 1 590 22 V 46 H 10 Z" fill={PANEL} />
      <line x1="10" y1="46" x2="590" y2="46" stroke={BORDER} strokeWidth="1" />
      <circle cx="30" cy="28" r="4.5" fill={BAD} opacity="0.7" />
      <circle cx="46" cy="28" r="4.5" fill={WARN} opacity="0.7" />
      <circle cx="62" cy="28" r="4.5" fill={OK} opacity="0.7" />
      <rect x="84" y="17" width="430" height="22" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
      <g opacity="0.55" stroke={MUTED} strokeWidth="1.1" fill="none">
        <path d="M 95.5 25.6 v-1.7 a 2.4 2.4 0 0 1 4.8 0 v1.7" />
        <rect x="94.5" y="25.1" width="6.8" height="5.6" rx="1.2" fill={MUTED} stroke="none" />
      </g>
      <T x={108} y={32} mono muted>{clip(url, 58)}</T>
      <g fill={MUTED} opacity="0.45">
        <circle cx="559" cy="28" r="1.5" />
        <circle cx="565" cy="28" r="1.5" />
        <circle cx="571" cy="28" r="1.5" />
      </g>
      {children}
    </g>
  );
}

export function OnboardingVisual({ visual, projectName = 'Your project' }) {
  const safeName = clip(String(projectName || '').trim() || 'Your project', 20);
  let label = 'Onboarding step illustration';
  let content = null;

  switch (visual) {
    case 'app-store-connect':
      label = 'Visual guide: App Store Connect API Individual Key vs Team Key and .p8 file drop';
      content = (
        <BrowserFrame url="appstoreconnect.apple.com/access/integrations/api">
          <T x={28} y={70} muted>Users and Access  ›  Integrations  ›  App Store Connect API</T>

          <rect x="28" y="82" width="104" height="32" rx="6" fill={PANEL} stroke={BORDER} strokeWidth="1" />
          <T x={80} y={102} size={12} anchor="middle" muted>Team Keys</T>
          <rect x="140" y="82" width="196" height="32" rx="6" fill={ACCENT} fillOpacity="0.14" stroke={ACCENT} strokeWidth="1.4" />
          <T x={238} y={102} size={12} weight={700} anchor="middle">Individual Keys (1 app)</T>

          <Card x={28} y={126} w={284} h={114} tone={ACCENT} stroke={1.5} badge={1}>
            <T x={44} y={152} size={14} weight={700}>Generate API Key</T>
            <T x={44} y={172} muted>{`Scoped to ${clip(safeName, 12)} · App Manager`}</T>
            <rect x="44" y="181" width="180" height="26" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={54} y={198} size={11} mono>AuthKey_WL2X.p8</T>
            <T x={44} y={228} muted>Download once — keep it safe</T>
          </Card>

          <path d="M 318 198 C 338 198, 338 170, 352 170" fill="none" stroke={ACCENT} strokeWidth="2.2" strokeDasharray="5 3" />
          <polygon points="352,164 362,170 352,176" fill={ACCENT} />

          <Card x={364} y={126} w={208} h={114} tone={OK} stroke={1.5} dash badge={2} shadow={false}>
            <T x={468} y={152} size={13} weight={700} anchor="middle">Drop .p8 here</T>
            <T x={468} y={170} muted anchor="middle">Auto-verified on drop</T>
            <rect x="384" y="180" width="168" height="28" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={468} y={198} size={11} mono anchor="middle">AuthKey_WL2X.p8</T>
            <T x={468} y={230} size={11} weight={700} tone={OK} anchor="middle">Key ID: WL2X ✓</T>
          </Card>

          <T x={28} y={254} muted>Leave Issuer ID blank for Individual Keys; add it only for Team Keys.</T>
        </BrowserFrame>
      );
      break;

    case 'xcode-cloud':
      label = 'Visual guide: Enable Xcode Cloud once and let PTech create your TestFlight workflow';
      content = (
        <BrowserFrame url="appstoreconnect.apple.com/apps › Xcode Cloud">
          <Card x={28} y={80} w={256} h={164} tone={ACCENT} stroke={1.5} badge={1}>
            <T x={44} y={114} size={14} weight={700}>App Store Connect</T>
            <T x={44} y={136} muted>{`Open ${clip(safeName, 12)} → Xcode Cloud`}</T>
            <rect x="44" y="148" width="224" height="36" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={156} y={171} size={12} weight={600} anchor="middle">Get Started → Grant GitHub</T>
            <rect x="44" y="194" width="224" height="38" rx="6" fill={OK} fillOpacity="0.12" />
            <T x={58} y={208} size={11} weight={600} tone={OK}>✓ 25 free build hrs / month</T>
            <T x={58} y={222} size={11} weight={600} tone={OK}>✓ Apple auto-manages signing</T>
          </Card>

          <Arrow from={288} to={308} y={166} />

          <Card x={312} y={80} w={260} h={164} badge={2}>
            <T x={328} y={114} size={14} weight={700}>Back in PTech</T>
            <T x={328} y={136} muted>PTech creates the workflow</T>
            <rect x="328" y="148" width="228" height="36" rx="6" fill={ACCENT} />
            <T x={442} y={171} size={12} weight={700} tone={ON_ACCENT} anchor="middle">Create TestFlight workflow</T>
            <T x={328} y={200} size={11} mono>push main → Archive iOS</T>
            <T x={328} y={226} size={12} weight={700} tone={OK}>→ TestFlight build ready ✓</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'github':
      label = 'Visual guide: Install the PTech GitHub App on just this repository';
      content = (
        <BrowserFrame url="github.com/apps/malipetek-dev/installations/new">
          <T x={28} y={76} size={14} weight={700}>Install PTech GitHub App</T>
          <T x={28} y={96} muted>Scoped OAuth access — revoke anytime, no personal tokens.</T>

          <rect x="28" y="106" width="320" height="34" rx="6" fill={PANEL} stroke={BORDER} strokeWidth="1" />
          <circle cx="46" cy="123" r="5.5" fill="none" stroke={MUTED} strokeWidth="1.4" />
          <T x={62} y={128} size={12}>All repositories</T>

          <Card x={28} y={150} w={320} h={94} tone={ACCENT} stroke={1.6} badge={1}>
            <circle cx="46" cy="172" r="5.5" fill={ACCENT} />
            <T x={62} y={177} size={12} weight={700}>Only select repositories</T>
            <rect x="62" y="188" width="200" height="26" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={74} y={205} size={11} mono tone={OK}>{`${safeName} ✓`}</T>
          </Card>

          <Card x={376} y={106} w={196} h={138} badge={2}>
            <T x={392} y={142} size={13} weight={700}>Approve access</T>
            <T x={392} y={164} muted>Scoped to this repo</T>
            <rect x="392" y="178" width="164" height="38" rx="8" fill={OK} />
            <T x={474} y={203} size={12} weight={700} tone={ON_ACCENT} anchor="middle">Install &amp; Authorize</T>
            <T x={392} y={232} muted>You stay in control</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'cloudflare':
      label = 'Visual guide: Adopt an existing Cloudflare Pages or Workers site via OAuth';
      content = (
        <BrowserFrame url="dash.cloudflare.com/oauth2/auth · Ptech Solutions">
          <Card x={28} y={80} w={244} h={164} tone={ACCENT} stroke={1.5} badge={1}>
            <T x={44} y={116} size={14} weight={700}>Ptech Solutions OAuth</T>
            <T x={44} y={142} muted>Adopts your existing Pages &amp;</T>
            <T x={44} y={160} muted>Workers project automatically.</T>
            <rect x="44" y="180" width="212" height="38" rx="6" fill={ACCENT} />
            <T x={150} y={204} size={12} weight={700} tone={ON_ACCENT} anchor="middle">Allow access</T>
          </Card>

          <Arrow from={280} to={308} y={162} tone={OK} />

          <Card x={320} y={80} w={252} h={164} tone={OK} stroke={1.4} badge={2}>
            <T x={336} y={116} size={13} weight={700} tone={OK}>Safe preview workflow ✓</T>
            <rect x="336" y="138" width="220" height="32" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={348} y={159} size={11} mono>preview branch → review</T>
            <rect x="336" y="176" width="220" height="32" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={348} y={197} size={11} mono tone={OK}>you approve → live site</T>
            <T x={336} y={232} muted>Live site stays untouched first.</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'github-actions':
    case 'eas':
      label = visual === 'eas' ? 'Visual guide: Expo EAS cloud builds for iOS and Android' : 'Visual guide: Automated GitHub Actions build pipeline';
      content = (
        <BrowserFrame url={visual === 'eas' ? 'expo.dev/settings/access-tokens' : 'github.com › .github/workflows/ci-release.yml'}>
          <T x={28} y={76} size={14} weight={700}>Automatic build pipeline</T>
          <T x={572} y={76} size={11} anchor="end" muted>Runs on every push</T>

          {[
            { x: 28, n: '1', title: 'Code push / PR', sub: clip(safeName, 14) },
            { x: 217, n: '2', title: visual === 'eas' ? 'Expo EAS Cloud' : 'GitHub Actions', sub: 'Builds & tests' },
            { x: 406, n: '3', title: 'Test build ready', sub: 'TestFlight / Play ✓', good: true },
          ].map((box) => (
            <g key={box.n}>
              <Card
                x={box.x}
                y={90}
                w={166}
                h={108}
                tone={box.good ? OK : box.n === '2' ? ACCENT : BORDER}
                stroke={box.good || box.n === '2' ? 1.5 : 1.1}
                badge={box.n}
              >
                <T x={box.x + 16} y={136} size={13} weight={700}>{box.title}</T>
                <T x={box.x + 16} y={160} muted={!box.good} tone={OK}>{box.sub}</T>
              </Card>
              {box.n !== '3' ? <Arrow from={box.x + 170} to={box.x + 186} y={152} /> : null}
            </g>
          ))}

          <T x={28} y={232} muted>TestFlight and Play Console update from the same workflow.</T>
        </BrowserFrame>
      );
      break;

    case 'google-play':
      label = 'Visual guide: Google Cloud service account JSON and Play Console invite';
      content = (
        <BrowserFrame url="play.google.com/console › Users and permissions">
          <Card x={28} y={86} w={170} h={158} badge={1}>
            <T x={44} y={122} size={13} weight={700}>Google Cloud</T>
            <T x={44} y={148} muted>Create service</T>
            <T x={44} y={166} muted>account &amp; key</T>
            <rect x="44" y="186" width="138" height="32" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <circle cx="58" cy="202" r="3" fill={ACCENT} />
            <T x={69} y={206} size={11} mono>key.json</T>
          </Card>

          <Card x={215} y={86} w={170} h={158} badge={2}>
            <T x={231} y={122} size={13} weight={700}>Play Console</T>
            <T x={231} y={148} muted>Invite the service</T>
            <T x={231} y={166} muted>account email</T>
            <rect x="231" y="186" width="138" height="32" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <circle cx="245" cy="202" r="3" fill={ACCENT} />
            <T x={256} y={206} size={11} mono>service account</T>
          </Card>

          <Card x={402} y={86} w={170} h={158} tone={OK} stroke={1.5} badge={3}>
            <T x={418} y={122} size={13} weight={700} tone={OK}>Drop .json</T>
            <T x={418} y={148} muted>Encrypted at rest</T>
            <T x={418} y={166} muted>verified instantly</T>
            <rect x="418" y="186" width="138" height="32" rx="5" fill={OK} fillOpacity="0.1" stroke={OK} strokeWidth="1.2" strokeDasharray="5 3" />
            <T x={487} y={206} size={11} weight={600} tone={OK} anchor="middle">Browse files</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'shopify':
      label = 'Visual guide: Create a Shopify custom app and copy the Admin API token';
      content = (
        <BrowserFrame url="admin.shopify.com › Settings › Apps › Develop apps">
          <Card x={28} y={84} w={256} h={156} tone={ACCENT} stroke={1.5} badge={1}>
            <T x={44} y={118} size={13} weight={700}>Custom App Scopes</T>
            <T x={44} y={148} size={11} weight={600} tone={OK}>✓ Themes (read &amp; write)</T>
            <T x={44} y={170} size={11} weight={600} tone={OK}>✓ Products (read &amp; write)</T>
            <line x1="44" y1="186" x2="268" y2="186" stroke={BORDER} strokeWidth="1" />
            <T x={44} y={208} muted>Admin API access</T>
            <T x={44} y={228} size={11} mono>store.myshopify.com</T>
          </Card>

          <Card x={312} y={84} w={260} h={156} tone={OK} stroke={1.4} badge={2}>
            <T x={328} y={118} size={13} weight={700}>Install &amp; paste token</T>
            <rect x="328" y="136" width="228" height="34" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
            <T x={340} y={158} size={11} mono>shpat_••••••••••••••</T>
            <T x={328} y={202} size={12} weight={700} tone={OK}>Verified against store ✓</T>
            <T x={328} y={228} muted>Used for publish previews</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'owner':
      label = 'Visual guide: Assign the project owner so their OAuth connections carry the project';
      content = (
        <BrowserFrame url="ptechsolutions.net/portal/admin › Setup › People">
          <Card x={28} y={84} w={236} h={150} tone={ACCENT} stroke={1.6} badge={1}>
            <T x={44} y={120} size={14} weight={700}>Client Account</T>
            <T x={44} y={144} muted>Select the account owner</T>
            <rect x="44" y="158" width="164" height="36" rx="6" fill={ACCENT} />
            <T x={126} y={182} size={12} weight={700} tone={ON_ACCENT} anchor="middle">Make owner</T>
            <T x={44} y={218} muted>OAuth follows this person</T>
          </Card>

          <Arrow from={272} to={302} y={159} tone={OK} />

          <Card x={308} y={84} w={264} h={150} tone={OK} stroke={1.4}>
            <T x={324} y={120} size={13} weight={700} tone={OK}>Owner’s OAuth Keys ✓</T>
            <T x={328} y={152} size={11} weight={700} tone={OK}>✓</T>
            <T x={340} y={152} size={12}>GitHub App repos</T>
            <T x={328} y={174} size={11} weight={700} tone={OK}>✓</T>
            <T x={340} y={174} size={12}>Cloudflare hosting</T>
            <T x={328} y={196} size={11} weight={700} tone={OK}>✓</T>
            <T x={340} y={196} size={12}>App Store Connect</T>
            <T x={324} y={220} muted>Never mixes client accounts</T>
          </Card>
        </BrowserFrame>
      );
      break;

    case 'ready':
      label = 'Visual guide: Project fully onboarded and ready for changes';
      content = (
        <BrowserFrame url={clip(`ptechsolutions.net/portal · ${safeName}`, 58)}>
          <Check x={35} y={74} r="9" />
          <T x={52} y={79} size={14} weight={700}>Project ready</T>
          <T x={572} y={79} size={11} anchor="end" muted>All four stages connected</T>

          {[
            { x: 28, title: 'Code', sub: 'GitHub ✓' },
            { x: 170, title: 'Accounts', sub: 'Verified ✓' },
            { x: 312, title: 'Builds', sub: 'Preview ✓' },
            { x: 454, title: 'Release', sub: 'You approve ✓' },
          ].map((node, i) => (
            <g key={node.title}>
              <Card x={node.x} y={102} w={118} h={100} tone={OK} stroke={1.4} fill={OK} fillOpacity="0.09" shadow={false}>
                <T x={node.x + 59} y={142} size={13} weight={700} anchor="middle">{node.title}</T>
                <T x={node.x + 59} y={166} size={12} weight={600} tone={OK} anchor="middle">{node.sub}</T>
              </Card>
              {i < 3 ? <Arrow from={node.x + 122} to={node.x + 138} y={152} tone={OK} /> : null}
            </g>
          ))}

          <T x={300} y={236} size={11} anchor="middle" muted>Preview first — you approve every release.</T>
        </BrowserFrame>
      );
      break;

    case 'solutions':
    default:
      label = 'Visual guide: Choose your project type to load the tailored onboarding steps';
      content = (
        <BrowserFrame url={clip(`ptechsolutions.net/portal · ${safeName}`, 58)}>
          <T x={28} y={76} size={14} weight={700}>Choose a project type</T>
          <T x={572} y={76} size={11} anchor="end" muted>You can add more later</T>

          {[
            { x: 28, y: 88, title: 'Website', sub: 'GitHub + Cloudflare' },
            { x: 215, y: 88, title: 'iOS app', sub: 'ASC + Xcode Cloud', on: true },
            { x: 402, y: 88, title: 'Shopify', sub: 'Admin API + Preview' },
            { x: 28, y: 176, title: 'Android', sub: 'Play Console + CI' },
            { x: 215, y: 176, title: 'Cross-platform', sub: 'Expo EAS + Stores' },
            { x: 402, y: 176, title: 'Cloud / Server', sub: 'AWS / GCP / Docker' },
          ].map((card) => (
            <g key={card.title}>
              <Card
                x={card.x}
                y={card.y}
                w={170}
                h={78}
                tone={card.on ? ACCENT : BORDER}
                stroke={card.on ? 1.6 : 1.1}
                fill={card.on ? ACCENT : PANEL}
                fillOpacity={card.on ? 0.07 : undefined}
                shadow={false}
              >
                <T x={card.x + 16} y={card.y + 31} size={13} weight={700}>{card.title}</T>
                <T x={card.x + 16} y={card.y + 53} muted>{card.sub}</T>
              </Card>
              {card.on ? <Check x={card.x + 149} y={card.y + 21} tone={ACCENT} /> : null}
            </g>
          ))}
        </BrowserFrame>
      );
      break;
  }

  return (
    <svg viewBox="0 0 600 280" role="img" aria-label={label} className="aw-onb__svg">
      {content}
    </svg>
  );
}

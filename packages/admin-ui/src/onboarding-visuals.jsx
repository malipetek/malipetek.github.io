/*
 * Illustrated miniature UI diagrams for each onboarding step.
 * Shared by both the Admin Setup tab and the Client Portal Onboarding Guide.
 * Pure SVG using CSS theme tokens (--ui-* with Client Portal fallbacks) and
 * an 11px minimum type floor so every diagram is crisp in light and dark mode.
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

function Badge({ x, y, n }) {
  return (
    <g>
      <circle cx={x} cy={y} r="13" fill={ACCENT} />
      <text x={x} y={y + 4.5} textAnchor="middle" fill={ON_ACCENT} fontSize="12" fontWeight="700" fontFamily="system-ui, sans-serif">
        {n}
      </text>
    </g>
  );
}

function BrowserFrame({ url, children }) {
  return (
    <g>
      <rect x="10" y="10" width="580" height="260" rx="12" fill={SURFACE} stroke={BORDER} strokeWidth="1.4" />
      <rect x="10" y="10" width="580" height="36" rx="12" fill={PANEL} />
      <rect x="10" y="34" width="580" height="12" fill={PANEL} />
      <line x1="10" y1="46" x2="590" y2="46" stroke={BORDER} strokeWidth="1" />
      <circle cx="30" cy="28" r="4.5" fill={BAD} opacity="0.75" />
      <circle cx="46" cy="28" r="4.5" fill={WARN} opacity="0.75" />
      <circle cx="62" cy="28" r="4.5" fill={OK} opacity="0.75" />
      <rect x="84" y="17" width="430" height="22" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
      <text x="96" y="32" fill={MUTED} fontSize="11" fontFamily="ui-monospace, SFMono-Regular, monospace">
        {url}
      </text>
      {children}
    </g>
  );
}

export function OnboardingVisual({ visual, projectName = 'Your project' }) {
  const safeName = String(projectName || 'Your project').slice(0, 20);
  let label = 'Onboarding step illustration';
  let content = null;

  switch (visual) {
    case 'app-store-connect':
      label = 'Visual guide: App Store Connect API Individual Key vs Team Key and .p8 file drop';
      content = (
        <BrowserFrame url="appstoreconnect.apple.com/access/integrations/api">
          <text x="26" y="69" fill={MUTED} fontSize="11" fontWeight="600" fontFamily="system-ui, sans-serif">
            Users and Access  ›  Integrations  ›  App Store Connect API
          </text>
          <rect x="26" y="81" width="102" height="30" rx="6" fill={PANEL} stroke={BORDER} strokeWidth="1" />
          <text x="77" y="100" textAnchor="middle" fill={MUTED} fontSize="12" fontFamily="system-ui, sans-serif">Team Keys</text>

          <rect x="136" y="81" width="174" height="30" rx="6" fill={ACCENT} fillOpacity="0.16" stroke={ACCENT} strokeWidth="1.6" />
          <text x="223" y="100" textAnchor="middle" fill={INK} fontSize="12" fontWeight="700" fontFamily="system-ui, sans-serif">Individual Keys (1 app)</text>
          <Badge x="310" y="82" n="1" />

          <rect x="26" y="124" width="284" height="86" rx="8" fill={PANEL} stroke={BORDER} strokeWidth="1" />
          <text x="40" y="148" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Generate API Key</text>
          <text x="40" y="168" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Scoped to {safeName} · App Manager</text>
          <rect x="40" y="178" width="152" height="22" rx="4" fill={ACCENT} fillOpacity="0.16" />
          <text x="48" y="193" fill={INK} fontSize="11" fontFamily="ui-monospace, monospace">AuthKey_WL2X.p8</text>
          <Badge x="310" y="128" n="2" />

          <path d="M 320 176 C 344 176, 344 156, 366 156" fill="none" stroke={ACCENT} strokeWidth="2.4" strokeDasharray="5 3" />
          <polygon points="366,150 378,156 366,162" fill={ACCENT} />

          <rect x="382" y="84" width="190" height="158" rx="10" fill={PANEL} stroke={ACCENT} strokeWidth="1.6" strokeDasharray="5 3" />
          <text x="477" y="112" textAnchor="middle" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Drop .p8 here</text>
          <rect x="396" y="126" width="162" height="28" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
          <text x="406" y="144" fill={OK} fontSize="11" fontWeight="600" fontFamily="ui-monospace, monospace">Key ID: WL2X ✓</text>
          <rect x="396" y="162" width="162" height="28" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
          <text x="406" y="180" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Issuer ID: blank (1-app)</text>
          <rect x="396" y="198" width="162" height="28" rx="5" fill={OK} fillOpacity="0.16" stroke={OK} strokeWidth="1.2" />
          <text x="477" y="216" textAnchor="middle" fill={OK} fontSize="12" fontWeight="700" fontFamily="system-ui, sans-serif">Auto-verified ✓</text>
          <Badge x="570" y="88" n="3" />

          <text x="26" y="242" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">
            Leave Issuer ID blank for Individual Keys; add it only for Team Keys.
          </text>
        </BrowserFrame>
      );
      break;

    case 'xcode-cloud':
      label = 'Visual guide: Enable Xcode Cloud once and let PTech create your TestFlight workflow';
      content = (
        <BrowserFrame url="appstoreconnect.apple.com/apps › Xcode Cloud">
          <rect x="26" y="68" width="244" height="174" rx="10" fill={PANEL} stroke={ACCENT} strokeWidth="1.5" />
          <text x="44" y="96" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">1. App Store Connect</text>
          <text x="44" y="118" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Open {safeName} → Xcode Cloud</text>
          <rect x="44" y="132" width="208" height="32" rx="6" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
          <text x="148" y="152" textAnchor="middle" fill={INK} fontSize="12" fontWeight="600" fontFamily="system-ui, sans-serif">Get Started → Grant GitHub</text>
          <rect x="44" y="176" width="208" height="48" rx="6" fill={OK} fillOpacity="0.14" />
          <text x="56" y="196" fill={OK} fontSize="11" fontWeight="600" fontFamily="system-ui, sans-serif">✓ 25 free build hrs/month</text>
          <text x="56" y="214" fill={OK} fontSize="11" fontFamily="system-ui, sans-serif">✓ Apple auto-manages signing</text>
          <Badge x="268" y="70" n="1" />

          <line x1="280" y1="154" x2="318" y2="154" stroke={ACCENT} strokeWidth="2.4" />
          <polygon points="318,148 330,154 318,160" fill={ACCENT} />

          <rect x="334" y="68" width="238" height="174" rx="10" fill={PANEL} stroke={BORDER} strokeWidth="1.2" />
          <text x="352" y="96" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">2. Back in PTech</text>
          <text x="352" y="118" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">PTech creates the workflow:</text>
          <rect x="352" y="132" width="202" height="34" rx="6" fill={ACCENT} />
          <text x="453" y="153" textAnchor="middle" fill={ON_ACCENT} fontSize="12" fontWeight="700" fontFamily="system-ui, sans-serif">Create TestFlight workflow</text>
          <text x="352" y="192" fill={INK} fontSize="11" fontFamily="ui-monospace, monospace">push main → Archive iOS</text>
          <text x="352" y="214" fill={OK} fontSize="12" fontWeight="700" fontFamily="system-ui, sans-serif">→ TestFlight build ready ✓</text>
          <Badge x="570" y="70" n="2" />
        </BrowserFrame>
      );
      break;

    case 'github':
      label = 'Visual guide: Install the PTech GitHub App on just this repository';
      content = (
        <BrowserFrame url="github.com/apps/malipetek-dev/installations/new">
          <text x="28" y="76" fill={INK} fontSize="14" fontWeight="700" fontFamily="system-ui, sans-serif">Install PTech GitHub App</text>
          <text x="28" y="96" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Scoped OAuth access — revoke anytime, no personal tokens.</text>

          <rect x="28" y="112" width="320" height="34" rx="6" fill={PANEL} stroke={BORDER} strokeWidth="1" />
          <circle cx="48" cy="129" r="5.5" fill="none" stroke={MUTED} strokeWidth="1.4" />
          <text x="64" y="133" fill={MUTED} fontSize="12" fontFamily="system-ui, sans-serif">All repositories</text>

          <rect x="28" y="156" width="320" height="72" rx="8" fill={ACCENT} fillOpacity="0.14" stroke={ACCENT} strokeWidth="1.6" />
          <circle cx="48" cy="178" r="5.5" fill={ACCENT} />
          <text x="64" y="182" fill={INK} fontSize="12" fontWeight="700" fontFamily="system-ui, sans-serif">Only select repositories</text>
          <rect x="64" y="192" width="180" height="24" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
          <text x="74" y="208" fill={OK} fontSize="11" fontFamily="ui-monospace, monospace">{safeName} ✓</text>
          <Badge x="346" y="158" n="1" />

          <rect x="380" y="132" width="190" height="40" rx="8" fill={OK} />
          <text x="475" y="157" textAnchor="middle" fill={ON_ACCENT} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Install &amp; Authorize</text>
          <Badge x="568" y="134" n="2" />
          <text x="380" y="198" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Return to this tab —</text>
          <text x="380" y="216" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">status flips green automatically.</text>
        </BrowserFrame>
      );
      break;

    case 'cloudflare':
      label = 'Visual guide: Adopt existing Cloudflare Pages or Workers site via OAuth';
      content = (
        <BrowserFrame url="dash.cloudflare.com/oauth2/auth · Ptech Solutions">
          <rect x="28" y="70" width="242" height="170" rx="10" fill={PANEL} stroke={ACCENT} strokeWidth="1.5" />
          <text x="44" y="98" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Ptech Solutions OAuth</text>
          <text x="44" y="120" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Adopts your existing Pages &amp;</text>
          <text x="44" y="138" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Workers project automatically.</text>
          <rect x="44" y="162" width="208" height="36" rx="6" fill={ACCENT} />
          <text x="148" y="185" textAnchor="middle" fill={ON_ACCENT} fontSize="12" fontWeight="700" fontFamily="system-ui, sans-serif">Allow access</text>
          <Badge x="268" y="72" n="1" />

          <line x1="280" y1="154" x2="318" y2="154" stroke={OK} strokeWidth="2.4" />
          <polygon points="318,148 330,154 318,160" fill={OK} />

          <rect x="334" y="70" width="238" height="170" rx="10" fill={PANEL} stroke={OK} strokeWidth="1.4" />
          <text x="352" y="98" fill={OK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Safe preview workflow ✓</text>
          <rect x="352" y="114" width="202" height="32" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
          <text x="364" y="134" fill={INK} fontSize="11" fontFamily="ui-monospace, monospace">preview branch → review</text>
          <rect x="352" y="156" width="202" height="32" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
          <text x="364" y="176" fill={OK} fontSize="11" fontFamily="ui-monospace, monospace">you approve → live site</text>
          <text x="352" y="216" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Live site stays untouched first.</text>
          <Badge x="570" y="72" n="2" />
        </BrowserFrame>
      );
      break;

    case 'github-actions':
    case 'eas':
      label = visual === 'eas' ? 'Visual guide: Expo EAS cloud builds for iOS and Android' : 'Visual guide: Automated GitHub Actions build pipeline';
      content = (
        <BrowserFrame url={visual === 'eas' ? 'expo.dev/settings/access-tokens' : 'github.com › .github/workflows/ci-release.yml'}>
          {[
            { x: 28, n: '1', title: 'Code push / PR', sub: safeName },
            { x: 218, n: '2', title: visual === 'eas' ? 'Expo EAS Cloud' : 'GitHub Actions', sub: 'Builds & tests automatically' },
            { x: 408, n: '3', title: 'Test build ready', sub: 'TestFlight / Play Track ✓' },
          ].map((box, idx) => (
            <g key={box.n}>
              <rect x={box.x} y="88" width="164" height="128" rx="10" fill={PANEL} stroke={idx === 2 ? OK : idx === 1 ? ACCENT : BORDER} strokeWidth="1.5" />
              <text x={box.x + 16} y="132" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">{box.title}</text>
              <text x={box.x + 16} y="158" fill={idx === 2 ? OK : MUTED} fontSize="11" fontFamily="system-ui, sans-serif">{box.sub}</text>
              <Badge x={box.x + 160} y="90" n={box.n} />
              {idx < 2 ? (
                <>
                  <line x1={box.x + 168} y1="152" x2={box.x + 182} y2="152" stroke={ACCENT} strokeWidth="2.4" />
                  <polygon points={`${box.x + 182},146 ${box.x + 190},152 ${box.x + 182},158`} fill={ACCENT} />
                </>
              ) : null}
            </g>
          ))}
        </BrowserFrame>
      );
      break;

    case 'google-play':
      label = 'Visual guide: Google Cloud Service Account JSON and Play Console invite';
      content = (
        <BrowserFrame url="play.google.com/console › Users and permissions">
          <rect x="26" y="76" width="170" height="154" rx="9" fill={PANEL} stroke={BORDER} strokeWidth="1.2" />
          <text x="40" y="106" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Google Cloud</text>
          <text x="40" y="130" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Create service account</text>
          <text x="40" y="150" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">&amp; download key.json</text>
          <Badge x="192" y="78" n="1" />

          <rect x="215" y="76" width="170" height="154" rx="9" fill={PANEL} stroke={ACCENT} strokeWidth="1.5" />
          <text x="229" y="106" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Play Console</text>
          <text x="229" y="130" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Invite service account</text>
          <text x="229" y="150" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">email to {safeName}</text>
          <Badge x="381" y="78" n="2" />

          <rect x="404" y="76" width="170" height="154" rx="9" fill={PANEL} stroke={OK} strokeWidth="1.5" strokeDasharray="5 3" />
          <text x="418" y="106" fill={OK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Drop .json here</text>
          <text x="418" y="130" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Encrypted at rest &amp;</text>
          <text x="418" y="150" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">verified immediately ✓</text>
          <Badge x="570" y="78" n="3" />
        </BrowserFrame>
      );
      break;

    case 'shopify':
      label = 'Visual guide: Create Shopify custom app and copy Admin API token';
      content = (
        <BrowserFrame url="admin.shopify.com › Settings › Apps › Develop apps">
          <rect x="28" y="74" width="256" height="162" rx="9" fill={PANEL} stroke={ACCENT} strokeWidth="1.5" />
          <text x="44" y="104" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Custom App Scopes</text>
          <text x="44" y="130" fill={OK} fontSize="11" fontFamily="system-ui, sans-serif">✓ Themes (read &amp; write)</text>
          <text x="44" y="152" fill={OK} fontSize="11" fontFamily="system-ui, sans-serif">✓ Products (read &amp; write)</text>
          <text x="44" y="176" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Domain: store.myshopify.com</text>
          <Badge x="280" y="76" n="1" />

          <rect x="308" y="74" width="264" height="162" rx="9" fill={PANEL} stroke={OK} strokeWidth="1.4" />
          <text x="324" y="104" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Install &amp; Paste Token</text>
          <rect x="324" y="122" width="228" height="34" rx="5" fill={SURFACE} stroke={BORDER} strokeWidth="1" />
          <text x="336" y="143" fill={INK} fontSize="11" fontFamily="ui-monospace, monospace">shpat_••••••••••••••</text>
          <text x="324" y="186" fill={OK} fontSize="12" fontWeight="700" fontFamily="system-ui, sans-serif">Verified against store ✓</text>
          <Badge x="568" y="76" n="2" />
        </BrowserFrame>
      );
      break;

    case 'owner':
      label = 'Visual guide: Assign project owner so their OAuth connections carry the project';
      content = (
        <BrowserFrame url="ptechsolutions.net/portal/admin › Setup › People">
          <rect x="38" y="84" width="212" height="136" rx="10" fill={PANEL} stroke={ACCENT} strokeWidth="1.6" />
          <text x="56" y="116" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Client Account</text>
          <text x="56" y="138" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Select the account owner</text>
          <rect x="56" y="158" width="152" height="32" rx="6" fill={ACCENT} />
          <text x="132" y="179" textAnchor="middle" fill={ON_ACCENT} fontSize="12" fontWeight="700" fontFamily="system-ui, sans-serif">Make owner</text>
          <Badge x="246" y="86" n="1" />

          <line x1="262" y1="152" x2="318" y2="152" stroke={OK} strokeWidth="2.4" />
          <polygon points="318,146 330,152 318,158" fill={OK} />

          <rect x="336" y="84" width="226" height="136" rx="10" fill={PANEL} stroke={OK} strokeWidth="1.4" />
          <text x="354" y="116" fill={OK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">Owner’s OAuth Keys ✓</text>
          <text x="354" y="142" fill={INK} fontSize="12" fontFamily="system-ui, sans-serif">• GitHub App repos</text>
          <text x="354" y="164" fill={INK} fontSize="12" fontFamily="system-ui, sans-serif">• Cloudflare hosting</text>
          <text x="354" y="190" fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">Never mixes client accounts</text>
        </BrowserFrame>
      );
      break;

    case 'ready':
      label = 'Visual guide: Project fully onboarded and ready for changes';
      content = (
        <BrowserFrame url={`ptechsolutions.net/portal · ${safeName}`}>
          {[
            { x: 28, title: 'Code', sub: 'GitHub ✓' },
            { x: 168, title: 'Accounts', sub: 'Verified ✓' },
            { x: 308, title: 'Builds', sub: 'Preview ✓' },
            { x: 448, title: 'Release', sub: 'You approve ✓' },
          ].map((node, i) => (
            <g key={node.title}>
              <rect x={node.x} y="98" width="122" height="102" rx="10" fill={OK} fillOpacity="0.12" stroke={OK} strokeWidth="1.6" />
              <text x={node.x + 61} y="140" textAnchor="middle" fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">{node.title}</text>
              <text x={node.x + 61} y="166" textAnchor="middle" fill={OK} fontSize="12" fontWeight="600" fontFamily="system-ui, sans-serif">{node.sub}</text>
              {i < 3 ? <line x1={node.x + 122} y1="149" x2={node.x + 140} y2="149" stroke={OK} strokeWidth="2.4" /> : null}
            </g>
          ))}
        </BrowserFrame>
      );
      break;

    case 'solutions':
    default:
      label = 'Visual guide: Choose your project type to load the tailored onboarding steps';
      content = (
        <BrowserFrame url={`ptechsolutions.net · ${safeName}`}>
          {[
            { x: 28, y: 72, label: 'Website', sub: 'GitHub + Cloudflare' },
            { x: 218, y: 72, label: 'iOS app', sub: 'ASC + Xcode Cloud' },
            { x: 408, y: 72, label: 'Shopify', sub: 'Admin API + Preview' },
            { x: 28, y: 164, label: 'Android', sub: 'Play Console + CI' },
            { x: 218, y: 164, label: 'Cross-platform', sub: 'Expo EAS + Stores' },
            { x: 408, y: 164, label: 'Cloud / Server', sub: 'AWS / GCP / Docker' },
          ].map((card, i) => (
            <g key={card.label}>
              <rect x={card.x} y={card.y} width="164" height="76" rx="9" fill={PANEL} stroke={i === 1 ? ACCENT : BORDER} strokeWidth={i === 1 ? '1.6' : '1.1'} />
              <text x={card.x + 16} y={card.y + 32} fill={INK} fontSize="13" fontWeight="700" fontFamily="system-ui, sans-serif">{card.label}</text>
              <text x={card.x + 16} y={card.y + 54} fill={MUTED} fontSize="11" fontFamily="system-ui, sans-serif">{card.sub}</text>
            </g>
          ))}
          <Badge x="378" y="74" n="1" />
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

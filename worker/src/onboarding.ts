/*
 * Project Onboarding Guide & Dedicated Onboarding Agent.
 *
 * Extends setup.ts, solutions.ts, integrations.ts, pipelines.ts and hosting.ts
 * with two cooperating layers persisted in D1:
 *   1. Deterministic live step graph (`buildProjectOnboarding`) computed from
 *      the project's solutions, owner, GitHub connection, integrations, hosting
 *      and automated build pipelines. Every step carries its visual diagram id,
 *      deep links, inline actions, and live status.
 *   2. Dedicated conversational onboarding agent (`chatProjectOnboarding`)
 *      using the Worker's DeepSeek tool-calling engine (same pattern as
 *      intake.ts) with persistent message history and scoped project tools.
 */
import { buildDefaultWorkPacket, parseHouseRules, parseProtectedAreas } from './factory.ts';
import { normalizeGitHubRepo, verifyProjectGitHub, type GitHubVerificationResult } from './ghapp.ts';
import { readDeployTarget } from './hosting.ts';
import { verifyIntegration } from './integrations.ts';
import { portalLinks } from './links.ts';
import { createXcodeCloudWorkflow, inspectProjectPipelines, type ProjectPipelines } from './pipelines.ts';
import { openProjectSecret } from './projectAccess.ts';
import { getSettings } from './queue.ts';
import { now, type Env } from './shared.ts';
import { runProjectWatchmen } from './watchmen.ts';
import {
  INTEGRATION_CATALOG,
  SOLUTION_CATALOG,
  cleanSolutions,
  integrationsFor,
  integrationStatus,
  parseSolutions,
  requiresFor,
  type Integration,
} from './solutions.ts';

const MAX_ROUNDS = 5;
const MAX_TOOLS = 12;
const MAX_MSG_CHARS = 4000;
const MAX_HISTORY = 40;
const MOBILE_SOLUTIONS = new Set(['mobile-ios', 'mobile-android', 'mobile-cross', 'app-release']);

export type StepState = 'done' | 'active' | 'warning' | 'error' | 'skipped' | 'todo';

export interface OnboardingStep {
  id: string;
  kind: 'solutions' | 'owner' | 'github' | 'integration' | 'hosting' | 'pipelines' | 'ready';
  title: string;
  summary: string;
  required: boolean;
  state: StepState;
  detail: string;
  visual: string;
  steps: string[];
  deepLink: string | null;
  deepLinkLabel: string | null;
  docsUrl: string | null;
  integrationId?: string;
  missingFields?: string[];
  verifyError?: string | null;
  verifiedAt?: number | null;
  canSkip?: boolean;
  quickQuestions: string[];
}

export interface OnboardingActionChip {
  tool: string;
  label: string;
  ok: boolean;
}

export interface OnboardingMessage {
  id: number;
  role: 'user' | 'assistant' | 'system';
  actorRole: 'client' | 'admin' | 'assistant';
  authorName: string | null;
  body: string;
  actions: OnboardingActionChip[];
  suggestedStep: string | null;
  createdAt: number;
}

export interface OnboardingSnapshot {
  projectId: string;
  projectName: string;
  projectSlug: string;
  solutions: string[];
  progress: {
    done: number;
    total: number;
    requiredDone: number;
    requiredTotal: number;
    percent: number;
    ready: boolean;
  };
  steps: OnboardingStep[];
  nextStepId: string;
  activeStepId: string;
  state: {
    currentStep: string | null;
    dismissed: boolean;
    skippedSteps: string[];
    completedAt: number | null;
    updatedAt: number | null;
  };
  messages: OnboardingMessage[];
  pipelines: ProjectPipelines | null;
  github?: GitHubVerificationResult | null;
  links: {
    connections: string;
    project: string;
    onboarding: string;
    githubConnect: string;
    cloudflareConnect: string;
  };
}

export interface OnboardingActor {
  userId: string;
  email: string;
  name?: string | null;
  role: 'admin' | 'client';
  locale?: string | null;
}

export interface OnboardingDeps {
  fetchImpl?: typeof fetch;
  getGitHubToken?: (env: Env, installationId: number, repositories?: string[]) => Promise<{ token: string }>;
  chatImpl?: (env: Env, messages: ChatMessage[], tools: unknown[]) => Promise<{ message?: ChatMessage; error?: string }>;
}

type ChatMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
};

interface ProjectFullRow {
  id: string;
  name: string;
  slug: string;
  kind: string;
  repo: string | null;
  repo_error: string | null;
  solutions: string | null;
  owner_user_id: string | null;
  github_installation_id: number | null;
  deploy_target: string | null;
}

interface StateRow {
  project_id: string;
  current_step: string | null;
  dismissed: number;
  skipped_steps: string | null;
  completed_at: number | null;
  updated_at: number;
}

interface MessageRow {
  id: number;
  role: string;
  actor_role: string;
  author_name: string | null;
  body: string;
  actions_json: string | null;
  suggested_step: string | null;
  created_at: number;
}

const integrationById = new Map(INTEGRATION_CATALOG.map((entry) => [entry.id, entry]));

const INTEGRATION_DEEP_LINKS: Record<string, { url: string; label: string; visual: string }> = {
  'app-store-connect': {
    url: 'https://appstoreconnect.apple.com/access/integrations/api',
    label: 'Open App Store Connect API keys',
    visual: 'app-store-connect',
  },
  'google-play': {
    url: 'https://play.google.com/console/u/0/developers/api-access',
    label: 'Open Google Play Console',
    visual: 'google-play',
  },
  shopify: {
    url: 'https://admin.shopify.com/',
    label: 'Open Shopify Admin',
    visual: 'shopify',
  },
  expo: {
    url: 'https://expo.dev/settings/access-tokens',
    label: 'Open Expo Access Tokens',
    visual: 'eas',
  },
  aws: {
    url: 'https://console.aws.amazon.com/iam/home#/roles',
    label: 'Open AWS IAM',
    visual: 'generic-key',
  },
  gcp: {
    url: 'https://console.cloud.google.com/iam-admin/serviceaccounts',
    label: 'Open Google Cloud IAM',
    visual: 'google-play',
  },
};

function projectIntegrationStatus(entry: Integration, names: Set<string>) {
  if (entry.id !== 'aws') return integrationStatus(entry, names);
  const preferred = ['AWS_ROLE_ARN', 'AWS_EXTERNAL_ID'];
  const alternate = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'];
  const missingPreferred = preferred.filter((name) => !names.has(name));
  const missingAlternate = alternate.filter((name) => !names.has(name));
  if (!missingPreferred.length || !missingAlternate.length) return { connected: true, missing: [] };
  return { connected: false, missing: missingAlternate.length < missingPreferred.length ? missingAlternate : missingPreferred };
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function parseActions(raw: string | null | undefined): OnboardingActionChip[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x) => x && typeof x.tool === 'string' && typeof x.label === 'string')
      .map((x) => ({ tool: x.tool, label: x.label, ok: Boolean(x.ok) }));
  } catch {
    return [];
  }
}

/** Ensure the onboarding tables exist even if a worker deploys ahead of a manual D1 migration. */
let tablesEnsured = false;
export async function ensureOnboardingTables(env: Env): Promise<void> {
  if (tablesEnsured) return;
  try {
    await env.DB.batch([
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS project_onboarding_state (
          project_id TEXT PRIMARY KEY,
          current_step TEXT,
          dismissed INTEGER NOT NULL DEFAULT 0,
          skipped_steps TEXT NOT NULL DEFAULT '[]',
          completed_at INTEGER,
          updated_at INTEGER NOT NULL
        )`,
      ),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS project_onboarding_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id TEXT NOT NULL,
          role TEXT NOT NULL,
          actor_role TEXT NOT NULL DEFAULT 'client',
          author_name TEXT,
          body TEXT NOT NULL,
          actions_json TEXT,
          suggested_step TEXT,
          created_at INTEGER NOT NULL
        )`,
      ),
      env.DB.prepare(
        `CREATE INDEX IF NOT EXISTS idx_project_onboarding_messages_project
          ON project_onboarding_messages(project_id, id)`,
      ),
    ]);
    tablesEnsured = true;
  } catch {
    // Non-fatal in mocked unit tests whose DB does not support batch DDL.
  }
}

export function __resetOnboardingCacheForTests(): void {
  tablesEnsured = false;
}

function integrationQuickQuestions(entry: Integration): string[] {
  if (entry.id === 'app-store-connect') {
    return [
      'Should I create an Individual Key or a Team Key?',
      'Apple says I am not Account Holder — what do I do?',
      'Verify my App Store Connect key now',
    ];
  }
  if (entry.id === 'google-play') {
    return [
      'How do I invite the service account in Play Console?',
      'Which Play Console permissions do I need to grant?',
      'Verify my Google Play connection now',
    ];
  }
  if (entry.id === 'shopify') {
    return [
      'Where do I find my permanent myshopify.com domain?',
      'Which Shopify Admin API scopes should I turn on?',
      'Verify my Shopify token now',
    ];
  }
  return [
    `Walk me through connecting ${entry.label} step by step`,
    `Verify ${entry.label} now`,
  ];
}

export async function buildProjectOnboarding(
  env: Env,
  projectId: string,
  viewerRole: 'admin' | 'client',
  deps: OnboardingDeps = {},
): Promise<OnboardingSnapshot | null> {
  await ensureOnboardingTables(env);
  const project = await env.DB.prepare(
    `SELECT id, name, slug, kind, repo, repo_error, solutions, owner_user_id, github_installation_id, deploy_target
       FROM projects WHERE id = ?`,
  )
    .bind(projectId)
    .first<ProjectFullRow>();
  if (!project) return null;

  const solutions = parseSolutions(project.solutions);
  const hasMobile = solutions.some((s) => MOBILE_SOLUTIONS.has(s));
  const needsWebHosting = solutions.length === 0 || solutions.includes('web');
  const needsCodeRepo = !solutions.length || solutions.some((s) => s !== 'ai-workspace');

  // Reconcile GitHub before inspecting pipelines: when a repo is recorded without
  // a linked installation yet, resolve & verify any eligible owner/agency install
  // once so projects like PTech-hosted repos self-heal immediately on load.
  const githubDiag = needsCodeRepo
    ? await verifyProjectGitHub(env, projectId, {
        probeApi: Boolean(project.repo && !project.github_installation_id),
        persist: true,
        fetchImpl: deps.fetchImpl,
        getGitHubToken: deps.getGitHubToken,
      })
    : null;
  const effectiveInstallationId = githubDiag?.installationId ?? project.github_installation_id;
  const effectiveRepoError = githubDiag?.connected ? null : project.repo_error;

  const [secretsRes, checksRes, sitesRes, ticketsCountRow, stateRow, messagesRes, pipelines] = await Promise.all([
    env.DB.prepare('SELECT name FROM project_secrets WHERE project_id = ?').bind(projectId).all<{ name: string }>(),
    env.DB.prepare('SELECT integration, ok, detail, checked_at FROM project_integration_checks WHERE project_id = ?')
      .bind(projectId)
      .all<{ integration: string; ok: number; detail: string | null; checked_at: number }>(),
    env.DB.prepare('SELECT id, name, slug, state, host, custom_domain, cloudflare_production_url FROM sites WHERE project_id = ?').bind(projectId).all<{
      id: string;
      name: string | null;
      slug: string | null;
      state: string;
      host: string | null;
      custom_domain: string | null;
      cloudflare_production_url: string | null;
    }>(),
    env.DB.prepare(`SELECT count(*) AS n FROM tickets WHERE project_id = ? AND kind != 'intake'`).bind(projectId).first<{ n: number }>(),
    env.DB.prepare('SELECT project_id, current_step, dismissed, skipped_steps, completed_at, updated_at FROM project_onboarding_state WHERE project_id = ?')
      .bind(projectId)
      .first<StateRow>(),
    env.DB.prepare(
      `SELECT id, role, actor_role, author_name, body, actions_json, suggested_step, created_at
         FROM project_onboarding_messages WHERE project_id = ? ORDER BY id DESC LIMIT ?`,
    )
      .bind(projectId, MAX_HISTORY)
      .all<MessageRow>(),
    hasMobile || (project.repo && effectiveInstallationId)
      ? inspectProjectPipelines(env, projectId, { fetchImpl: deps.fetchImpl, getGitHubToken: deps.getGitHubToken })
      : Promise.resolve(null),
  ]);

  const secretNames = new Set((secretsRes.results ?? []).map((r) => r.name));
  const checkById = new Map((checksRes.results ?? []).map((r) => [r.integration, r]));
  const sites = sitesRes.results ?? [];
  const deployTarget = readDeployTarget(project.deploy_target);
  const skipped = new Set(parseJsonArray(stateRow?.skipped_steps));
  const links = portalLinks(env);
  const onboardingLink = `${links.project(project.id)}?onboarding=1`;

  const steps: OnboardingStep[] = [];

  // 1. Kind of work (solutions)
  const solutionLabels = solutions
    .map((id) => SOLUTION_CATALOG.find((s) => s.id === id)?.label ?? id)
    .join(', ');
  steps.push({
    id: 'solutions',
    kind: 'solutions',
    title: 'Choose what we are building',
    summary: 'Pick the project type so PTech loads only the exact accounts and build checks you need.',
    required: true,
    state: solutions.length > 0 ? 'done' : 'todo',
    detail: solutions.length > 0 ? `Selected: ${solutionLabels}` : 'No project type selected yet — pick one below or tell the guide.',
    visual: 'solutions',
    steps: [
      'Pick one or more project types (Website, iOS app, Android app, Shopify, Cross-platform, or Cloud).',
      'The checklist automatically adjusts to show only the connections and build pipelines that type needs.',
    ],
    deepLink: null,
    deepLinkLabel: null,
    docsUrl: null,
    quickQuestions: [
      'Which project type fits an existing Swift iOS app?',
      'We have both a website and a mobile app — what should I pick?',
    ],
  });

  // 2. Project owner (shown to admins when missing, per RULES.md #2)
  if (viewerRole === 'admin' && !project.owner_user_id) {
    steps.push({
      id: 'owner',
      kind: 'owner',
      title: 'Assign a project owner',
      summary: 'A project uses its owner’s GitHub and Cloudflare connections — never another user’s credentials.',
      required: true,
      state: 'todo',
      detail: 'No owner set yet. Attach the client in People and click Make owner.',
      visual: 'owner',
      steps: [
        'Scroll to People on this Setup tab and invite or select the client who owns the accounts.',
        'Click Make owner so their OAuth connections carry the repository and hosting.',
      ],
      deepLink: null,
      deepLinkLabel: null,
      docsUrl: null,
      quickQuestions: [
        'Why does a project need an owner before connecting GitHub or Cloudflare?',
      ],
    });
  }

  // 3. GitHub / Codebase
  if (needsCodeRepo) {
    const ghDone = Boolean(githubDiag ? githubDiag.connected : project.repo && effectiveInstallationId && !effectiveRepoError);
    const ghState: StepState = effectiveRepoError || githubDiag?.reason === 'repo_not_granted'
      ? 'error'
      : ghDone
        ? 'done'
        : project.repo
          ? 'warning'
          : 'todo';
    const ghDetail = effectiveRepoError
      ? `GitHub access error: ${effectiveRepoError}`
      : githubDiag?.detail
        ? githubDiag.detail
        : ghDone
          ? `Connected: ${project.repo}`
          : project.repo
            ? `Repository recorded (${project.repo}) — finish installing the GitHub App so agents can read & push branches.`
            : 'GitHub is not connected to this project yet.';
    const ghSteps =
      githubDiag?.reason === 'repo_not_granted'
        ? [
            `Open GitHub → Settings → Applications → PTech GitHub App → Configure for @${githubDiag.accountLogin}.`,
            `Under Repository access, make sure ${githubDiag.repoName} is included (or select All repositories) and click Save.`,
            'Return here and click Verify GitHub.',
          ]
        : githubDiag?.reason === 'owner_no_github' || githubDiag?.reason === 'account_not_installed'
          ? [
              `Open Connections in PTech signed in as ${githubDiag.ownerEmail ?? 'the project owner'} (or connect PTech’s agency account if the repo lives under @${githubDiag.repoOwner}).`,
              `Install the PTech GitHub App on @${githubDiag.repoOwner} and select ${githubDiag.repoName}.`,
              'Return here and click Verify GitHub.',
            ]
          : [
              'Open Connections in PTech and click Connect GitHub (uses the official GitHub App — never paste a token).',
              'Choose “Only select repositories” and pick this project’s repository, then click Install & Authorize.',
              'Return here — PTech detects the repo automatically and checks your project files.',
            ];
    steps.push({
      id: 'github',
      kind: 'github',
      title: 'Connect your code on GitHub',
      summary: 'Install the PTech GitHub App on just this repository — no personal tokens or passwords.',
      required: true,
      state: ghState,
      detail: ghDetail,
      visual: 'github',
      steps: ghSteps,
      deepLink: links.connections,
      deepLinkLabel: 'Open GitHub Connections',
      docsUrl: 'https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party',
      quickQuestions: [
        'My code is not on GitHub yet — what are my options?',
        'Can I grant PTech access to only this single repo?',
        'Check if my GitHub repo is ready now',
      ],
    });
  }

  // 4. Required & optional integrations from solutions catalog
  for (const ref of integrationsFor(solutions)) {
    const entry = integrationById.get(ref.id);
    if (!entry) continue;
    const st = projectIntegrationStatus(entry, secretNames);
    const check = checkById.get(ref.id);
    const stepId = `integration:${ref.id}`;
    const isSkipped = ref.optional && skipped.has(stepId);
    const verifiedOk = Boolean(st.connected && check?.ok === 1);
    const hasError = Boolean(check?.ok === 0 && check.detail);
    const state: StepState = verifiedOk
      ? 'done'
      : isSkipped
        ? 'skipped'
        : hasError
          ? 'error'
          : st.connected
            ? 'warning'
            : 'todo';
    const meta = INTEGRATION_DEEP_LINKS[ref.id];
    steps.push({
      id: stepId,
      kind: 'integration',
      title: `Connect ${entry.label}`,
      summary: entry.scope,
      required: !ref.optional,
      state,
      detail: verifiedOk
        ? `Connected and verified${check?.detail ? ` · ${check.detail}` : ''}.`
        : hasError
          ? `Verification issue: ${check?.detail}`
          : st.connected
            ? `Values saved — click Verify to confirm ${entry.label} accepts the key.`
            : `Still needed: ${st.missing.join(', ')}.`,
      visual: meta?.visual ?? 'generic-key',
      steps: entry.steps,
      deepLink: meta?.url ?? entry.docs,
      deepLinkLabel: meta?.label ?? `Open ${entry.label}`,
      docsUrl: entry.docs,
      integrationId: entry.id,
      missingFields: st.missing,
      verifyError: hasError ? check?.detail ?? null : null,
      verifiedAt: check?.ok === 1 ? check.checked_at : null,
      canSkip: ref.optional,
      quickQuestions: integrationQuickQuestions(entry),
    });
  }

  // 5a. Hosting (for websites)
  if (needsWebHosting) {
    const readySite = sites.find((s) => s.state === 'ready');
    const readySiteUrl = readySite
      ? readySite.custom_domain
        ? `https://${readySite.custom_domain}`
        : readySite.cloudflare_production_url || (readySite.slug ? `https://${readySite.slug}.ptechsolutions.dev` : null)
      : null;
    const hostingDone = Boolean(deployTarget || readySite);
    const hostingSkipped = skipped.has('hosting');
    steps.push({
      id: 'hosting',
      kind: 'hosting',
      title: 'Connect preview & live hosting',
      summary: 'Adopt your existing Cloudflare Pages/Workers site via OAuth, or use PTech instant previews.',
      required: false,
      state: hostingDone ? 'done' : hostingSkipped ? 'skipped' : 'todo',
      detail: deployTarget
        ? `Adopted ${deployTarget.provider} (${deployTarget.name} · branch ${deployTarget.productionBranch}).`
        : readySite
          ? `Live preview active${readySiteUrl ? ` at ${readySiteUrl}` : ''}.`
          : 'No hosting target linked yet — connect Cloudflare OAuth to adopt your existing site, or skip to use PTech previews.',
      visual: 'cloudflare',
      steps: [
        'If your site already runs on Cloudflare, open Connections and click Connect Cloudflare (“Ptech Solutions” OAuth app).',
        'PTech automatically detects the Cloudflare Pages project linked to your GitHub repo — nothing changes on your live site.',
        'If you host elsewhere or want PTech previews only, click Skip for now.',
      ],
      deepLink: links.connections,
      deepLinkLabel: 'Open Cloudflare Connections',
      docsUrl: null,
      canSkip: true,
      quickQuestions: [
        'I am not sure where my website is hosted — how do I check?',
        'Will connecting Cloudflare touch my live website right away?',
      ],
    });
  }

  // 5b. Automated cloud builds (for mobile / app-release projects)
  if (hasMobile) {
    const active = pipelines?.active ?? [];
    const xc = pipelines?.xcodeCloud;
    const gha = pipelines?.githubActions;
    const eas = pipelines?.eas;
    const ciDone = Boolean(pipelines?.hasCloudBuilds);
    const ciSkipped = skipped.has('pipelines');
    const recommended = pipelines?.recommended ?? (solutions.includes('mobile-cross') ? 'eas' : solutions.includes('mobile-android') ? 'github-actions' : 'xcode-cloud');
    const visual = recommended === 'xcode-cloud' ? 'xcode-cloud' : recommended === 'eas' ? 'eas' : 'github-actions';

    const ciSteps = recommended === 'xcode-cloud'
      ? [
          'Recommended for native iOS: Xcode Cloud includes 25 free compute hours/month and Apple manages signing certificates automatically.',
          xc?.linked
            ? 'Your GitHub repo is already linked to Xcode Cloud — click Create TestFlight workflow below and PTech sets it up for you.'
            : 'Open App Store Connect → your app → Xcode Cloud → Get Started and grant access to your GitHub repo once. Then come back and click Refresh.',
          'Prefer GitHub Actions instead? Click Set up GitHub Actions and PTech drafts a ready-to-merge workflow PR.',
        ]
      : recommended === 'eas'
        ? [
            'Expo EAS builds iOS & Android in the cloud from your shared codebase without needing a local Mac.',
            'Connect your EXPO_TOKEN above (or click Set up Expo EAS so PTech adds eas.json and a GitHub Actions workflow PR).',
          ]
        : [
            'GitHub Actions runs automated build & test checks on every pull request and prepares testing builds on main.',
            'Click Set up GitHub Actions below and PTech opens a draft workflow PR tailored to this repository.',
          ];

    const detail = ciDone
      ? `Active cloud builds: ${active.join(', ')}${xc?.latestBuild ? ` · latest Xcode Cloud build #${xc.latestBuild.number} (${String(xc.latestBuild.completionStatus ?? xc.latestBuild.state).toLowerCase()})` : ''}.`
      : ciSkipped
        ? 'Skipped for now — builds will use the Mac fleet node.'
        : xc?.linked
          ? 'Xcode Cloud is linked to GitHub! Click Create TestFlight workflow to finish automated builds.'
          : gha?.error
            ? `GitHub check note: ${gha.error}`
            : 'No automated cloud builds detected yet. Setting up Xcode Cloud or GitHub Actions makes TestFlight/store delivery effortless.';

    steps.push({
      id: 'pipelines',
      kind: 'pipelines',
      title: 'Enable automated cloud builds',
      summary: recommended === 'xcode-cloud'
        ? 'Ship TestFlight builds automatically with Xcode Cloud (25 free hrs/mo, auto-signing) or GitHub Actions.'
        : 'Run automated cloud builds on every change so releases never wait on a local laptop.',
      required: false,
      state: ciDone ? 'done' : ciSkipped ? 'skipped' : xc?.linked ? 'warning' : 'todo',
      detail,
      visual,
      steps: ciSteps,
      deepLink: recommended === 'xcode-cloud' ? 'https://appstoreconnect.apple.com/apps' : null,
      deepLinkLabel: recommended === 'xcode-cloud' ? 'Open App Store Connect → Xcode Cloud' : null,
      docsUrl: recommended === 'xcode-cloud'
        ? 'https://developer.apple.com/documentation/xcode/configuring-your-first-xcode-cloud-workflow'
        : 'https://docs.github.com/en/actions',
      canSkip: true,
      quickQuestions: recommended === 'xcode-cloud'
        ? [
            'Should I use Xcode Cloud or GitHub Actions for this app?',
            'Check my Xcode Cloud and GitHub Actions status now',
            'Draft a GitHub Actions CI setup task for me',
          ]
        : [
            'Help me choose the simplest CI build setup',
            'Draft a GitHub Actions CI setup task for me',
          ],
    });
  }

  // 6. Ready / First work
  const requiredSteps = steps.filter((s) => s.required);
  const requiredDone = requiredSteps.filter((s) => s.state === 'done').length;
  const allRequiredDone = requiredSteps.length > 0 && requiredDone === requiredSteps.length;
  const hasWork = (ticketsCountRow?.n ?? 0) > 0;

  steps.push({
    id: 'ready',
    kind: 'ready',
    title: 'Ready for your first change',
    summary: 'Everything is wired up. Send a plain-English request and review the preview or TestFlight build before anything goes live.',
    required: false,
    state: allRequiredDone && hasWork ? 'done' : allRequiredDone ? 'active' : 'todo',
    detail: allRequiredDone
      ? hasWork
        ? `${project.name} is fully onboarded with active work.`
        : `${project.name} is ready — send your first request whenever you like.`
      : `Finish the ${requiredSteps.length - requiredDone} required step${requiredSteps.length - requiredDone === 1 ? '' : 's'} above first.`,
    visual: 'ready',
    steps: [
      'Describe any change in plain English — no technical jargon needed.',
      'PTech builds on a preview or TestFlight branch first; nothing touches production until you approve.',
    ],
    deepLink: null,
    deepLinkLabel: null,
    docsUrl: null,
    quickQuestions: [
      'Is everything verified and ready to start our first task?',
      'What happens after I submit my first request?',
    ],
  });

  // Compute first incomplete step (required first, then optional before 'ready', then 'ready')
  const firstIncompleteRequired = steps.find((s) => s.required && s.state !== 'done');
  const firstIncompleteOptional = steps.find((s) => !s.required && s.id !== 'ready' && s.state !== 'done' && s.state !== 'skipped');
  const nextStepId = firstIncompleteRequired?.id ?? firstIncompleteOptional?.id ?? 'ready';

  const persistedCurrent = stateRow?.current_step && steps.some((s) => s.id === stateRow.current_step)
    ? stateRow.current_step
    : null;
  const activeStepId = persistedCurrent ?? nextStepId;

  const countableSteps = steps.filter((s) => s.id !== 'ready');
  const doneCount = countableSteps.filter((s) => s.state === 'done' || s.state === 'skipped').length;
  const totalCount = countableSteps.length || 1;
  const percent = Math.round((doneCount / totalCount) * 100);

  let completedAt = stateRow?.completed_at ?? null;
  if (allRequiredDone && !completedAt) {
    completedAt = now();
    try {
      await env.DB.prepare(
        `INSERT INTO project_onboarding_state (project_id, current_step, dismissed, skipped_steps, completed_at, updated_at)
         VALUES (?, ?, 0, '[]', ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET completed_at = COALESCE(project_onboarding_state.completed_at, excluded.completed_at), updated_at = excluded.updated_at`,
      )
        .bind(projectId, activeStepId, completedAt, completedAt)
        .run();
    } catch {
      // Non-fatal in read-only or mocked DB tests.
    }
  }

  const messages: OnboardingMessage[] = (messagesRes.results ?? [])
    .reverse()
    .map((row) => ({
      id: row.id,
      role: (row.role === 'user' || row.role === 'system' ? row.role : 'assistant') as OnboardingMessage['role'],
      actorRole: (row.actor_role === 'admin' || row.actor_role === 'assistant' ? row.actor_role : 'client') as OnboardingMessage['actorRole'],
      authorName: row.author_name ?? null,
      body: row.body,
      actions: parseActions(row.actions_json),
      suggestedStep: row.suggested_step ?? null,
      createdAt: row.created_at,
    }));

  return {
    projectId: project.id,
    projectName: project.name,
    projectSlug: project.slug,
    solutions,
    progress: {
      done: doneCount,
      total: totalCount,
      requiredDone,
      requiredTotal: requiredSteps.length,
      percent,
      ready: allRequiredDone,
    },
    steps,
    nextStepId,
    activeStepId,
    state: {
      currentStep: persistedCurrent,
      dismissed: Boolean(stateRow?.dismissed),
      skippedSteps: [...skipped],
      completedAt,
      updatedAt: stateRow?.updated_at ?? null,
    },
    messages,
    pipelines,
    github: githubDiag,
    links: {
      connections: links.connections,
      project: links.project(project.id),
      onboarding: onboardingLink,
      githubConnect: links.connections,
      cloudflareConnect: links.connections,
    },
  };
}

export async function updateOnboardingState(
  env: Env,
  projectId: string,
  patch: {
    currentStep?: string | null;
    dismissed?: boolean;
    skipStep?: string;
    unskipStep?: string;
    skippedSteps?: string[];
    resetChat?: boolean;
  },
): Promise<void> {
  await ensureOnboardingTables(env);
  const existing = await env.DB.prepare(
    'SELECT current_step, dismissed, skipped_steps, completed_at FROM project_onboarding_state WHERE project_id = ?',
  )
    .bind(projectId)
    .first<StateRow>();

  const skipped = new Set(Array.isArray(patch.skippedSteps) ? patch.skippedSteps.filter((x) => typeof x === 'string') : parseJsonArray(existing?.skipped_steps));
  if (typeof patch.skipStep === 'string' && patch.skipStep.trim()) skipped.add(patch.skipStep.trim());
  if (typeof patch.unskipStep === 'string' && patch.unskipStep.trim()) skipped.delete(patch.unskipStep.trim());

  const currentStep = patch.currentStep !== undefined ? (patch.currentStep ? String(patch.currentStep).slice(0, 80) : null) : (existing?.current_step ?? null);
  const dismissed = patch.dismissed !== undefined ? (patch.dismissed ? 1 : 0) : (existing?.dismissed ?? 0);
  const t = now();

  await env.DB.prepare(
    `INSERT INTO project_onboarding_state (project_id, current_step, dismissed, skipped_steps, completed_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET
       current_step = excluded.current_step,
       dismissed = excluded.dismissed,
       skipped_steps = excluded.skipped_steps,
       updated_at = excluded.updated_at`,
  )
    .bind(projectId, currentStep, dismissed, JSON.stringify([...skipped]), existing?.completed_at ?? null, t)
    .run();

  if (patch.resetChat) {
    await env.DB.prepare('DELETE FROM project_onboarding_messages WHERE project_id = ?').bind(projectId).run();
  }
}

/* ——————————————————————— Dedicated Onboarding Agent ——————————————————————— */

const ONBOARDING_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_onboarding_status',
      description: 'Refresh the project’s live onboarding checklist, connections, and automated build pipelines.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_project_solutions',
      description: 'Set the project’s kinds of work (solutions), e.g. ["mobile-ios"], ["web"], ["shopify"], ["mobile-cross"].',
      parameters: {
        type: 'object',
        properties: {
          solutions: {
            type: 'array',
            items: { type: 'string', enum: SOLUTION_CATALOG.map((s) => s.id) },
          },
        },
        required: ['solutions'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verify_github',
      description: 'Check live GitHub App access for this project, link any eligible owner or PTech agency GitHub installation, and optionally update the recorded repository URL (e.g. "https://github.com/owner/repo" or "owner/repo") when the user provides or corrects it.',
      parameters: {
        type: 'object',
        properties: {
          repo: {
            type: 'string',
            description: 'Optional GitHub repository URL or owner/name to record before verifying (pass only when the user explicitly provides or corrects the repo).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verify_integration',
      description: 'Verify stored credentials for an integration (e.g. app-store-connect, shopify, google-play, expo, aws, gcp) right now.',
      parameters: {
        type: 'object',
        properties: {
          integrationId: { type: 'string', enum: INTEGRATION_CATALOG.map((i) => i.id) },
        },
        required: ['integrationId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_pipelines',
      description: 'Inspect Xcode Cloud, GitHub Actions (.github/workflows), Expo EAS (eas.json), and Xcode containers in the repo.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_xcode_cloud_workflow',
      description: 'Create an iOS Archive + TestFlight workflow in Xcode Cloud once App Store Connect is connected and Xcode Cloud is linked to GitHub.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          branch: { type: 'string', description: 'Branch name, default main.' },
          scheme: { type: 'string', description: 'Shared Xcode scheme name.' },
          containerFilePath: { type: 'string', description: 'Path to .xcworkspace or .xcodeproj (optional if auto-detected).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'file_setup_task',
      description: 'Draft a developer setup task on this project (for example setting up GitHub Actions CI, Expo EAS, or migrating a non-GitHub repo).',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          brief: { type: 'string' },
        },
        required: ['title', 'brief'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_step_progress',
      description: 'Move the visual guide to a specific step id or skip an optional step.',
      parameters: {
        type: 'object',
        properties: {
          focusStep: { type: 'string' },
          skipStep: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remember_house_rule',
      description: 'Save a permanent plain-English house rule on this project so every future run obeys it.',
      parameters: {
        type: 'object',
        properties: {
          rule: { type: 'string', description: 'One concise plain-English rule, e.g. "Never change pricing without owner approval".' },
        },
        required: ['rule'],
      },
    },
  },
];

async function defaultChat(env: Env, messages: ChatMessage[], tools: unknown[]): Promise<{ message?: ChatMessage; error?: string }> {
  if (!env.DEEPSEEK_API_KEY) return { error: 'unconfigured' };
  const base = (env.DEEPSEEK_API_BASE || 'https://api.deepseek.com').replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
      body: JSON.stringify({
        model: env.DEEPSEEK_MODEL || 'deepseek-chat',
        temperature: 0.2,
        messages,
        tools,
        tool_choice: 'auto',
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) return { error: `DeepSeek answered ${res.status}` };
    const data = (await res.json()) as { choices?: { message?: ChatMessage }[] };
    return { message: data.choices?.[0]?.message };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'request_failed' };
  }
}

async function runTool(
  env: Env,
  projectId: string,
  actor: OnboardingActor,
  name: string,
  rawArgs: string,
  deps: OnboardingDeps,
): Promise<{ result: unknown; chip?: OnboardingActionChip; suggestedStep?: string }> {
  let args: Record<string, any> = {};
  try {
    args = rawArgs ? JSON.parse(rawArgs) : {};
  } catch {
    return { result: { error: 'invalid_json_arguments' } };
  }

  switch (name) {
    case 'get_onboarding_status': {
      const snap = await buildProjectOnboarding(env, projectId, actor.role, deps);
      return {
        result: snap
          ? {
              progress: snap.progress,
              nextStepId: snap.nextStepId,
              steps: snap.steps.map((s) => ({ id: s.id, title: s.title, state: s.state, required: s.required, detail: s.detail })),
            }
          : { error: 'not_found' },
      };
    }
    case 'set_project_solutions': {
      const solutions = cleanSolutions(args.solutions);
      if (!solutions.length) return { result: { error: 'no_valid_solutions' } };
      await env.DB.prepare('UPDATE projects SET solutions = ? WHERE id = ?').bind(JSON.stringify(solutions), projectId).run();
      return {
        result: { ok: true, solutions },
        chip: { tool: name, label: `Set project type: ${solutions.join(', ')}`, ok: true },
      };
    }
    case 'verify_github': {
      let nextRepo: string | undefined;
      if (typeof args.repo === 'string' && args.repo.trim()) {
        const normalized = normalizeGitHubRepo(args.repo);
        if (!normalized) {
          return {
            result: { ok: false, error: 'bad_repo', detail: 'Expected a GitHub repository URL like https://github.com/owner/repo.' },
            chip: { tool: name, label: 'Invalid GitHub repository URL', ok: false },
            suggestedStep: 'github',
          };
        }
        if (actor.role !== 'admin') {
          const ownerRow = await env.DB.prepare('SELECT owner_user_id FROM projects WHERE id = ?')
            .bind(projectId)
            .first<{ owner_user_id: string | null }>();
          if (!ownerRow || ownerRow.owner_user_id !== actor.userId) {
            return {
              result: { ok: false, error: 'forbidden_repo_change', detail: 'Only the project owner or an admin can change the recorded repository URL.' },
              chip: { tool: name, label: 'Only owner/admin can change repo URL', ok: false },
              suggestedStep: 'github',
            };
          }
        }
        nextRepo = normalized;
      }
      const checked = await verifyProjectGitHub(env, projectId, {
        ...(nextRepo ? { repo: nextRepo } : {}),
        probeApi: true,
        persist: true,
        fetchImpl: deps.fetchImpl,
        getGitHubToken: deps.getGitHubToken,
      });
      if (!checked) return { result: { ok: false, error: 'not_found' } };
      return {
        result: checked,
        chip: {
          tool: name,
          label: checked.connected
            ? `Verified GitHub: ${checked.repoOwner}/${checked.repoName}`
            : `GitHub check: ${checked.reason.replace(/_/g, ' ')}`,
          ok: checked.connected,
        },
        suggestedStep: checked.connected ? undefined : 'github',
      };
    }
    case 'verify_integration': {
      const id = String(args.integrationId ?? '');
      const entry = integrationById.get(id);
      if (!entry) return { result: { ok: false, error: 'unknown_integration' } };
      if (!env.SESSION_SECRET) return { result: { ok: false, error: 'secrets_unavailable' } };
      const fieldNames = entry.fields.map((f) => f.name);
      const rows = (await env.DB.prepare(
        `SELECT name, value_enc FROM project_secrets WHERE project_id = ? AND name IN (${fieldNames.map(() => '?').join(', ')})`,
      )
        .bind(projectId, ...fieldNames)
        .all<{ name: string; value_enc: string }>()).results ?? [];
      const status = projectIntegrationStatus(entry, new Set(rows.map((r) => r.name)));
      if (!status.connected) {
        return {
          result: { ok: false, error: 'missing_fields', missing: status.missing },
          chip: { tool: name, label: `${entry.label}: missing ${status.missing.join(', ')}`, ok: false },
          suggestedStep: `integration:${id}`,
        };
      }
      const fields = Object.fromEntries(
        await Promise.all(rows.map(async (r) => [r.name, await openProjectSecret(env, projectId, r.name, r.value_enc)] as const)),
      );
      const checked = await verifyIntegration(id, fields, deps.fetchImpl ?? fetch);
      const msg = checked.ok ? checked.detail : checked.error;
      const safe = msg && !Object.values(fields).some((v) => v && msg.includes(v)) ? msg.slice(0, 512) : undefined;
      try {
        await env.DB.prepare(
          `INSERT INTO project_integration_checks (project_id, integration, ok, detail, checked_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(project_id, integration) DO UPDATE SET ok = excluded.ok, detail = excluded.detail, checked_at = excluded.checked_at`,
        )
          .bind(projectId, id, checked.ok ? 1 : 0, safe ?? (checked.ok ? 'verified' : 'verification_failed'), now())
          .run();
      } catch {
        // Ignore if table unavailable in minimal mocks.
      }
      return {
        result: checked.ok ? { ok: true, detail: safe ?? 'verified' } : { ok: false, error: safe ?? 'verification_failed' },
        chip: { tool: name, label: checked.ok ? `Verified ${entry.label}${safe ? ` (${safe})` : ''}` : `${entry.label} check failed`, ok: checked.ok },
        suggestedStep: checked.ok ? undefined : `integration:${id}`,
      };
    }
    case 'inspect_pipelines': {
      const pipelines = await inspectProjectPipelines(env, projectId, { fetchImpl: deps.fetchImpl, getGitHubToken: deps.getGitHubToken });
      return {
        result: pipelines ?? { error: 'not_found' },
        chip: {
          tool: name,
          label: pipelines?.hasCloudBuilds ? `Detected builds: ${pipelines.active.join(', ')}` : 'Checked Xcode Cloud & GitHub Actions',
          ok: true,
        },
        suggestedStep: 'pipelines',
      };
    }
    case 'create_xcode_cloud_workflow': {
      const out = await createXcodeCloudWorkflow(
        env,
        projectId,
        {
          name: typeof args.name === 'string' ? args.name : undefined,
          branch: typeof args.branch === 'string' ? args.branch : undefined,
          scheme: typeof args.scheme === 'string' ? args.scheme : undefined,
          containerFilePath: typeof args.containerFilePath === 'string' ? args.containerFilePath : undefined,
          testFlight: true,
        },
        { fetchImpl: deps.fetchImpl, getGitHubToken: deps.getGitHubToken },
      );
      return {
        result: out,
        chip: {
          tool: name,
          label: out.ok ? `Created Xcode Cloud workflow: ${out.workflow.name}` : 'Xcode Cloud workflow needs setup',
          ok: out.ok,
        },
        suggestedStep: 'pipelines',
      };
    }
    case 'file_setup_task': {
      const title = typeof args.title === 'string' ? args.title.trim().slice(0, 180) : '';
      const brief = typeof args.brief === 'string' ? args.brief.trim().slice(0, 4000) : '';
      if (!title || !brief) return { result: { error: 'title_and_brief_required' } };
      const project = await env.DB.prepare('SELECT id, solutions FROM projects WHERE id = ?').bind(projectId).first<{ id: string; solutions: string | null }>();
      if (!project) return { result: { error: 'not_found' } };
      const t = now();
      const settings = await getSettings(env);
      const row = await env.DB.prepare(
        `INSERT INTO tickets (user_id, project_id, title, status, kind, source, priority, requires, attention, created_at, updated_at)
         VALUES (?, ?, ?, 'new', 'system', 'dsh', ?, ?, 'auto', ?, ?) RETURNING id`,
      )
        .bind(actor.userId, project.id, title, settings.defaultPriority, JSON.stringify(requiresFor(parseSolutions(project.solutions))), t, t)
        .first<{ id: number }>();
      if (!row) return { result: { error: 'insert_failed' } };
      await env.DB.prepare(
        `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
        .bind(row.id, actor.role === 'admin' ? 'ali' : 'client', brief, actor.role === 'admin' ? 1 : 0, t)
        .run();
      return {
        result: { ok: true, ticketId: row.id, title },
        chip: { tool: name, label: `Drafted setup task #${row.id}: ${title}`, ok: true },
      };
    }
    case 'update_step_progress': {
      const focus = typeof args.focusStep === 'string' && args.focusStep.trim() ? args.focusStep.trim() : undefined;
      const skip = typeof args.skipStep === 'string' && args.skipStep.trim() ? args.skipStep.trim() : undefined;
      await updateOnboardingState(env, projectId, {
        ...(focus ? { currentStep: focus } : {}),
        ...(skip ? { skipStep: skip } : {}),
      });
      return {
        result: { ok: true, focusStep: focus ?? null, skipStep: skip ?? null },
        chip: skip ? { tool: name, label: `Skipped optional step (${skip})`, ok: true } : undefined,
        suggestedStep: focus,
      };
    }
    case 'remember_house_rule': {
      const rule = typeof args.rule === 'string' ? args.rule.trim().replace(/\s+/g, ' ').slice(0, 240) : '';
      if (!rule) return { result: { error: 'rule_required' } };
      const saved = await appendProjectHouseRule(env, projectId, rule);
      if (!saved.ok) return { result: { error: saved.error } };
      return {
        result: { ok: true, rule, totalRules: saved.rules.length },
        chip: { tool: name, label: `Saved house rule: ${rule.slice(0, 64)}${rule.length > 64 ? '…' : ''}`, ok: true },
      };
    }
    default:
      return { result: { error: `unknown_tool_${name}` } };
  }
}

function onboardingSystemPrompt(snapshot: OnboardingSnapshot, actor: OnboardingActor, activeStepId: string): string {
  const activeStep = snapshot.steps.find((s) => s.id === activeStepId) ?? snapshot.steps[0];
  return `You are PTech’s dedicated project onboarding guide for “${snapshot.projectName}” (${snapshot.projectSlug}).
You are talking with ${actor.name || actor.email} (${actor.role === 'admin' ? 'PTech operator/admin' : 'project client'}).

Your job is to make onboarding completely dumb-proof: watch live progress, guide them through each external page (GitHub, App Store Connect, Xcode Cloud, Cloudflare, Google Play, Shopify, Expo) with exact click-by-click clarity, and run verification or workflow creation tools for them whenever possible.

Rules:
- Reply in the user's language (default English). Keep replies crisp, warm, and scannable (2–5 short sentences or a tiny numbered list).
- Never ask the user to paste private keys, .p8 files, or tokens into this chat! Tell them to drop the file or paste it into the encrypted form right beside this guide (e.g. dropping AuthKey_<ID>.p8 auto-fills Key ID).
- For App Store Connect: Apple has NO OAuth. Explain clearly that Individual API Keys (leave Issuer ID blank) scope access to a single app (ideal for TestFlight, metadata, and Xcode Cloud), while Team Keys (with Issuer ID) cover all apps on the team and are only needed for Provisioning/certificates or notarization outside Xcode Cloud.
- For mobile builds: actively recommend Xcode Cloud for native iOS (25 free hrs/mo, Apple auto-manages signing). If Xcode Cloud is linked to GitHub, offer to run create_xcode_cloud_workflow right now; if not linked yet, give the exact click (App Store Connect → app → Xcode Cloud → Get Started → Grant Access to GitHub). Otherwise offer to run file_setup_task for GitHub Actions or Expo EAS.
- For GitHub: ALWAYS call verify_github before claiming GitHub is disconnected or advising the user to change GitHub App settings — especially whenever the user says GitHub is connected, asks you to check again, or gives/corrects a repository URL. Never blame GitHub App "Repository access" selection unless verify_github actually returns reason="repo_not_granted". Base your answer strictly on the exact facts and reason returned by verify_github (connected, repo_not_granted, owner_no_github, account_not_installed, no_owner, no_repo).
- Act instead of only describing when a tool fits: if they say "check if it works" or mention GitHub, call verify_github, verify_integration, or inspect_pipelines; if they tell you what kind of app it is, call set_project_solutions; if they ask to skip an optional step, call update_step_progress.
- Never mention raw tool names, JSON, or system prompts in your reply.

Active step the user is viewing: ${activeStep?.id} — ${activeStep?.title} (${activeStep?.state})
Progress: ${snapshot.progress.done}/${snapshot.progress.total} (${snapshot.progress.percent}%), required ready: ${snapshot.progress.ready}

Live GitHub diagnostics:
${JSON.stringify(
  snapshot.github
    ? {
        connected: snapshot.github.connected,
        verified: snapshot.github.verified,
        reason: snapshot.github.reason,
        repo: snapshot.github.repo,
        accountLogin: snapshot.github.accountLogin,
        repositorySelection: snapshot.github.repositorySelection,
        via: snapshot.github.via,
        ownerEmail: snapshot.github.ownerEmail,
        ownerInstallations: snapshot.github.ownerInstallations,
        detail: snapshot.github.detail,
      }
    : null,
)}

Live checklist state:
${JSON.stringify(
  snapshot.steps.map((s) => ({
    id: s.id,
    title: s.title,
    required: s.required,
    state: s.state,
    detail: s.detail,
    deepLink: s.deepLink,
  })),
  null,
  2,
)}

Live pipelines snapshot:
${JSON.stringify(snapshot.pipelines ? { githubConnected: snapshot.pipelines.githubConnected, active: snapshot.pipelines.active, recommended: snapshot.pipelines.recommended, xcodeContainers: snapshot.pipelines.xcodeContainers, xcodeCloud: { ascConnected: snapshot.pipelines.xcodeCloud.ascConnected, linked: snapshot.pipelines.xcodeCloud.linked, workflows: snapshot.pipelines.xcodeCloud.workflows.length, error: snapshot.pipelines.xcodeCloud.error }, githubActions: snapshot.pipelines.githubActions } : null)}`;
}

/** Deterministic helpful answer when DEEPSEEK_API_KEY is absent so onboarding never dead-ends. */
function fallbackOnboardingReply(snapshot: OnboardingSnapshot, activeStepId: string, userMessage: string): { reply: string; suggestedStep: string } {
  const step = snapshot.steps.find((s) => s.id === activeStepId) ?? snapshot.steps.find((s) => s.id === snapshot.nextStepId) ?? snapshot.steps[0];
  const lower = userMessage.toLowerCase();
  if (lower.includes('github') || lower.includes('repo')) {
    const gh = snapshot.github;
    if (gh) {
      return {
        reply: gh.detail,
        suggestedStep: gh.connected ? snapshot.nextStepId : 'github',
      };
    }
  }
  if (lower.includes('individual') || lower.includes('team key') || lower.includes('oauth')) {
    return {
      reply:
        'Apple does not offer OAuth for App Store Connect — it uses a .p8 API key instead. For single-app access (recommended with Xcode Cloud and TestFlight), create an Individual API Key under Users & Access → Integrations → App Store Connect API → Individual Keys and leave Issuer ID blank. Drop the downloaded AuthKey_<ID>.p8 file into the form beside this guide and your Key ID will fill in automatically.',
      suggestedStep: 'integration:app-store-connect',
    };
  }
  if (lower.includes('xcode') || lower.includes('github actions') || lower.includes('ci') || lower.includes('build')) {
    return {
      reply:
        'For iOS apps, Xcode Cloud is the easiest option: it includes 25 free compute hours/month and Apple handles signing automatically. Grant GitHub access once under App Store Connect → Xcode Cloud → Get Started, come back and click Refresh, and PTech can create your TestFlight workflow in one click — or click Set up GitHub Actions to draft a workflow PR instead.',
      suggestedStep: 'pipelines',
    };
  }
  const next = snapshot.steps.find((s) => s.id === snapshot.nextStepId) ?? step;
  return {
    reply: `You are at ${snapshot.progress.percent}% setup (${snapshot.progress.done} of ${snapshot.progress.total} steps). Right now focus on “${next.title}”: ${next.detail}${next.steps[0] ? ` First step: ${next.steps[0]}` : ''}`,
    suggestedStep: next.id,
  };
}

export async function chatProjectOnboarding(
  env: Env,
  projectId: string,
  actor: OnboardingActor,
  rawMessage: string,
  options: { stepId?: string } = {},
  deps: OnboardingDeps = {},
): Promise<{
  ok: true;
  reply: string;
  actions: OnboardingActionChip[];
  suggestedStep: string | null;
  onboarding: OnboardingSnapshot;
} | { ok: false; error: string; status?: number }> {
  const text = String(rawMessage ?? '').trim().slice(0, MAX_MSG_CHARS);
  if (!text) return { ok: false, error: 'empty_message', status: 400 };

  const initial = await buildProjectOnboarding(env, projectId, actor.role, deps);
  if (!initial) return { ok: false, error: 'not_found', status: 404 };

  const activeStepId = options.stepId && initial.steps.some((s) => s.id === options.stepId)
    ? options.stepId
    : initial.activeStepId;

  if (options.stepId && initial.steps.some((s) => s.id === options.stepId)) {
    await updateOnboardingState(env, projectId, { currentStep: options.stepId });
  }

  const ts = now();
  await env.DB.prepare(
    `INSERT INTO project_onboarding_messages (project_id, role, actor_role, author_name, body, created_at)
     VALUES (?, 'user', ?, ?, ?, ?)`,
  )
    .bind(projectId, actor.role, actor.name ?? actor.email, text, ts)
    .run();

  const chatFn = deps.chatImpl ?? defaultChat;
  const actions: OnboardingActionChip[] = [];
  let suggestedStep: string | null = null;
  let finalReply = '';

  const messages: ChatMessage[] = [
    { role: 'system', content: onboardingSystemPrompt(initial, actor, activeStepId) },
    ...initial.messages.slice(-16).map((m) => ({
      role: (m.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
      content: m.body,
    })),
    { role: 'user', content: text },
  ];

  let toolsUsed = 0;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const out = await chatFn(env, messages, ONBOARDING_TOOLS);
    if (!out.message) {
      const fb = fallbackOnboardingReply(initial, activeStepId, text);
      finalReply = fb.reply;
      suggestedStep = suggestedStep ?? fb.suggestedStep;
      break;
    }
    const msg = out.message;
    messages.push(msg);
    const calls = msg.tool_calls ?? [];
    if (!calls.length) {
      finalReply = (msg.content ?? '').trim();
      break;
    }
    for (const call of calls) {
      if (toolsUsed >= MAX_TOOLS) {
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: 'tool_limit_reached' }) });
        continue;
      }
      toolsUsed += 1;
      const ran = await runTool(env, projectId, actor, call.function.name, call.function.arguments, deps);
      if (ran.chip) actions.push(ran.chip);
      if (ran.suggestedStep) suggestedStep = ran.suggestedStep;
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(ran.result) });
    }
  }

  if (!finalReply) {
    const fb = fallbackOnboardingReply(initial, activeStepId, text);
    finalReply = fb.reply;
    suggestedStep = suggestedStep ?? fb.suggestedStep;
  }

  const refreshed = (await buildProjectOnboarding(env, projectId, actor.role, deps)) ?? initial;
  if (!suggestedStep && refreshed.nextStepId !== activeStepId) {
    suggestedStep = refreshed.nextStepId;
  }

  await env.DB.prepare(
    `INSERT INTO project_onboarding_messages (project_id, role, actor_role, author_name, body, actions_json, suggested_step, created_at)
     VALUES (?, 'assistant', 'assistant', 'PTech Onboarding Guide', ?, ?, ?, ?)`,
  )
    .bind(
      projectId,
      finalReply.slice(0, MAX_MSG_CHARS),
      actions.length ? JSON.stringify(actions) : null,
      suggestedStep,
      now(),
    )
    .run();

  const finalSnapshot = (await buildProjectOnboarding(env, projectId, actor.role, deps)) ?? refreshed;
  return {
    ok: true,
    reply: finalReply,
    actions,
    suggestedStep,
    onboarding: finalSnapshot,
  };
}

/* —————————————— Project Memory ("Remember this rule") + Captain 1-line steer —————————————— */

const MAX_HOUSE_RULES = 25;

export async function appendProjectHouseRule(
  env: Env,
  projectId: string,
  rawRule: string,
): Promise<{ ok: true; rule: string; rules: string[]; alreadyPresent: boolean } | { ok: false; error: string }> {
  const rule = rawRule.trim().replace(/\s+/g, ' ').slice(0, 240);
  if (!rule) return { ok: false, error: 'rule_required' };
  const row = await env.DB.prepare('SELECT id, house_rules FROM projects WHERE id = ?')
    .bind(projectId)
    .first<{ id: string; house_rules: string | null }>();
  if (!row) return { ok: false, error: 'not_found' };
  const existing = parseHouseRules(row.house_rules);
  if (existing.some((r) => r.toLowerCase() === rule.toLowerCase())) {
    return { ok: true, rule, rules: existing, alreadyPresent: true };
  }
  const next = [...existing, rule].slice(-MAX_HOUSE_RULES);
  await env.DB.prepare('UPDATE projects SET house_rules = ? WHERE id = ?').bind(JSON.stringify(next), projectId).run();
  return { ok: true, rule, rules: next, alreadyPresent: false };
}

export interface CaptainSteerResult {
  ok: true;
  action: 'approved' | 'dismissed' | 'remembered' | 'watchmen' | 'queued';
  summary: string;
  ticketId?: number;
  rule?: string;
}

/**
 * Capy-inspired Captain 1-line steer: accepts concise executive commands right
 * from the Project Overview or Client Portal digest strip:
 *   - "approve #42" / "merge #42"  → approves/queues ticket #42 on this project
 *   - "dismiss #42" / "hold #42"   → dismisses/declines ticket #42
 *   - "remember: <rule>"           → appends a permanent House Rule
 *   - "run watchmen" / "check health" → runs Watchmen checks immediately
 *   - any other sentence           → files a focused request on this project
 */
export async function steerProjectCaptain(
  env: Env,
  projectId: string,
  actor: OnboardingActor & { projectRole?: 'owner' | 'approver' | 'reporter' | null },
  rawCommand: string,
): Promise<CaptainSteerResult | { ok: false; error: string; status?: number }> {
  const command = rawCommand.trim().replace(/\s+/g, ' ').slice(0, 1000);
  if (!command) return { ok: false, error: 'empty_command', status: 400 };

  const project = await env.DB.prepare('SELECT id, name, solutions, protected_areas, owner_user_id FROM projects WHERE id = ?')
    .bind(projectId)
    .first<{ id: string; name: string; solutions: string | null; protected_areas: string | null; owner_user_id: string | null }>();
  if (!project) return { ok: false, error: 'not_found', status: 404 };

  const isAdmin = actor.role === 'admin';
  const canDecide = isAdmin || actor.projectRole !== 'reporter';
  const t = now();

  // 1. "remember: <rule>" / "rule: <rule>" / "from now on, <rule>"
  const rememberMatch = /^(?:remember(?:\s+that)?|rule|house\s+rule)\s*[:,-]?\s+(.+)$/i.exec(command)
    ?? /^(from\s+now\s+on[\s,:]+.+)$/i.exec(command);
  if (rememberMatch) {
    if (!canDecide) return { ok: false, error: 'forbidden', status: 403 };
    const saved = await appendProjectHouseRule(env, projectId, rememberMatch[1]);
    if (!saved.ok) return { ok: false, error: saved.error, status: 400 };
    return {
      ok: true,
      action: 'remembered',
      rule: saved.rule,
      summary: saved.alreadyPresent
        ? `Already in House Rules: “${saved.rule}”.`
        : `Saved to House Rules (${saved.rules.length} active): “${saved.rule}”.`,
    };
  }

  // 2. "approve #42" / "ok #42" / "ship #42"
  const approveMatch = /^(?:approve|ok|accept|queue|go\s+ahead(?:\s+with)?)\s+#?(\d+)\b/i.exec(command);
  if (approveMatch) {
    if (!canDecide) return { ok: false, error: 'forbidden', status: 403 };
    const ticketId = Number(approveMatch[1]);
    const ticket = await env.DB.prepare('SELECT id, title, status, proposed FROM tickets WHERE id = ? AND project_id = ?')
      .bind(ticketId, projectId)
      .first<{ id: number; title: string; status: string; proposed: number }>();
    if (!ticket) return { ok: false, error: 'ticket_not_found', status: 404 };
    const nextStatus = isAdmin && ticket.status === 'new' ? 'approved' : ticket.status === 'declined' ? 'new' : ticket.status;
    await env.DB.prepare('UPDATE tickets SET proposed = 0, status = ?, updated_at = ? WHERE id = ?')
      .bind(nextStatus, t, ticketId)
      .run();
    await env.DB.prepare(
      `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 0, ?)`,
    )
      .bind(ticketId, `${actor.name || actor.email} approved via Captain steer.`, t)
      .run();
    return {
      ok: true,
      action: 'approved',
      ticketId,
      summary: `Approved #${ticketId} (${ticket.title}).`,
    };
  }

  // 3. "dismiss #42" / "hold #42" / "decline #42"
  const dismissMatch = /^(?:dismiss|decline|hold|skip|cancel|close)\s+#?(\d+)\b/i.exec(command);
  if (dismissMatch) {
    if (!canDecide) return { ok: false, error: 'forbidden', status: 403 };
    const ticketId = Number(dismissMatch[1]);
    const ticket = await env.DB.prepare('SELECT id, title FROM tickets WHERE id = ? AND project_id = ?')
      .bind(ticketId, projectId)
      .first<{ id: number; title: string }>();
    if (!ticket) return { ok: false, error: 'ticket_not_found', status: 404 };
    await env.DB.prepare(`UPDATE tickets SET status = 'declined', proposed = 0, updated_at = ? WHERE id = ?`)
      .bind(t, ticketId)
      .run();
    await env.DB.prepare(
      `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 0, ?)`,
    )
      .bind(ticketId, `${actor.name || actor.email} dismissed via Captain steer.`, t)
      .run();
    return {
      ok: true,
      action: 'dismissed',
      ticketId,
      summary: `Dismissed #${ticketId} (${ticket.title}).`,
    };
  }

  // 4. "run watchmen" / "check health"
  if (/^(?:run\s+watchmen|check\s+(?:site|project|health)|watchmen\s+run)\b/i.test(command)) {
    if (!canDecide) return { ok: false, error: 'forbidden', status: 403 };
    const runs = await runProjectWatchmen(env, { projectId });
    const first = runs[0];
    const summary = first
      ? `Checked ${first.checksRun} area${first.checksRun === 1 ? '' : 's'} · ${first.created} proposal${first.created === 1 ? '' : 's'} created.`
      : 'Watchmen are off for this project — turn them on under Setup → Watchmen.';
    return { ok: true, action: 'watchmen', summary };
  }

  // 5. Fallback: file a focused request on this project.
  const stripped = command.replace(/^(?:do|ship|fix|build|add|request)\s*[:,-]?\s+/i, '').trim() || command;
  const title = stripped.slice(0, 120);
  const settings = await getSettings(env);
  const areas = parseProtectedAreas(project.protected_areas);
  const packet = buildDefaultWorkPacket({ title, body: stripped, protectedAreas: areas });
  const isProposed = !isAdmin && actor.projectRole === 'reporter' ? 1 : 0;
  const status = isAdmin && /^(?:do|ship)\s*[:,-]/i.test(command) ? 'approved' : 'new';
  const kind = isAdmin ? 'system' : 'client';
  const row = await env.DB.prepare(
    `INSERT INTO tickets (user_id, project_id, title, status, kind, source, priority, requires, attention, proposed, work_packet, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      actor.userId,
      project.id,
      title,
      status,
      kind,
      isAdmin ? 'dsh' : 'portal',
      settings.defaultPriority,
      JSON.stringify(requiresFor(parseSolutions(project.solutions))),
      isProposed,
      JSON.stringify(packet),
      t,
      t,
    )
    .first<{ id: number }>();
  if (!row) return { ok: false, error: 'insert_failed', status: 500 };
  await env.DB.prepare(
    `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(row.id, isAdmin ? 'ali' : 'client', stripped, isAdmin ? 1 : 0, t)
    .run();
  return {
    ok: true,
    action: 'queued',
    ticketId: row.id,
    summary: isProposed
      ? `Proposed #${row.id}: ${title}`
      : status === 'approved'
        ? `Queued & approved #${row.id}: ${title}`
        : `Created request #${row.id}: ${title}`,
  };
}

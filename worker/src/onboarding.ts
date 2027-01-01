/*
 * Project Onboarding Guide & Dedicated Onboarding Agent.
 *
 * Extends setup.ts, solutions.ts, integrations.ts, pipelines.ts and hosting.ts
 * with two cooperating layers:
 *   1. A pure step graph (`deriveOnboarding`): facts in, snapshot out, no
 *      reads and no writes. `buildProjectOnboarding` gathers the facts from
 *      D1 and adds the per-person view state and the chat history. A GET
 *      never writes onboarding state; write handlers call
 *      `afterProjectFactsChanged` to stamp or clear `completed_at`.
 *   2. Dedicated conversational onboarding agent (`chatProjectOnboarding`)
 *      using the Worker's DeepSeek tool-calling engine (same pattern as
 *      intake.ts) with persistent message history and scoped project tools.
 *
 * Tables (migrations 0058 and 0062, never created at runtime):
 *   project_onboarding_state  project truth: skipped_steps, completed_at
 *   onboarding_view           per person: current_step, dismissed
 *   project_onboarding_messages  the guide conversation
 */
import { buildDefaultWorkPacket, parseHouseRules, parseProtectedAreas } from './factory.ts';
import { normalizeGitHubRepo, verifyProjectGitHub, type GitHubVerificationResult, type GitHubVerifyReason } from './ghapp.ts';
import { deriveEveryAppSteps, EVERYAPP_STEP_IDS } from './everyapp.ts';
import { describeTarget, readDeployTarget, type DeployTarget } from './hosting.ts';
import { verifyIntegration } from './integrations.ts';
import { portalLinks } from './links.ts';
import { createXcodeCloudWorkflow, inspectProjectPipelines, type ProjectPipelines } from './pipelines.ts';
import { openProjectSecret } from './projectAccess.ts';
import { projectRunActive } from './runGuard.ts';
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
  runtimeFor,
  type Integration,
} from './solutions.ts';

const MAX_ROUNDS = 5;
const MAX_TOOLS = 12;
const MAX_MSG_CHARS = 4000;
const MAX_HISTORY = 40;

/* ——————————————————————— Types ——————————————————————— */

export type StepState = 'done' | 'active' | 'warning' | 'error' | 'skipped' | 'todo' | 'blocked';

/** Who has to act for a step to move: the viewer, PTech, or the project owner. */
export type StepActor = 'you' | 'ptech' | 'owner';

export interface OnboardingStepAction {
  id: string;
  label: string;
  kind: 'link' | 'modal' | 'action';
  target?: string;
}

export interface OnboardingStep {
  id: string;
  kind: 'solutions' | 'owner' | 'github' | 'integration' | 'hosting' | 'everyapp' | 'pipelines' | 'ready';
  title: string;
  summary: string;
  required: boolean;
  state: StepState;
  actor: StepActor;
  blockedBy?: string | null;
  reasonCode?: string | null;
  actions?: OnboardingStepAction[];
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

/**
 * Who is looking. `client` is the v1 value; it reads as `owner` unless the
 * caller passes a user id, in which case `buildProjectOnboarding` resolves it
 * to `owner`, `member` or `trusted_dev`.
 */
export type OnboardingViewer = 'admin' | 'owner' | 'member' | 'trusted_dev' | 'client';
export type IntakeState = 'idle' | 'working' | 'done' | 'failed';

export interface OnboardingProgress {
  /** Steps that are truly done. Skipped steps are never counted here. */
  done: number;
  skipped: number;
  /** Steps in the graph, excluding `ready`. */
  total: number;
  requiredDone: number;
  requiredTotal: number;
  /** done / (total - skipped), 0..100. */
  percent: number;
  ready: boolean;
}

export interface OnboardingSnapshot {
  projectId: string;
  projectName: string;
  projectSlug: string;
  solutions: string[];
  viewer: Exclude<OnboardingViewer, 'client'>;
  readOnly: boolean;
  progress: OnboardingProgress;
  steps: OnboardingStep[];
  nextStepId: string;
  activeStepId: string;
  /** `step_removed` when the step this person had open left the graph. */
  notice?: 'step_removed' | null;
  intakeState?: IntakeState;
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

export interface OnboardingProjectFacts {
  id: string;
  name: string;
  slug: string;
  kind?: string;
  repo: string | null;
  repo_error: string | null;
  solutions: string | null;
  owner_user_id: string | null;
  github_installation_id: number | null;
  deploy_target: string | null;
}

export interface OnboardingSiteFacts {
  id: string;
  name: string | null;
  slug: string | null;
  state: string;
  host: string | null;
  custom_domain: string | null;
  cloudflare_production_url: string | null;
}

export interface OnboardingCheckFacts {
  integration: string;
  ok: number;
  detail: string | null;
  checked_at: number;
}

/** One of the owner's Cloudflare grants, as onboarding needs it. */
export interface OwnerCloudflareGrant {
  id: number;
  accounts: { id: string; name?: string | null }[];
  lapsed: boolean;
  revoked: boolean;
}

/** Everything the step graph depends on. Reading these is the caller's job. */
export interface OnboardingFacts {
  project: OnboardingProjectFacts;
  githubDiag?: GitHubVerificationResult | null;
  secretNames?: Iterable<string>;
  checks?: OnboardingCheckFacts[];
  sites?: OnboardingSiteFacts[];
  pipelines?: ProjectPipelines | null;
  ticketCount?: number;
  skippedSteps?: Iterable<string>;
  /** The owner's Cloudflare grants. `null` means not read (no adopted connection to check). */
  ownerCloudflare?: OwnerCloudflareGrant[] | null;
  /** Integrations whose last verification was dropped because the credentials changed mid-check. */
  credentialsChanged?: Iterable<string>;
  intakeState?: IntakeState;
  links?: { connections: string; project: string };
  /** The clock, unix seconds (default `now()`): makes staleness testable without a stub. */
  now?: number;
}

export interface DerivedOnboarding {
  viewer: Exclude<OnboardingViewer, 'client'>;
  readOnly: boolean;
  solutions: string[];
  steps: OnboardingStep[];
  nextStepId: string;
  progress: OnboardingProgress;
  ready: boolean;
  intakeState: IntakeState;
}

interface ProjectStateRow {
  project_id: string;
  current_step: string | null;
  dismissed: number;
  skipped_steps: string | null;
  completed_at: number | null;
  updated_at: number;
}

interface ViewRow {
  current_step: string | null;
  dismissed: number;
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

/* ——————————————————————— Solutions capability table ——————————————————————— */

/**
 * What each kind of work needs from onboarding. Every `SOLUTION_CATALOG` id
 * has a row (a unit test holds this); an unknown id needs nothing.
 *   code   — a GitHub repository the agents read and push
 *   web    — web delivery, so a hosting target is required (rule #4)
 *   mobile — automated cloud builds for app stores
 */
export interface SolutionCapabilities {
  code: boolean;
  web: boolean;
  mobile: boolean;
}

export const SOLUTION_CAPABILITIES: Readonly<Record<string, SolutionCapabilities>> = Object.freeze({
  web: { code: true, web: true, mobile: false },
  shopify: { code: true, web: false, mobile: false },
  'mobile-ios': { code: true, web: false, mobile: true },
  'mobile-android': { code: true, web: false, mobile: true },
  'mobile-cross': { code: true, web: false, mobile: true },
  'app-release': { code: true, web: false, mobile: true },
  server: { code: true, web: false, mobile: false },
  aws: { code: true, web: false, mobile: false },
  gcp: { code: true, web: false, mobile: false },
  'ai-workspace': { code: false, web: false, mobile: false },
  watchmen: { code: true, web: false, mobile: false },
  // EveryApp: the app repo is code, the Gateway is web delivery (rule 4: a
  // hosting target is required), and nothing ships to an app store.
  'everyapp-gateway': { code: true, web: true, mobile: false },
  'everyapp-app': { code: true, web: true, mobile: false },
});

const NO_CAPABILITIES: SolutionCapabilities = { code: false, web: false, mobile: false };

/** The union of capabilities for a list of solutions. `[]` needs nothing. */
export function capabilitiesFor(solutions: readonly string[]): SolutionCapabilities {
  const out = { ...NO_CAPABILITIES };
  for (const id of solutions) {
    const row = SOLUTION_CAPABILITIES[id] ?? NO_CAPABILITIES;
    out.code ||= row.code;
    out.web ||= row.web;
    out.mobile ||= row.mobile;
  }
  return out;
}

/** Step ids the graph can contain for these solutions (the owner step included). */
export function onboardingStepIdsFor(solutions: readonly string[]): string[] {
  const clean = cleanSolutions([...solutions]);
  const caps = capabilitiesFor(clean);
  return [
    'solutions',
    'owner',
    ...(caps.code ? ['github'] : []),
    ...integrationsFor(clean).map((ref) => `integration:${ref.id}`),
    ...(caps.web ? ['hosting'] : []),
    ...(runtimeFor(clean) === 'everyapp' ? [...EVERYAPP_STEP_IDS] : []),
    ...(caps.mobile ? ['pipelines'] : []),
    'ready',
  ];
}

/** Steps that may be skipped for these solutions: optional integrations and pipelines. */
function skippableStepIdsFor(solutions: readonly string[]): Set<string> {
  const clean = cleanSolutions([...solutions]);
  const ids = new Set(integrationsFor(clean).filter((ref) => ref.optional).map((ref) => `integration:${ref.id}`));
  if (capabilitiesFor(clean).mobile) ids.add('pipelines');
  return ids;
}

/** `skipped` without the ids that cannot be skipped for these solutions. Pure. */
export function pruneSkippedSteps(skipped: Iterable<string>, solutions: readonly string[]): string[] {
  const allowed = skippableStepIdsFor(solutions);
  return [...new Set(skipped)].filter((id) => allowed.has(id));
}

/* ——————————————————————— Helpers ——————————————————————— */

const integrationById = new Map(INTEGRATION_CATALOG.map((entry) => [entry.id, entry]));

export const INTEGRATION_DEEP_LINKS: Record<string, { url: string; label: string; visual: string }> = {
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

function isMissingTable(err: unknown, table: string): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such table/i.test(msg) && msg.includes(table);
}

/**
 * @deprecated The onboarding tables come from migrations 0058 and 0062. This
 * stub does nothing and stays only so old imports keep compiling; remove the
 * call site and then this export.
 */
export async function ensureOnboardingTables(_env: Env): Promise<void> {}

/** @deprecated Nothing is cached any more; kept for old tests. */
export function __resetOnboardingCacheForTests(): void {}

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

const act = (id: string, label: string, kind: OnboardingStepAction['kind'], target?: string): OnboardingStepAction =>
  target === undefined ? { id, label, kind } : { id, label, kind, target };

/* ——————————————————————— GitHub reasons ——————————————————————— */

interface GitHubCopy {
  state: StepState;
  detail: string;
  steps: string[];
  actions: OnboardingStepAction[];
}

/**
 * Copy, state and recovery controls for each of the eight `ghapp.ts` reasons.
 * `reasonCode` on the step is the reason itself, so each one is distinct.
 */
function githubCopy(
  reason: GitHubVerifyReason,
  diag: GitHubVerificationResult | null,
  project: OnboardingProjectFacts,
  viewer: Exclude<OnboardingViewer, 'client'>,
  connections: string,
): GitHubCopy {
  const repo = diag?.repo ?? project.repo ?? '';
  const repoName = diag?.repoName ?? repo;
  const repoOwner = diag?.repoOwner ?? 'the repository owner';
  const admin = viewer === 'admin';
  const owner = viewer === 'owner';
  const verify = act('verify_github', 'Check GitHub again', 'action', 'verify_github');
  const setRepo = act('set_repo', admin ? 'Set repository' : 'Change repository', 'modal', 'repo');
  const askPtech = act('ask_ptech', 'Ask PTech for help', 'action', 'chat');
  const askOwner = act('ask_owner', 'Ask the project owner', 'action', 'chat');
  const connect = act('connect_github', 'Connect GitHub', 'link', connections);
  const installSettings = act('grant_repo', 'Open GitHub App settings', 'link', 'https://github.com/settings/installations');

  switch (reason) {
    case 'connected':
      return {
        state: 'done',
        detail: diag?.detail || `Connected: ${repo}`,
        steps: ['PTech can read this repository and push branches to it.'],
        actions: admin || owner ? [act('manage_repo', 'Manage repository', 'modal', 'repo'), verify] : [verify],
      };
    case 'no_repo':
      return {
        state: 'todo',
        detail: 'No repository is recorded for this project yet.',
        steps: [
          'Open Connections in PTech and click Connect GitHub (uses the official GitHub App — never paste a token).',
          'Choose “Only select repositories” and pick this project’s repository, then click Install & Authorize.',
          'Return here — PTech detects the repo automatically and checks your project files.',
        ],
        actions: admin ? [setRepo, connect] : owner ? [connect, setRepo, askPtech] : [askOwner, askPtech],
      };
    case 'not_github_url':
      return {
        state: 'error',
        detail: `The recorded repository (${repo}) is not a GitHub address. PTech agents work from GitHub repositories only.`,
        steps: [
          'If the code is on GitHub, record its address (https://github.com/owner/name).',
          'If it lives on GitLab, Bitbucket or a server, ask PTech to move it to GitHub for you.',
        ],
        actions: admin ? [setRepo] : owner ? [setRepo, askPtech] : [askOwner, askPtech],
      };
    case 'repo_not_granted':
      return {
        state: 'error',
        detail: diag?.detail || `The PTech GitHub App cannot see ${repoName}.`,
        steps: [
          `Open GitHub → Settings → Applications → PTech GitHub App → Configure for @${diag?.accountLogin ?? repoOwner}.`,
          `Under Repository access, make sure ${repoName} is included (or select All repositories) and click Save.`,
          'Return here and click Check GitHub again.',
        ],
        actions: admin || owner ? [installSettings, verify] : [askOwner, verify],
      };
    case 'github_error':
      return {
        state: 'error',
        detail: project.repo_error
          ? `GitHub access error: ${project.repo_error}`
          : diag?.detail || 'GitHub answered with an error while checking this repository.',
        steps: [
          'This is usually temporary on GitHub’s side. Wait a minute and click Check GitHub again.',
          'If it keeps failing, ask PTech — we will look at the error for you.',
        ],
        actions: [verify, askPtech],
      };
    case 'no_owner':
      return {
        state: 'blocked',
        detail: 'PTech is assigning an owner. GitHub uses the owner’s connection, so it waits for that.',
        steps: ['PTech attaches the person whose accounts this project uses, then GitHub can be connected.'],
        actions: admin ? [act('assign_owner', 'Assign owner', 'modal', 'people')] : [askPtech],
      };
    case 'owner_no_github':
      return {
        state: 'warning',
        detail: owner
          ? 'You have not connected GitHub to PTech yet.'
          : `The project owner${diag?.ownerEmail ? ` (${diag.ownerEmail})` : ''} has not connected GitHub to PTech yet.`,
        steps: [
          `Open Connections in PTech signed in as ${owner ? 'yourself' : diag?.ownerEmail ?? 'the project owner'} and click Connect GitHub.`,
          `Install the PTech GitHub App on @${repoOwner} and select ${repoName}.`,
          'Return here and click Check GitHub again.',
        ],
        actions: owner ? [connect, verify] : admin ? [act('invite_owner', 'Remind the owner', 'action', 'invite'), verify] : [askOwner],
      };
    case 'account_not_installed':
      return {
        state: 'warning',
        detail: `The PTech GitHub App is not installed on @${repoOwner}, where ${repoName} lives.`,
        steps: [
          `Open Connections in PTech signed in as ${owner ? 'yourself' : diag?.ownerEmail ?? 'the project owner'} (or connect PTech’s agency account if the repo lives under @${repoOwner}).`,
          `Install the PTech GitHub App on @${repoOwner} and select ${repoName}.`,
          'Return here and click Check GitHub again.',
        ],
        actions: owner || admin ? [connect, verify] : [askOwner],
      };
  }
}

/** The reason for a project when no live diagnosis exists. */
function fallbackGitHubReason(project: OnboardingProjectFacts): GitHubVerifyReason {
  if (!project.repo) return 'no_repo';
  if (project.repo_error) return 'github_error';
  if (!/github\.com[/:]/i.test(project.repo) && !/^[\w.-]+\/[\w.-]+$/.test(project.repo)) return 'not_github_url';
  if (!project.owner_user_id) return 'no_owner';
  return project.github_installation_id ? 'connected' : 'account_not_installed';
}

/* ——————————————————————— The pure step graph ——————————————————————— */

function normalizeViewer(viewer: OnboardingViewer): Exclude<OnboardingViewer, 'client'> {
  return viewer === 'client' ? 'owner' : viewer;
}

function siteUrl(site: OnboardingSiteFacts): string | null {
  if (site.custom_domain) return `https://${site.custom_domain}`;
  return site.cloudflare_production_url || (site.slug ? `https://${site.slug}.ptechsolutions.dev` : null);
}

/**
 * The onboarding step graph for one viewer. Pure: facts in, graph out.
 *
 * Rules (see ptech-v2-plan §3.4):
 *   - `owner` is in every graph while the project has none. Non-admins see it
 *     as PTech's job (blocked); the steps that need the owner's credentials
 *     are blocked and not required for them.
 *   - Which steps exist comes from `SOLUTION_CAPABILITIES`; `[]` gives only
 *     `solutions` (+ `owner`) + `ready`.
 *   - `hosting` is required for web delivery and is done only with a target
 *     and, when the target names a connection, a live owner grant covering
 *     the account.
 *   - `progress.done` counts done steps only; `skipped` is separate.
 */
export function deriveOnboarding(facts: OnboardingFacts, viewerIn: OnboardingViewer): DerivedOnboarding {
  const viewer = normalizeViewer(viewerIn);
  const admin = viewer === 'admin';
  const readOnly = viewer === 'trusted_dev';
  const canAct = !readOnly;
  const project = facts.project;
  const solutions = parseSolutions(project.solutions);
  const caps = capabilitiesFor(solutions);
  const links = facts.links ?? { connections: '/portal/#/connections', project: `/portal/#/project/${project.id}` };
  const secretNames = new Set(facts.secretNames ?? []);
  const checkById = new Map((facts.checks ?? []).map((r) => [r.integration, r]));
  const raced = new Set(facts.credentialsChanged ?? []);
  const sites = facts.sites ?? [];
  const pipelines = facts.pipelines ?? null;
  const skippable = skippableStepIdsFor(solutions);
  const skipped = new Set([...(facts.skippedSteps ?? [])].filter((id) => skippable.has(id)));
  const ownerMissing = !project.owner_user_id;
  const doerForOwnerCredentials: StepActor = viewer === 'owner' || admin ? 'you' : 'owner';
  const steps: OnboardingStep[] = [];

  // 1. Kind of work (solutions)
  const solutionLabels = solutions.map((id) => SOLUTION_CATALOG.find((s) => s.id === id)?.label ?? id).join(', ');
  steps.push({
    id: 'solutions',
    kind: 'solutions',
    title: 'Choose what we are building',
    summary: 'Pick the project type so PTech loads only the exact accounts and build checks you need.',
    required: true,
    state: solutions.length > 0 ? 'done' : 'todo',
    actor: readOnly ? 'owner' : 'you',
    reasonCode: solutions.length > 0 ? null : 'no_solutions',
    actions: canAct ? [act('choose_solutions', solutions.length ? 'Change project type' : 'Choose project type', 'modal', 'solutions')] : [],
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

  // 2. Project owner (RULES.md #2): in every viewer's graph while missing.
  if (ownerMissing) {
    steps.push(
      admin
        ? {
            id: 'owner',
            kind: 'owner',
            title: 'Assign a project owner',
            summary: 'A project uses its owner’s GitHub and Cloudflare connections — never another user’s credentials.',
            required: true,
            state: 'todo',
            actor: 'you',
            reasonCode: 'no_owner',
            actions: [act('assign_owner', 'Assign owner', 'modal', 'people')],
            detail: 'No owner set yet. Attach the client in People and click Make owner.',
            visual: 'owner',
            steps: [
              'Scroll to People on this Setup tab and invite or select the client who owns the accounts.',
              'Click Make owner so their OAuth connections carry the repository and hosting.',
            ],
            deepLink: null,
            deepLinkLabel: null,
            docsUrl: null,
            quickQuestions: ['Why does a project need an owner before connecting GitHub or Cloudflare?'],
          }
        : {
            id: 'owner',
            kind: 'owner',
            title: 'PTech is assigning an owner',
            summary: 'PTech is assigning an owner. The owner’s accounts carry the code and hosting, so those steps wait for it.',
            required: false,
            state: 'blocked',
            actor: 'ptech',
            reasonCode: 'no_owner',
            actions: canAct ? [act('ask_ptech', 'Ask PTech', 'action', 'chat')] : [],
            detail: 'PTech is assigning an owner. Nothing is needed from you for this step.',
            visual: 'owner',
            steps: ['PTech attaches the person whose GitHub and Cloudflare accounts this project uses. The steps below unlock after that.'],
            deepLink: null,
            deepLinkLabel: null,
            docsUrl: null,
            quickQuestions: ['Why does a project need an owner before connecting GitHub or Cloudflare?'],
          },
    );
  }

  /** Marks a step that needs the owner. Non-admins see it blocked and not required. */
  const gateOnOwner = (step: OnboardingStep): OnboardingStep => {
    if (!ownerMissing || step.state === 'done') return step;
    if (admin) return { ...step, blockedBy: 'owner' };
    return {
      ...step,
      state: 'blocked',
      required: false,
      blockedBy: 'owner',
      reasonCode: 'no_owner',
      actor: 'ptech',
      actions: [],
      canSkip: false,
      detail: `Waiting for PTech to assign an owner. ${step.detail}`.trim(),
    };
  };

  // 3. GitHub / Codebase
  if (caps.code) {
    const diag = facts.githubDiag ?? null;
    let reason: GitHubVerifyReason = diag?.reason ?? fallbackGitHubReason(project);
    if (reason === 'connected' && diag && !diag.connected) reason = 'github_error';
    if (diag?.connected) reason = 'connected';
    else if (project.repo_error && reason !== 'repo_not_granted' && reason !== 'not_github_url') reason = 'github_error';
    const copy = githubCopy(reason, diag, project, viewer, links.connections);
    steps.push(
      gateOnOwner({
        id: 'github',
        kind: 'github',
        title: 'Connect your code on GitHub',
        summary: 'Install the PTech GitHub App on just this repository — no personal tokens or passwords.',
        required: true,
        state: copy.state,
        actor: copy.state === 'done' ? 'you' : reason === 'no_owner' ? 'ptech' : doerForOwnerCredentials,
        blockedBy: reason === 'no_owner' ? 'owner' : null,
        reasonCode: reason,
        actions: canAct ? copy.actions : [],
        detail: copy.detail,
        visual: 'github',
        steps: copy.steps,
        deepLink: links.connections,
        deepLinkLabel: 'Open GitHub Connections',
        docsUrl: 'https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party',
        quickQuestions: [
          'My code is not on GitHub yet — what are my options?',
          'Can I grant PTech access to only this single repo?',
          'Check if my GitHub repo is ready now',
        ],
      }),
    );
  }

  // 4. Required & optional integrations from the solutions catalog
  for (const ref of integrationsFor(solutions)) {
    const entry = integrationById.get(ref.id);
    if (!entry) continue;
    const st = projectIntegrationStatus(entry, secretNames);
    const check = checkById.get(ref.id);
    const stepId = `integration:${ref.id}`;
    const isSkipped = ref.optional && skipped.has(stepId);
    // A verification the worker dropped because the credentials changed no longer
    // describes the stored values, so even an older `ok = 1` row cannot read as done.
    const credentialsChanged = raced.has(ref.id) || check?.detail === 'credentials_changed';
    const verifiedOk = Boolean(st.connected && check?.ok === 1) && !credentialsChanged;
    const failed = !verifiedOk && (check?.ok === 0 || credentialsChanged);
    const state: StepState = verifiedOk ? 'done' : isSkipped ? 'skipped' : failed ? 'error' : st.connected ? 'warning' : 'todo';
    const reasonCode = verifiedOk
      ? null
      : isSkipped
        ? 'skipped'
        : credentialsChanged
          ? 'credentials_changed'
          : failed
            ? 'verify_failed'
            : st.connected
              ? 'unverified'
              : 'missing_fields';
    const failText = credentialsChanged
      ? 'The credentials changed while PTech was checking them, so that check was not saved. Click Verify to check the current values.'
      : check?.detail && check.detail !== 'verification_failed'
        ? `Verification issue: ${check.detail}`
        : `${entry.label} rejected the saved values. Check them against ${entry.vendor} and click Verify again.`;
    const meta = INTEGRATION_DEEP_LINKS[ref.id];
    const actions: OnboardingStepAction[] = [];
    if (canAct && !verifiedOk) {
      // First: let an AI agent in the person's browser do it (the instruction comes from the integration row).
      if (!st.connected) actions.push(act('agent_help', 'Do it with ChatGPT', 'action', ref.id));
      actions.push(act('enter_credentials', st.connected ? `Update ${entry.label} values` : `Add ${entry.label} values`, 'modal', stepId));
      if (st.connected) actions.push(act('verify_integration', 'Verify now', 'action', ref.id));
      actions.push(act('open_vendor', meta?.label ?? `Open ${entry.label}`, 'link', meta?.url ?? entry.docs));
      if (ref.optional) actions.push(isSkipped ? act('unskip', 'Bring back', 'action', stepId) : act('skip', 'Skip for now', 'action', stepId));
    } else if (canAct) {
      actions.push(act('verify_integration', 'Verify again', 'action', ref.id));
    }
    steps.push(
      gateOnOwner({
        id: stepId,
        kind: 'integration',
        title: `Connect ${entry.label}`,
        summary: entry.scope,
        required: !ref.optional,
        state,
        actor: readOnly ? 'owner' : 'you',
        reasonCode,
        actions,
        detail: verifiedOk
          ? `Connected and verified${check?.detail && check.detail !== 'verified' ? ` · ${check.detail}` : ''}.`
          : isSkipped
            ? 'Skipped for now.'
            : failed
              ? failText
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
        verifyError: failed ? (credentialsChanged ? 'credentials_changed' : check?.detail || 'verification_failed') : null,
        verifiedAt: verifiedOk ? check?.checked_at ?? null : null,
        canSkip: ref.optional && canAct,
        quickQuestions: integrationQuickQuestions(entry),
      }),
    );
  }

  // 5a. Hosting (rule #4): required for web delivery.
  if (caps.web) {
    const target: DeployTarget | null = readDeployTarget(project.deploy_target);
    const readySite = sites.find((s) => s.state === 'ready');
    const readySiteUrl = readySite ? siteUrl(readySite) : null;
    let state: StepState = 'todo';
    let reasonCode: string | null = 'no_target';
    let detail = 'No hosting target linked yet — connect Cloudflare to adopt your existing site, or let PTech host a preview.';
    const reconnect = act('reconnect_cloudflare', 'Reconnect Cloudflare', 'link', links.connections);
    let actions: OnboardingStepAction[] = [
      act('connect_cloudflare', 'Connect Cloudflare', 'link', links.connections),
      act('adopt_site', 'Choose the site to adopt', 'modal', 'deploy-target'),
    ];

    if (target) {
      const where = target.provider === 'everyapp'
        ? `EveryApp gateway ${target.gatewayDomain} · app ${target.appId} · branch ${target.productionBranch}`
        : `${describeTarget(target)} · branch ${target.productionBranch}`;
      if (target.connectionId) {
        const grants = facts.ownerCloudflare;
        const grant = grants?.find((g) => g.id === target.connectionId) ?? null;
        const account = grant?.accounts.find((a) => a.id === target.accountId) ?? null;
        const accountText = `${account?.name ? `${account.name} · ` : ''}account ${target.accountId}`;
        if (grants == null) {
          // Nobody could read the owner's grants: either the project has no
          // owner yet, or the caller did not gather them. Never claim the
          // connection is gone when it was not checked.
          state = ownerMissing ? 'todo' : 'warning';
          reasonCode = ownerMissing ? 'no_owner' : 'grant_unverified';
          detail = ownerMissing
            ? `A site is recorded (${where}), but PTech is waiting for a project owner to check the Cloudflare connection.`
            : `Could not read the owner’s Cloudflare connection for ${accountText}, so ${where} is unconfirmed. Reconnect Cloudflare to check it.`;
          actions = [reconnect, act('adopt_site', 'Change site', 'modal', 'deploy-target')];
        } else if (!grant || grant.revoked || grant.lapsed) {
          state = 'error';
          reasonCode = 'grant_lapsed';
          detail = `The owner’s Cloudflare connection for ${accountText} has ${grant?.lapsed ? 'expired' : 'been removed'}. PTech cannot deploy ${where} until it is reconnected.`;
          actions = [reconnect];
        } else if (!account) {
          state = 'error';
          reasonCode = 'account_mismatch';
          detail = `The owner’s Cloudflare connection no longer covers account ${target.accountId}. Reconnect Cloudflare and include that account, or adopt the site again.`;
          actions = [reconnect, act('adopt_site', 'Adopt the site again', 'modal', 'deploy-target')];
        } else {
          state = 'done';
          reasonCode = null;
          detail = target.provider === 'everyapp'
            ? `${target.adopted ? 'Adopted' : 'Recorded'} ${where} in ${accountText}. Nothing changed in your account.`
            : `Adopted Cloudflare ${where} in ${accountText}.`;
          actions = [act('adopt_site', 'Change site', 'modal', 'deploy-target')];
        }
      } else {
        state = 'done';
        reasonCode = null;
        detail = `Adopted ${target.provider} (${target.name} · branch ${target.productionBranch}).`;
        actions = [act('adopt_site', 'Change site', 'modal', 'deploy-target')];
      }
    } else if (readySite) {
      state = 'done';
      reasonCode = null;
      detail = `Live preview active${readySiteUrl ? ` at ${readySiteUrl}` : ''}.`;
      actions = [act('adopt_site', 'Adopt an existing site instead', 'modal', 'deploy-target')];
    }

    steps.push(
      gateOnOwner({
        id: 'hosting',
        kind: 'hosting',
        title: 'Connect preview & live hosting',
        summary: 'Adopt your existing Cloudflare Pages/Workers site via OAuth, or use PTech instant previews.',
        required: true,
        state,
        actor: state === 'done' ? 'you' : doerForOwnerCredentials,
        reasonCode,
        actions: canAct ? actions : [],
        detail,
        visual: 'cloudflare',
        steps:
          reasonCode === 'grant_lapsed' || reasonCode === 'account_mismatch'
            ? [
                'Open Connections signed in as the project owner and click Connect Cloudflare (“Ptech Solutions” OAuth app).',
                'Pick the Cloudflare account that holds the live site.',
                'Return here — PTech re-checks the site automatically. Nothing changes on your live site.',
              ]
            : [
                'If your site already runs on Cloudflare, open Connections and click Connect Cloudflare (“Ptech Solutions” OAuth app).',
                'PTech automatically detects the Cloudflare Pages project linked to your GitHub repo — nothing changes on your live site.',
                'If you host elsewhere, ask PTech to set up a preview site for you.',
              ],
        deepLink: links.connections,
        deepLinkLabel: reasonCode === 'grant_lapsed' ? 'Reconnect Cloudflare' : 'Open Cloudflare Connections',
        docsUrl: null,
        canSkip: false,
        quickQuestions: [
          'I am not sure where my website is hosted — how do I check?',
          'Will connecting Cloudflare touch my live website right away?',
        ],
      }),
    );
  }

  // 5a'. EveryApp (Phase 6.2): the client's own Gateway and apps, from the
  // last `everyapp status --json` stored in facts.checks. Gateway-held keys
  // are named, never asked for.
  if (runtimeFor(solutions) === 'everyapp') {
    for (const step of deriveEveryAppSteps(facts, viewer)) steps.push(gateOnOwner(step));
  }

  // 5b. Automated cloud builds (for mobile / app-release projects)
  if (caps.mobile) {
    const active = pipelines?.active ?? [];
    const xc = pipelines?.xcodeCloud;
    const gha = pipelines?.githubActions;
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

    const state: StepState = ciDone ? 'done' : ciSkipped ? 'skipped' : xc?.linked ? 'warning' : 'todo';
    const actions: OnboardingStepAction[] = [];
    if (canAct && !ciDone) {
      if (xc?.linked) actions.push(act('create_xcode_cloud_workflow', 'Create TestFlight workflow', 'action', 'xcode-cloud'));
      actions.push(act('file_setup_task', recommended === 'eas' ? 'Set up Expo EAS' : 'Set up GitHub Actions', 'action', recommended));
      actions.push(ciSkipped ? act('unskip', 'Bring back', 'action', 'pipelines') : act('skip', 'Skip for now', 'action', 'pipelines'));
    }

    steps.push(
      gateOnOwner({
        id: 'pipelines',
        kind: 'pipelines',
        title: 'Enable automated cloud builds',
        summary: recommended === 'xcode-cloud'
          ? 'Ship TestFlight builds automatically with Xcode Cloud (25 free hrs/mo, auto-signing) or GitHub Actions.'
          : 'Run automated cloud builds on every change so releases never wait on a local laptop.',
        required: false,
        state,
        actor: readOnly ? 'owner' : 'you',
        reasonCode: ciDone ? null : ciSkipped ? 'skipped' : xc?.linked ? 'xcode_cloud_no_workflow' : gha?.error ? 'github_actions_error' : 'no_cloud_builds',
        actions,
        detail,
        visual,
        steps: ciSteps,
        deepLink: recommended === 'xcode-cloud' ? 'https://appstoreconnect.apple.com/apps' : null,
        deepLinkLabel: recommended === 'xcode-cloud' ? 'Open App Store Connect → Xcode Cloud' : null,
        docsUrl: recommended === 'xcode-cloud'
          ? 'https://developer.apple.com/documentation/xcode/configuring-your-first-xcode-cloud-workflow'
          : 'https://docs.github.com/en/actions',
        canSkip: canAct,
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
      }),
    );
  }

  // 6. Ready / first work
  const requiredSteps = steps.filter((s) => s.required);
  const requiredDone = requiredSteps.filter((s) => s.state === 'done').length;
  const anyBlocked = steps.some((s) => s.state === 'blocked');
  const ready = requiredSteps.length > 0 && requiredDone === requiredSteps.length && !anyBlocked;
  const hasWork = (facts.ticketCount ?? 0) > 0;
  const remaining = requiredSteps.length - requiredDone;

  steps.push({
    id: 'ready',
    kind: 'ready',
    title: 'Ready for your first change',
    summary: 'Everything is wired up. Send a plain-English request and review the preview or TestFlight build before anything goes live.',
    required: false,
    state: ready ? (hasWork ? 'done' : 'active') : anyBlocked && remaining === 0 ? 'blocked' : 'todo',
    actor: readOnly ? 'owner' : 'you',
    blockedBy: anyBlocked && remaining === 0 ? 'owner' : null,
    reasonCode: ready ? null : anyBlocked && remaining === 0 ? 'no_owner' : 'required_steps_left',
    actions: canAct && ready ? [act('new_request', 'Send your first request', 'modal', 'new-request')] : [],
    detail: ready
      ? hasWork
        ? `${project.name} is fully onboarded with active work.`
        : `${project.name} is ready — send your first request whenever you like.`
      : remaining > 0
        ? `Finish the ${remaining} required step${remaining === 1 ? '' : 's'} above first.`
        : 'Waiting for PTech to assign an owner.',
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

  // First step to look at: an open required step, then an open optional one,
  // then whatever is blocked (so the viewer sees why), then `ready`.
  const open = (s: OnboardingStep) => s.state !== 'done' && s.state !== 'skipped' && s.state !== 'blocked';
  const nextStepId =
    steps.find((s) => s.required && open(s))?.id ??
    steps.find((s) => !s.required && s.id !== 'ready' && open(s))?.id ??
    steps.find((s) => s.state === 'blocked' && s.id !== 'ready')?.id ??
    'ready';

  const countable = steps.filter((s) => s.id !== 'ready');
  const done = countable.filter((s) => s.state === 'done').length;
  const skippedCount = countable.filter((s) => s.state === 'skipped').length;
  const denominator = countable.length - skippedCount;
  const percent = denominator > 0 ? Math.min(100, Math.round((done / denominator) * 100)) : 0;

  return {
    viewer,
    readOnly,
    solutions,
    steps,
    nextStepId,
    progress: {
      done,
      skipped: skippedCount,
      total: countable.length,
      requiredDone,
      requiredTotal: requiredSteps.length,
      percent,
      ready,
    },
    ready,
    intakeState: facts.intakeState ?? 'idle',
  };
}

/* ——————————————————————— Reading the facts ——————————————————————— */

interface GatheredFacts {
  facts: OnboardingFacts;
  project: OnboardingProjectFacts;
  projectState: ProjectStateRow | null;
  links: ReturnType<typeof portalLinks>;
}

async function readOwnerCloudflare(env: Env, ownerId: string): Promise<OwnerCloudflareGrant[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, kind, accounts, expires_at, refresh_enc IS NOT NULL AS renewable, revoked_at
       FROM cloudflare_connections WHERE user_id = ?`,
  )
    .bind(ownerId)
    .all<{ id: number; kind: string | null; accounts: string | null; expires_at: number | null; renewable: number; revoked_at: number | null }>();
  const t = now();
  return (results ?? []).map((r) => {
    let accounts: { id: string; name?: string | null }[] = [];
    try {
      const parsed = JSON.parse(r.accounts || '[]');
      if (Array.isArray(parsed)) accounts = parsed.filter((a) => a && typeof a.id === 'string');
    } catch {
      accounts = [];
    }
    return {
      id: Number(r.id),
      accounts,
      revoked: r.revoked_at !== null && r.revoked_at !== undefined,
      // Same rule as GET /portal/cloudflare: a token does not expire; an OAuth grant without a refresh token dies at expires_at.
      lapsed: r.kind !== 'token' && !r.renewable && r.expires_at !== null && r.expires_at < t,
    };
  });
}

async function readIntakeState(env: Env, projectId: string, ownerId: string | null): Promise<IntakeState> {
  const row = await env.DB.prepare(
    `SELECT status, intake_lock_at FROM tickets
      WHERE kind = 'intake' AND (project_id = ? OR (? IS NOT NULL AND user_id = ?))
      ORDER BY id DESC LIMIT 1`,
  )
    .bind(projectId, ownerId, ownerId)
    .first<{ status: string; intake_lock_at: number | null }>();
  if (!row || !row.status) return 'idle';
  if (row.status === 'declined') return 'failed';
  if (row.status === 'review' || row.status === 'done') return 'done';
  return 'working';
}

async function gatherFacts(
  env: Env,
  projectId: string,
  deps: OnboardingDeps,
  options: { probeGitHub: boolean; persistGitHub: boolean },
): Promise<GatheredFacts | null> {
  const project = await env.DB.prepare(
    `SELECT id, name, slug, kind, repo, repo_error, solutions, owner_user_id, github_installation_id, deploy_target
       FROM projects WHERE id = ?`,
  )
    .bind(projectId)
    .first<OnboardingProjectFacts>();
  if (!project) return null;

  const solutions = parseSolutions(project.solutions);
  const caps = capabilitiesFor(solutions);

  // GitHub reconcile is owned by ghapp.ts: when a repo is recorded without a
  // linked installation it resolves an eligible owner/agency install once.
  const githubDiag = caps.code
    ? await verifyProjectGitHub(env, projectId, {
        probeApi: options.probeGitHub && Boolean(project.repo && !project.github_installation_id),
        persist: options.persistGitHub,
        fetchImpl: deps.fetchImpl,
        getGitHubToken: deps.getGitHubToken,
      })
    : null;
  const effectiveInstallationId = githubDiag?.installationId ?? project.github_installation_id;
  const target = caps.web ? readDeployTarget(project.deploy_target) : null;

  const [secretsRes, checksRes, sitesRes, ticketsCountRow, projectState, pipelines, ownerCloudflare, intakeState] = await Promise.all([
    env.DB.prepare('SELECT name FROM project_secrets WHERE project_id = ?').bind(projectId).all<{ name: string }>(),
    env.DB.prepare('SELECT integration, ok, detail, checked_at FROM project_integration_checks WHERE project_id = ?')
      .bind(projectId)
      .all<OnboardingCheckFacts>(),
    env.DB.prepare('SELECT id, name, slug, state, host, custom_domain, cloudflare_production_url FROM sites WHERE project_id = ?')
      .bind(projectId)
      .all<OnboardingSiteFacts>(),
    env.DB.prepare(`SELECT count(*) AS n FROM tickets WHERE project_id = ? AND kind != 'intake'`).bind(projectId).first<{ n: number }>(),
    env.DB.prepare('SELECT project_id, current_step, dismissed, skipped_steps, completed_at, updated_at FROM project_onboarding_state WHERE project_id = ?')
      .bind(projectId)
      .first<ProjectStateRow>(),
    caps.mobile || (project.repo && effectiveInstallationId)
      ? inspectProjectPipelines(env, projectId, { fetchImpl: deps.fetchImpl, getGitHubToken: deps.getGitHubToken })
      : Promise.resolve(null),
    target?.connectionId && project.owner_user_id ? readOwnerCloudflare(env, project.owner_user_id) : Promise.resolve(null),
    readIntakeState(env, projectId, project.owner_user_id),
  ]);

  const links = portalLinks(env);
  return {
    project,
    projectState: projectState ?? null,
    links,
    facts: {
      project,
      githubDiag,
      secretNames: (secretsRes.results ?? []).map((r) => r.name),
      checks: checksRes.results ?? [],
      sites: sitesRes.results ?? [],
      pipelines,
      ticketCount: ticketsCountRow?.n ?? 0,
      skippedSteps: parseJsonArray(projectState?.skipped_steps),
      ownerCloudflare,
      intakeState,
      links: { connections: links.connections, project: links.project(project.id) },
    },
  };
}

/** `client` with a user id becomes owner, trusted_dev or member. */
async function resolveViewer(
  env: Env,
  project: OnboardingProjectFacts,
  viewer: OnboardingViewer,
  userId: string | null | undefined,
): Promise<OnboardingViewer> {
  if (viewer !== 'client' || !userId) return viewer;
  if (project.owner_user_id === userId) return 'owner';
  try {
    const row = await env.DB.prepare(
      `SELECT member_type FROM project_memberships WHERE project_id = ? AND user_id = ?`,
    )
      .bind(project.id, userId)
      .first<{ member_type: string | null }>();
    if (row?.member_type === 'trusted_developer') return 'trusted_dev';
  } catch (err) {
    if (!isMissingTable(err, 'project_memberships')) throw err;
  }
  return 'member';
}

async function readView(env: Env, projectId: string, userId: string): Promise<ViewRow | null | undefined> {
  try {
    return await env.DB.prepare('SELECT current_step, dismissed, updated_at FROM onboarding_view WHERE project_id = ? AND user_id = ?')
      .bind(projectId, userId)
      .first<ViewRow>();
  } catch (err) {
    // A database without migration 0062 falls back to the project row.
    if (isMissingTable(err, 'onboarding_view')) return undefined;
    throw err;
  }
}

/**
 * The guide snapshot for one viewer. Read-only for onboarding state: it never
 * writes `project_onboarding_state` or `onboarding_view`. (GitHub link repair
 * inside `verifyProjectGitHub` is ghapp.ts's own write.)
 *
 * @param options.userId — whose view state (`current_step`, `dismissed`) to read.
 */
export async function buildProjectOnboarding(
  env: Env,
  projectId: string,
  viewerRole: OnboardingViewer,
  deps: OnboardingDeps = {},
  options: { userId?: string | null } = {},
): Promise<OnboardingSnapshot | null> {
  const gathered = await gatherFacts(env, projectId, deps, { probeGitHub: true, persistGitHub: true });
  if (!gathered) return null;
  const { project, projectState, links, facts } = gathered;

  const viewer = await resolveViewer(env, project, viewerRole, options.userId);
  const derived = deriveOnboarding(facts, viewer);
  const { steps } = derived;

  const view = options.userId ? await readView(env, projectId, options.userId) : undefined;
  const viewState = view === undefined
    ? { current_step: projectState?.current_step ?? null, dismissed: projectState?.dismissed ?? 0, updated_at: projectState?.updated_at ?? null }
    : { current_step: view?.current_step ?? null, dismissed: view?.dismissed ?? 0, updated_at: view?.updated_at ?? projectState?.updated_at ?? null };

  const stepIds = new Set(steps.map((s) => s.id));
  const persistedCurrent = viewState.current_step && stepIds.has(viewState.current_step) ? viewState.current_step : null;
  const notice = viewState.current_step && !persistedCurrent ? 'step_removed' : null;
  const activeStepId = persistedCurrent ?? derived.nextStepId;

  const messagesRes = await env.DB.prepare(
    `SELECT id, role, actor_role, author_name, body, actions_json, suggested_step, created_at
       FROM project_onboarding_messages WHERE project_id = ? ORDER BY id DESC LIMIT ?`,
  )
    .bind(projectId, MAX_HISTORY)
    .all<MessageRow>();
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
    solutions: derived.solutions,
    viewer: derived.viewer,
    readOnly: derived.readOnly,
    progress: derived.progress,
    steps,
    nextStepId: derived.nextStepId,
    activeStepId,
    notice,
    intakeState: derived.intakeState,
    state: {
      currentStep: persistedCurrent,
      dismissed: Boolean(viewState.dismissed),
      skippedSteps: steps.filter((s) => s.state === 'skipped').map((s) => s.id),
      completedAt: projectState?.completed_at ?? null,
      updatedAt: viewState.updated_at,
    },
    messages,
    pipelines: facts.pipelines ?? null,
    github: facts.githubDiag ?? null,
    links: {
      connections: links.connections,
      project: links.project(project.id),
      onboarding: `${links.project(project.id)}?onboarding=1`,
      githubConnect: links.connections,
      cloudflareConnect: links.connections,
    },
  };
}

/* ——————————————————————— Writes ——————————————————————— */

/**
 * Call after any write that changes onboarding facts (solutions, deploy
 * target, integration verify, repo, secrets, owner). Stamps `completed_at`
 * when the project is ready, and clears it when a required step regressed.
 * Each branch is one conditional statement, so concurrent callers agree.
 */
export async function afterProjectFactsChanged(
  env: Env,
  projectId: string,
  deps: OnboardingDeps = {},
): Promise<{ ready: boolean; completedAt: number | null; changed: boolean } | null> {
  const gathered = await gatherFacts(env, projectId, deps, { probeGitHub: false, persistGitHub: false });
  if (!gathered) return null;
  const derived = deriveOnboarding(gathered.facts, 'admin');
  const t = now();
  if (derived.ready) {
    const res = await env.DB.prepare(
      `INSERT INTO project_onboarding_state (project_id, current_step, dismissed, skipped_steps, completed_at, updated_at)
       VALUES (?, ?, 0, '[]', ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET completed_at = excluded.completed_at, updated_at = excluded.updated_at
       WHERE project_onboarding_state.completed_at IS NULL`,
    )
      .bind(projectId, null, t, t)
      .run();
    const changed = Number(res?.meta?.changes ?? 0) > 0;
    return { ready: true, completedAt: changed ? t : gathered.projectState?.completed_at ?? t, changed };
  }
  const res = await env.DB.prepare(
    `UPDATE project_onboarding_state SET completed_at = NULL, updated_at = ? WHERE project_id = ? AND completed_at IS NOT NULL`,
  )
    .bind(t, projectId)
    .run();
  return { ready: false, completedAt: null, changed: Number(res?.meta?.changes ?? 0) > 0 };
}

/**
 * Call when a project's solutions change: drops skips for steps the new
 * solutions do not have. A person's open step that left the graph shows as
 * `notice: 'step_removed'` on their next snapshot.
 */
export async function pruneOnboardingStateForSolutions(
  env: Env,
  projectId: string,
  nextSolutions: readonly string[],
): Promise<{ skippedSteps: string[]; removed: string[] }> {
  const row = await env.DB.prepare('SELECT skipped_steps FROM project_onboarding_state WHERE project_id = ?')
    .bind(projectId)
    .first<{ skipped_steps: string | null }>();
  const current = parseJsonArray(row?.skipped_steps);
  const kept = pruneSkippedSteps(current, nextSolutions);
  const removed = current.filter((id) => !kept.includes(id));
  if (row && removed.length) {
    await env.DB.prepare('UPDATE project_onboarding_state SET skipped_steps = ?, updated_at = ? WHERE project_id = ?')
      .bind(JSON.stringify(kept), now(), projectId)
      .run();
  }
  return { skippedSteps: kept, removed };
}

export interface OnboardingStatePatch {
  currentStep?: string | null;
  dismissed?: boolean;
  skipStep?: string;
  unskipStep?: string;
  skippedSteps?: string[];
  resetChat?: boolean;
}

/**
 * Writes guide state. With `options.userId`, `currentStep` and `dismissed`
 * go to that person's `onboarding_view` row; skips are project truth and go
 * to `project_onboarding_state`. Without a user id everything goes to the
 * project row (v1 callers).
 */
export async function updateOnboardingState(
  env: Env,
  projectId: string,
  patch: OnboardingStatePatch,
  options: { userId?: string | null } = {},
): Promise<void> {
  const existing = await env.DB.prepare(
    'SELECT current_step, dismissed, skipped_steps, completed_at FROM project_onboarding_state WHERE project_id = ?',
  )
    .bind(projectId)
    .first<ProjectStateRow>();

  const skipped = new Set(Array.isArray(patch.skippedSteps) ? patch.skippedSteps.filter((x) => typeof x === 'string') : parseJsonArray(existing?.skipped_steps));
  if (typeof patch.skipStep === 'string' && patch.skipStep.trim()) skipped.add(patch.skipStep.trim());
  if (typeof patch.unskipStep === 'string' && patch.unskipStep.trim()) skipped.delete(patch.unskipStep.trim());
  const cleanStep = (v: string | null | undefined) => (v ? String(v).slice(0, 80) : null);
  const t = now();

  let wroteView = false;
  if (options.userId && (patch.currentStep !== undefined || patch.dismissed !== undefined)) {
    try {
      const view = await env.DB.prepare('SELECT current_step, dismissed, updated_at FROM onboarding_view WHERE project_id = ? AND user_id = ?')
        .bind(projectId, options.userId)
        .first<ViewRow>();
      const currentStep = patch.currentStep !== undefined ? cleanStep(patch.currentStep) : (view?.current_step ?? null);
      const dismissed = patch.dismissed !== undefined ? (patch.dismissed ? 1 : 0) : (view?.dismissed ?? 0);
      await env.DB.prepare(
        `INSERT INTO onboarding_view (project_id, user_id, current_step, dismissed, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, user_id) DO UPDATE SET
           current_step = excluded.current_step,
           dismissed = excluded.dismissed,
           updated_at = excluded.updated_at`,
      )
        .bind(projectId, options.userId, currentStep, dismissed, t)
        .run();
      wroteView = true;
    } catch (err) {
      if (!isMissingTable(err, 'onboarding_view')) throw err;
    }
  }

  const currentStep = !wroteView && patch.currentStep !== undefined ? cleanStep(patch.currentStep) : (existing?.current_step ?? null);
  const dismissed = !wroteView && patch.dismissed !== undefined ? (patch.dismissed ? 1 : 0) : (existing?.dismissed ?? 0);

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
      if (nextRepo) {
        const current = await env.DB.prepare('SELECT repo FROM projects WHERE id = ?')
          .bind(projectId)
          .first<{ repo: string | null }>();
        if (current && nextRepo !== current.repo && await projectRunActive(env, projectId)) {
          return {
            result: { ok: false, error: 'run_active', detail: 'The project has a run in flight; its repository cannot change until the run finishes.' },
            chip: { tool: name, label: 'Repo change blocked: run in flight', ok: false },
            suggestedStep: 'github',
          };
        }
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

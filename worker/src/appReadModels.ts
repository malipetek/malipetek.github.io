/*
 * Normalized read models for the v2 apps: `/app/*`.
 *
 * The v1 surface returns a different shape for every actor and every screen:
 * two ticket shapes, two project shapes, mixed casing, `role` + `access` +
 * `projectRole` + `reporterOnly`, and nine places a ticket shows up. This file
 * is the one place that answers, on the server, the four questions a client of
 * the API actually asks:
 *
 *   what kind of work item is this?   → `kind`
 *   who has to act next?              → `nextActor`
 *   what can *I* do about it now?     → `decision` + `capabilities`
 *   what may I see of it at all?      → `toWorkItemView`
 *
 * Reads only. Writes stay where they are (they are already verb-shaped).
 *
 * Routes (mounted by app.ts; every one needs a bearer session or agent token):
 *   GET /app/session         identity + one capability object
 *   GET /app/work            a lens over WorkItemView[]
 *   GET /app/work/:id        one item, its thread and (for staff) its runs
 *   GET /app/projects        ProjectView[] with a server-computed nextStep
 *   GET /app/projects/:id    one ProjectView plus the onboarding snapshot
 *   GET /app/changes?since=  a change cursor for a 10s visible-tab poll
 *
 * Security: `toWorkItemView` is the only gate. It applies the v1 visibility
 * predicate (VISIBLE_TICKETS plus trusted-developer grants) *and* the field
 * stripping that used to live inline in portal.ts. `worker/test/app-read-models
 * .test.ts` holds a golden matrix over every viewer role × every sensitive
 * field; that matrix is the contract, and it ships before any UI reads this.
 *
 * The projection functions are pure and exported, so they can be unit-tested
 * without a Worker, a database or a network.
 */
import { Hono, type Context } from 'hono';
import { buildProjectOnboarding, capabilitiesFor, type OnboardingSnapshot } from './onboarding.ts';
import { accessFor } from './projectAccess.ts';
import { portalBotsFor } from './botsAdmin.ts';
import { isReporterOnly } from './frontline.ts';
import { getSettings, type Settings } from './queue.ts';
import { AGENT_TOKEN_PREFIX, agentUser, sessionUser, siteUrl } from './portal.ts';
import { latestReview } from './review.ts';
import { LATEST_RUN_STATUS_SQL, ticketRuns } from './runs.ts';
import { latestShotsByProject, screenshotsFor } from './screenshots.ts';
import { PLACEHOLDER_DEPLOY, siteView, type SiteRow, type SiteView } from './sites.ts';
import { INTEGRATION_CATALOG, integrationStatus, integrationsFor, parseSolutions } from './solutions.ts';
import { canUseAssistant, corsHeaders, isAllowedOrigin, json, type Env, type HonoEnv } from './shared.ts';
import { threadFor } from './translate.ts';
import { readDeployTarget } from './hosting.ts';
import { parseHouseRules, parseProtectedAreas, type ProtectedArea } from './factory.ts';
import { parseWatchmenConfig } from './watchmen.ts';
import { isProjectKind, isRepoKind, type ProjectKind, type RepoKind } from './setup.ts';
import { parseSystemEvent, type SystemEvent } from './eventCodes.ts';

/* ——————————————————————— vocabulary ——————————————————————— */

export const STATUSES = ['new', 'approved', 'in_progress', 'review', 'done', 'declined'] as const;
export type Status = (typeof STATUSES)[number];

/**
 * What a person is to one work item. It is per item, not per account: the same
 * client can own project A and be a reporter on project B.
 *
 * - `admin`        an address in ADMIN_EMAILS (never an agent token)
 * - `trusted_dev`  an explicit `project_memberships` grant: the workbench view
 * - `owner`        the project's `owner_user_id`
 * - `approver`     attached through `user_projects` as an approver
 * - `reporter`     attached as a reporter: money never leaves, they propose
 * - `project_mate` on the project with no role row: a plain reader, no money
 * - `stranger`     not the author and not on the project: the item is invisible
 */
export type ViewerRole = 'admin' | 'owner' | 'approver' | 'reporter' | 'project_mate' | 'trusted_dev' | 'stranger';

/** The one word for a request, a task, a proposal or a cron job. */
export type WorkItemKind = 'request' | 'task' | 'proposal' | 'job';

/** Who owes the next move, as a fact about the item (not about the caller). */
export type NextActor = 'ptech-admin' | 'client' | 'owner' | 'fleet' | 'none';

/** The one decision an item is waiting for, from the caller's point of view. */
export type DecisionKind =
  | 'approve_work'
  | 'review_output'
  | 'answer_client'
  | 'approve_proposal'
  | 'publish_preview'
  | 'none';

export type DecisionAction =
  | 'approve'
  | 'decline'
  | 'dismiss'
  | 'reply'
  | 'answered'
  | 'request_review'
  | 'keep'
  | 'publish_preview'
  | 'request_changes'
  | 'publish'
  | 'rollback';

export const WORK_LENSES = ['today', 'open', 'board', 'by_project', 'queue', 'done', 'system_jobs'] as const;
export type WorkLens = (typeof WORK_LENSES)[number];

/** The project banner's steps, in the fixed order the server decides them. */
export const PROJECT_NEXT_STEPS = ['owner_needed', 'connect', 'intake', 'approve', 'publish', 'invite', 'ready'] as const;
export type ProjectNextStepId = (typeof PROJECT_NEXT_STEPS)[number];

export type ProjectRole = 'owner' | 'approver' | 'reporter';
/** The role a `user_projects` link carries. Ownership is a project column, not a link role. */
export type LinkRole = 'approver' | 'reporter';

/** A ticket row as `SELECT t.*` returns it, plus the joins the routes add. */
export interface TicketRow {
  latest_run_status?: 'running' | 'failed' | 'ok' | null;
  id: number;
  user_id: string;
  project_id: string | null;
  site_id?: string | null;
  title: string;
  title_en?: string | null;
  status: Status;
  kind: string;
  source?: string | null;
  attention?: string | null;
  priority?: number | null;
  proposed?: number | null;
  proposal_source?: string | null;
  reporter_name?: string | null;
  /** Set on a review handoff ticket: internal work, admin-only. */
  review_of?: number | null;
  created_at: number;
  updated_at: number;
  client_waiting_since?: number | null;
  price_cents?: number | null;
  budget_cents?: number | null;
  human_seconds?: number | null;
  ai_micro_usd?: number | null;
  first_preview?: number | null;
  first_preview_done_at?: number | null;
  preview_built_at?: number | null;
  published_at?: number | null;
  marketing_cycle?: number | null;
  seo_cycle?: number | null;
  guide_cycle?: number | null;
  land_requested_at?: number | null;
  landed_ref?: string | null;
  landed_sha?: string | null;
  /** `projects.name` from the join. */
  project_name?: string | null;
  /** `projects.slug` from the join. */
  project_slug?: string | null;
  /** `projects.owner_user_id` from the join. */
  project_owner_id?: string | null;
  /** `users.email` from the join: staff only. */
  client_email?: string | null;
}

/** The minimum a caller needs to know about themselves for one row. */
export interface WorkItemViewer {
  userId: string;
  /** This caller's role *on this item*, from `resolveViewerRole`. */
  role: ViewerRole;
  /** `user_projects` links: the project history they were invited to. */
  projectIds: string[];
  /** `project_memberships` grants: the projects they may work in. */
  developerProjectIds: string[];
}

const flag = (value: unknown): boolean => value === 1 || value === true || value === '1';

/* ——————————————————————— the visibility gate (pure) ——————————————————————— */

export interface ViewerFacts {
  isAdmin: boolean;
  isProjectOwner: boolean;
  isTrustedDev: boolean;
  isOnProject: boolean;
  projectRole: LinkRole | null;
  isAuthor: boolean;
}

/**
 * The viewer's relationship to one item, most privileged first.
 *
 * A trusted-developer grant and project ownership can both be true; the grant
 * wins because it is the wider capability and was issued deliberately. A
 * reporter is checked before `approver` so a reporter who also filed the item
 * still never sees money — the one rule v1 got right and must not regress.
 */
export function resolveViewerRole(facts: ViewerFacts): ViewerRole {
  if (facts.isAdmin) return 'admin';
  if (facts.isTrustedDev) return 'trusted_dev';
  if (facts.isProjectOwner) return 'owner';
  if (facts.projectRole === 'reporter') return 'reporter';
  if (facts.projectRole === 'approver') return 'approver';
  // The author of a request with no project is the only person who may see it.
  if (facts.isAuthor) return 'approver';
  if (facts.isOnProject) return 'project_mate';
  return 'stranger';
}

/** Nobody outside the workbench sees a meter, a price, a budget or AI cost. */
export function canSeeMoney(role: ViewerRole, mine: boolean): boolean {
  if (role === 'admin' || role === 'trusted_dev') return true;
  if (role === 'reporter' || role === 'project_mate' || role === 'stranger') return false;
  // An owner or approver sees the bill of the request they filed, never someone
  // else's: the price belongs to the account that owns the work.
  return mine;
}

/** Internal notes, agent reports, reviews and landing state are staff-only. */
export function canSeeInternals(role: ViewerRole): boolean {
  return role === 'admin' || role === 'trusted_dev';
}

/**
 * `VISIBLE_TICKETS` from portal.ts, verbatim: the caller's own requests, plus
 * the client requests on the projects they were invited to.
 */
export const VISIBLE_TICKETS_SQL = `(t.review_of IS NULL AND (t.user_id = ?
  OR (t.kind = 'client' AND t.project_id IN (SELECT project_id FROM user_projects WHERE user_id = ?))))`;

/** `projectScope` from projectAccess.ts: a trusted grant on the ticket's project. */
export const DEV_PROJECTS_SQL =
  `t.project_id IN (SELECT project_id FROM project_memberships WHERE user_id = ? AND member_type = 'trusted_developer')`;

/**
 * The JS twin of those two predicates. They must stay identical: the route
 * narrows rows in SQL, and this narrows the row a caller asks for by id — belt
 * and braces, because a route that forgets its WHERE clause must still not leak.
 */
export function canSeeTicket(
  row: Pick<TicketRow, 'user_id' | 'kind' | 'project_id' | 'review_of'>,
  viewer: WorkItemViewer,
): boolean {
  if (viewer.role === 'admin') return true;
  // A review handoff is internal work: only an admin ever sees it, even when
  // the source ticket belonged to this caller.
  if (row.review_of != null) return false;
  if (row.user_id === viewer.userId) return true;
  if (!row.project_id) return false;
  if (row.kind === 'client' && viewer.projectIds.includes(row.project_id)) return true;
  return viewer.developerProjectIds.includes(row.project_id);
}

/* ——————————————————————— kind, actor, decision (pure) ——————————————————————— */

/**
 * The one word for this item. Cron cycles (`marketing_cycle`, `seo_cycle`,
 * `guide_cycle`) are jobs and are hidden from every lens but `system_jobs`;
 * that single rule removes most of the noise from the v1 lists.
 */
export function classifyWorkItem(row: {
  kind?: string | null;
  proposed?: unknown;
  marketing_cycle?: unknown;
  seo_cycle?: unknown;
  guide_cycle?: unknown;
}): WorkItemKind {
  if (flag(row.marketing_cycle) || flag(row.seo_cycle) || flag(row.guide_cycle)) return 'job';
  if (flag(row.proposed)) return 'proposal';
  if (!row.kind || row.kind === 'client' || row.kind === 'intake') return 'request';
  return 'task';
}

/** Is there a preview to publish: a finished preview build or the free one. */
export function hasPublishablePreview(
  row: Pick<TicketRow, 'preview_built_at' | 'first_preview' | 'first_preview_done_at'>,
): boolean {
  if (row.preview_built_at) return true;
  return flag(row.first_preview) && Boolean(row.first_preview_done_at);
}

/**
 * Who owes the next move. A fact about the item, so a client can read "PTech is
 * on it" without being able to act. A client waiting for an answer is a
 * person's promise and wins over the fleet: it is the oldest debt in the app.
 */
export function computeNextActor(row: TicketRow, kind: WorkItemKind = classifyWorkItem(row)): NextActor {
  if (kind === 'job') return 'fleet';
  if (row.status === 'declined') return 'none';
  if (row.status !== 'done' && row.client_waiting_since) return 'ptech-admin';
  if (row.status === 'new') return kind === 'proposal' ? 'owner' : 'ptech-admin';
  if (row.status === 'approved' || row.status === 'in_progress') return 'fleet';
  if (row.status === 'review') return row.source === 'assistant' && row.latest_run_status !== 'failed' ? 'client' : 'ptech-admin';
  if (row.status === 'done') {
    return kind === 'request' && !row.published_at && hasPublishablePreview(row) ? 'client' : 'none';
  }
  return 'none';
}

const NO_DECISION: { kind: DecisionKind; actions: DecisionAction[] } = { kind: 'none', actions: [] };

/**
 * What the caller can do about this item right now. `nextActor` says who owes
 * the move; this says whether it is *this* viewer, and which buttons to show.
 */
export function computeDecision(
  row: TicketRow,
  role: ViewerRole,
  kind: WorkItemKind = classifyWorkItem(row),
): { kind: DecisionKind; actions: DecisionAction[] } {
  if (role === 'stranger' || role === 'project_mate') return NO_DECISION;
  if (kind === 'job') return NO_DECISION;
  if (row.status === 'review' && row.latest_run_status === 'failed') return NO_DECISION;
  const staff = canSeeInternals(role);
  const canDecideProject = staff || role === 'owner' || role === 'approver';

  // A reporter's own proposal is decided by an owner or approver, not by them.
  if (kind === 'proposal') {
    return canDecideProject ? { kind: 'approve_proposal', actions: ['approve', 'dismiss'] } : NO_DECISION;
  }
  if (row.status === 'done') {
    const pv = canDecideProject && !row.published_at && hasPublishablePreview(row);
    return pv ? { kind: 'publish_preview', actions: ['publish', 'rollback'] } : NO_DECISION;
  }
  if (row.status === 'declined') return NO_DECISION;
  if (staff && row.client_waiting_since) return { kind: 'answer_client', actions: ['reply', 'answered'] };
  if (staff && row.status === 'new') return { kind: 'approve_work', actions: ['approve', 'decline'] };
  if (row.status === 'review') {
    // A change the client's own assistant made waits for the client: send it
    // for review (paid) or keep it (closed, nothing to bill).
    if (row.source === 'assistant') {
      return canDecideProject ? { kind: 'review_output', actions: ['request_review', 'keep'] } : NO_DECISION;
    }
    return staff ? { kind: 'review_output', actions: ['publish_preview', 'request_changes'] } : NO_DECISION;
  }
  return NO_DECISION;
}

/* ——————————————————————— work item projection (pure) ——————————————————————— */

export interface WorkItemView {
  latestRunStatus: NonNullable<TicketRow['latest_run_status']> | null;
  id: number;
  kind: WorkItemKind;
  title: string;
  /** The English title, when the client filed in another language. */
  titleEn: string | null;
  status: Status;
  projectId: string | null;
  projectName: string | null;
  projectSlug: string | null;
  siteId: string | null;
  /** The caller filed it. Another person's request on a shared project is not. */
  mine: boolean;
  proposed: boolean;
  proposalSource: string | null;
  reporterName: string | null;
  source: string;
  attention: string;
  priority: number;
  createdAt: number;
  updatedAt: number;
  waitingSince: number | null;
  firstPreview: boolean;
  publishedAt: number | null;
  nextActor: NextActor;
  decision: { kind: DecisionKind; actions: DecisionAction[] };
  /* Sensitive: null/0 when the viewer may not see them. */
  priceCents: number | null;
  budgetCents: number | null;
  humanSeconds: number;
  aiMicroUsd: number;
  clientEmail: string | null;
}

/**
 * One ticket, projected for one viewer.
 *
 * Returns null when the viewer may not see the item at all — the same answer
 * the SQL narrows to, computed again here.
 */
export function toWorkItemView(row: TicketRow, viewer: WorkItemViewer): WorkItemView | null {
  if (!canSeeTicket(row, viewer)) return null;
  const mine = row.user_id === viewer.userId;
  const kind = classifyWorkItem(row);
  const money = canSeeMoney(viewer.role, mine);
  const staff = canSeeInternals(viewer.role);
  return {
    id: row.id,
    kind,
    title: row.title,
    titleEn: row.title_en ?? null,
    status: row.status,
    latestRunStatus: row.latest_run_status ?? null,
    projectId: row.project_id ?? null,
    projectName: row.project_name ?? null,
    projectSlug: row.project_slug ?? null,
    siteId: row.site_id ?? null,
    mine,
    proposed: flag(row.proposed),
    proposalSource: row.proposal_source ?? null,
    reporterName: row.reporter_name ?? null,
    source: row.source ?? 'portal',
    attention: row.attention ?? 'checked',
    priority: row.priority ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    waitingSince: row.client_waiting_since ?? null,
    firstPreview: flag(row.first_preview),
    publishedAt: row.published_at ?? null,
    nextActor: computeNextActor(row, kind),
    decision: computeDecision(row, viewer.role, kind),
    priceCents: money ? (row.price_cents ?? null) : null,
    budgetCents: money ? (row.budget_cents ?? null) : null,
    humanSeconds: money ? (row.human_seconds ?? 0) : 0,
    aiMicroUsd: money ? (row.ai_micro_usd ?? 0) : 0,
    clientEmail: staff ? (row.client_email ?? null) : null,
  };
}

export interface TicketMessageRow {
  id: number;
  author: string;
  body: string;
  internal: number;
  created_at: number;
  lang?: string | null;
  feedback?: number | null;
  judge_held?: number | null;
  judge_note?: string | null;
  original?: string;
  translatedFrom?: string | null;
  files?: unknown[];
}

export interface WorkItemMessage {
  id: number;
  author: string;
  body: string;
  original?: string;
  translatedFrom?: string | null;
  internal: boolean;
  createdAt: number;
  lang: string | null;
  feedback: number | null;
  /** The structured event for a system line; null on a person's message. */
  event: SystemEvent | null;
  /** Staff only: the judge's note on a held reply. */
  judgeNote: string | null;
  files: unknown[];
}

export interface WorkItemLand {
  requestedAt: number | null;
  ref: string | null;
  sha: string | null;
}

export interface WorkItemDetailInput {
  messages?: TicketMessageRow[];
  runs?: unknown[];
  review?: unknown | null;
  land?: WorkItemLand | null;
  screenshots?: unknown[];
  spawnedTicketId?: number | null;
}

export interface WorkItemDetail {
  item: WorkItemView;
  messages: WorkItemMessage[];
  /** Staff only; absent from the JSON entirely for a client. */
  runs?: unknown[];
  review?: unknown | null;
  land?: WorkItemLand | null;
  screenshots: unknown[];
  spawnedTicketId?: number;
}

/**
 * The single-item envelope. The item's own gate runs first, then the thread: a
 * client never receives an internal note or a held reply, and never `runs`,
 * `review`, `land` or `judgeNote` at all.
 */
export function toWorkItemDetail(
  row: TicketRow,
  viewer: WorkItemViewer,
  input: WorkItemDetailInput = {},
): WorkItemDetail | null {
  const item = toWorkItemView(row, viewer);
  if (!item) return null;
  const staff = canSeeInternals(viewer.role);
  const messages = (input.messages ?? [])
    .filter((m) => staff || (!flag(m.internal) && !flag(m.judge_held)))
    .map<WorkItemMessage>((m) => ({
      id: m.id,
      author: m.author,
      body: m.body,
      ...(m.original !== undefined ? { original: m.original } : {}),
      translatedFrom: m.translatedFrom ?? null,
      internal: staff && flag(m.internal),
      createdAt: m.created_at,
      lang: m.lang ?? null,
      feedback: m.feedback ?? null,
      event: m.author === 'system' ? parseSystemEvent(m.body) : null,
      judgeNote: staff ? (m.judge_note ?? null) : null,
      files: m.files ?? [],
    }));
  const detail: WorkItemDetail = {
    item,
    messages,
    screenshots: input.screenshots ?? [],
    ...(input.spawnedTicketId ? { spawnedTicketId: input.spawnedTicketId } : {}),
  };
  if (staff) {
    detail.runs = input.runs ?? [];
    detail.review = input.review ?? null;
    detail.land = input.land ?? null;
  }
  return detail;
}

/* ——————————————————————— capabilities (pure) ——————————————————————— */

export interface CapabilityFacts {
  isAdmin: boolean;
  /** An agent token is a client credential: it never reaches the workbench. */
  viaAgent?: boolean;
  developerProjectIds: string[];
  projectRoles: Record<string, ProjectRole>;
  /** Attached to projects, owns none, and every attachment is a reporter. */
  reporterOnly: boolean;
  /** The global `clientPublish` setting. */
  clientPublish: boolean;
  canUseAssistant: boolean;
}

/**
 * Everything a screen needs to decide what to render, resolved once. This
 * replaces `user.role`, `access`, `projectRole` and `reporterOnly`: a client
 * never branches on a role string again.
 */
export interface Capabilities {
  superAdmin: boolean;
  canUseWorkbench: boolean;
  canSeeBilling: boolean;
  canPublish: boolean;
  canConnectAssistant: boolean;
  canManageFactory: boolean;
  developerProjectIds: string[];
  projectRoles: Record<string, ProjectRole>;
}

/**
 * The role a screen labels a project with. Ownership beats the link role, and
 * an admin is the owner of everything: this is what v1's `/portal/me` computed
 * inline, resolved once here instead of in every component.
 */
export function capabilityProjectRoles(input: {
  superAdmin: boolean;
  linkRoles: Record<string, LinkRole>;
  ownedProjectIds: string[];
}): Record<string, ProjectRole> {
  if (input.superAdmin) {
    const owned = Object.fromEntries(input.ownedProjectIds.map((id) => [id, 'owner' as ProjectRole]));
    const linked = Object.fromEntries(
      Object.entries(input.linkRoles).map(([id, role]) => [id, role as ProjectRole]),
    );
    return { ...linked, ...owned };
  }
  const roles: Record<string, ProjectRole> = {};
  for (const [id, role] of Object.entries(input.linkRoles)) roles[id] = role;
  for (const id of input.ownedProjectIds) roles[id] = 'owner';
  return roles;
}

export function computeCapabilities(facts: CapabilityFacts): Capabilities {
  const superAdmin = facts.isAdmin && !facts.viaAgent;
  const developerProjectIds = facts.viaAgent ? [] : [...facts.developerProjectIds];
  const canUseWorkbench = superAdmin || developerProjectIds.length > 0;
  const decidable = Object.values(facts.projectRoles).some((role) => role === 'owner' || role === 'approver');
  return {
    superAdmin,
    canUseWorkbench,
    // A reporter-only account files proposals and follows work; the meter, the
    // budget and the bill are not theirs to see.
    canSeeBilling: superAdmin || !facts.reporterOnly,
    canPublish: superAdmin || (facts.clientPublish && !facts.reporterOnly && decidable),
    canConnectAssistant: facts.canUseAssistant,
    // Factory tenancy and products stay admin-only (projectAccess.ts).
    canManageFactory: superAdmin,
    developerProjectIds,
    projectRoles: { ...facts.projectRoles },
  };
}

/* ——————————————————————— project projection (pure) ——————————————————————— */

export interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  kind: string;
  brief?: string | null;
  repo: string | null;
  repo_kind: string;
  repo_wanted: number;
  repo_error: string | null;
  github_installation_id?: number | null;
  created_by?: string | null;
  created_at: number;
  solutions: string;
  deploy_target: string | null;
  house_rules?: string | null;
  protected_areas?: string | null;
  monthly_budget_cents?: number | null;
  owner_user_id: string | null;
  tenant_id?: string | null;
  owner_name?: string | null;
  owner_email?: string | null;
  slack_channel_id?: string | null;
  watchmen_config?: string | null;
  digest_enabled?: number | null;
  last_digest_week?: string | null;
  project_role?: string | null;
  product_id?: string | null;
  product_slug?: string | null;
  product_name?: string | null;
  product_is_default?: number | null;
  product_factory_enabled?: number | null;
  product_main_project_id?: string | null;
  product_main_project_name?: string | null;
}

export interface ProjectCounts {
  requests: number;
  proposals: number;
  awaitingApproval: number;
  inProgress: number;
  awaitingReview: number;
  done: number;
  unpublishedDone: number;
  sites: number;
  people: number;
}

export interface ProjectNextStep {
  id: ProjectNextStepId;
  actor: 'ptech' | 'owner' | 'you' | 'none';
  /** A stable machine reason the client switches on; never a sentence. */
  reason: string;
}

export interface ProjectNextStepFacts {
  ownerUserId: string | null;
  /** Required credentials the project has not stored yet (integrations). */
  missingCredentialCount: number;
  /** `solutions` says the project delivers a web product. */
  needsWebDelivery: boolean;
  hasDeployTarget: boolean;
  siteCount: number;
  requestCount: number;
  awaitingApproval: number;
  unpublishedDone: number;
  published: boolean;
  memberCount: number;
  intakeState: 'idle' | 'working' | 'done' | 'failed';
}

/**
 * The one banner a project shows, in a fixed order so two screens never
 * disagree: owner_needed → connect → intake → approve → publish → invite →
 * ready. Deterministic: same facts in, same step out.
 */
export function computeNextStep(facts: ProjectNextStepFacts): ProjectNextStep {
  if (!facts.ownerUserId) return { id: 'owner_needed', actor: 'ptech', reason: 'no_owner' };
  if (facts.missingCredentialCount > 0) return { id: 'connect', actor: 'owner', reason: 'credentials_missing' };
  if (facts.needsWebDelivery && (!facts.hasDeployTarget || facts.siteCount === 0)) {
    return { id: 'connect', actor: 'owner', reason: 'deploy_target_missing' };
  }
  if (facts.intakeState === 'working') return { id: 'intake', actor: 'you', reason: 'intake_running' };
  if (facts.requestCount === 0) return { id: 'intake', actor: 'you', reason: 'no_request' };
  if (facts.awaitingApproval > 0) return { id: 'approve', actor: 'ptech', reason: 'approval_waiting' };
  if (facts.unpublishedDone > 0) return { id: 'publish', actor: 'you', reason: 'preview_unpublished' };
  if (!facts.published) return { id: 'publish', actor: 'you', reason: 'not_live' };
  if (facts.memberCount < 2) return { id: 'invite', actor: 'owner', reason: 'no_team' };
  return { id: 'ready', actor: 'none', reason: 'ready' };
}

export interface DeployTargetView {
  provider: string;
  kind: string;
  name: string;
  productionBranch: string | null;
  builds: string;
}

export interface IdentityShotView {
  url: string;
  pageUrl: string | null;
  createdAt: number;
}

export interface ProjectView {
  id: string;
  slug: string;
  name: string;
  kind: ProjectKind;
  solutions: string[];
  repoKind: RepoKind;
  repo: string | null;
  repoWanted: boolean;
  repoError: string | null;
  deployTarget: DeployTargetView | null;
  identityShot: IdentityShotView | null;
  site: SiteView | null;
  sites: SiteView[];
  projectRole: ProjectRole;
  isOwner: boolean;
  ownerUserId: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
  tenantId: string | null;
  productId: string | null;
  productName: string | null;
  isMainProject: boolean | null;
  factoryEnabled: boolean;
  product: { id: string; name: string | null; isDefault: boolean; factoryEnabled: boolean } | null;
  houseRules: string[];
  protectedAreas: ProtectedArea[];
  monthlyBudgetCents: number | null;
  monthlySpentCents: number | null;
  watchmen: unknown;
  digestEnabled: boolean;
  lastDigestWeek: string | null;
  createdAt: number;
  counts: ProjectCounts;
  nextStep: ProjectNextStep;
  /** Read-only portal bots: live or ready preview only; never model/credential data. */
  bots: Array<{ slug: string; name: string; role: string; iconUrl: string; host: string; url: string; kind: 'live' | 'preview'; label: string }>;
  /** Only on `/app/projects/:id`. */
  onboarding?: OnboardingSnapshot | null;
}

export interface ProjectViewExtras {
  role: ProjectRole;
  isOwner: boolean;
  sites: SiteView[];
  identityShot?: IdentityShotView | null;
  counts: ProjectCounts;
  nextStep: ProjectNextStep;
  onboarding?: OnboardingSnapshot | null;
  bots?: Array<{ slug: string; name: string; role: string; iconUrl: string; host: string; url: string; kind: 'live' | 'preview'; label: string }>;
  monthlySpentCents?: number | null;
  /** A client view: identifiers that name the client's own account are dropped. */
  clientSafe?: boolean;
}

/**
 * One project, normalized camelCase. `sites` and `deployTarget` are the only
 * hosting truth a client sees; the Cloudflare connection id never leaves the
 * worker, and the account id is dropped for a client viewer.
 */
export function toProjectView(row: ProjectRow, extras: ProjectViewExtras): ProjectView {
  const reporter = extras.role === 'reporter';
  const sites = extras.sites.map((site) =>
    extras.clientSafe && site.cloudflare
      ? { ...site, cloudflare: { ...site.cloudflare, accountId: null } }
      : site,
  );
  const target = readDeployTarget(row.deploy_target);
  const watchmen = parseWatchmenConfig(row.watchmen_config ?? null);
  const productDisplayName = row.product_id ? (row.product_name ?? row.product_main_project_name ?? row.product_slug ?? null) : null;
  const view: ProjectView = {
    id: row.id,
    slug: row.slug,
    name: row.name,
    kind: isProjectKind(row.kind) ? row.kind : 'existing',
    solutions: parseSolutions(row.solutions),
    repoKind: isRepoKind(row.repo_kind) ? row.repo_kind : 'none',
    repo: row.repo,
    repoWanted: Boolean(row.repo_wanted),
    repoError: row.repo_error,
    deployTarget: target
      ? {
          provider: target.provider,
          kind: target.kind,
          name: target.name,
          productionBranch: target.productionBranch ?? null,
          builds: target.builds ?? 'fleet',
        }
      : null,
    identityShot: extras.identityShot ?? null,
    site: sites[0] ?? null,
    sites,
    projectRole: extras.role,
    isOwner: extras.isOwner,
    ownerUserId: row.owner_user_id ?? null,
    ownerName: row.owner_name ?? null,
    ownerEmail: extras.clientSafe ? null : (row.owner_email ?? null),
    tenantId: extras.clientSafe ? null : (row.tenant_id ?? null),
    productId: extras.clientSafe ? null : (row.product_id ?? null),
    productName: extras.clientSafe ? null : productDisplayName,
    isMainProject: extras.clientSafe ? null : Boolean(row.product_main_project_id && row.product_main_project_id === row.id),
    // Factory mode is a property of the project's product, never of the viewer.
    factoryEnabled: Boolean(row.product_factory_enabled) && !reporter,
    product: row.product_id
      ? {
          id: row.product_id,
          name: row.product_name ?? null,
          isDefault: Boolean(row.product_is_default),
          factoryEnabled: Boolean(row.product_factory_enabled),
        }
      : null,
    houseRules: parseHouseRules(row.house_rules ?? null),
    protectedAreas: parseProtectedAreas(row.protected_areas ?? null),
    monthlyBudgetCents: reporter ? null : (row.monthly_budget_cents ?? null),
    monthlySpentCents: reporter ? null : (extras.monthlySpentCents ?? null),
    // A reporter only learns whether the watchmen are on, never the config.
    watchmen: reporter ? { enabled: Boolean(watchmen?.enabled) } : watchmen,
    digestEnabled: Boolean(row.digest_enabled),
    lastDigestWeek: row.last_digest_week ?? null,
    createdAt: row.created_at,
    counts: extras.counts,
    nextStep: extras.nextStep,
    bots: extras.bots ?? [],
  };
  if (extras.onboarding !== undefined) view.onboarding = extras.onboarding;
  return view;
}

/* ——————————————————————— the caller ——————————————————————— */

type AppUser = {
  id: string;
  email: string;
  name: string | null;
  role: 'client' | 'admin';
  locale?: string | null;
  translation?: string | null;
};

export interface AppCaller {
  user: AppUser;
  viaAgent: boolean;
  superAdmin: boolean;
  developerProjectIds: string[];
  projectIds: string[];
  /** Only what `user_projects` says; ownership is read off the project row. */
  projectRoles: Record<string, LinkRole>;
  /** `projects.owner_user_id`: the projects this person pays for. */
  ownedProjectIds: string[];
  reporterOnly: boolean;
}

function bearer(request: Request): string {
  const header = request.headers.get('authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

/**
 * The signed-in person, or the client an agent token acts for. An agent token
 * is a client credential: it resolves to a client caller with no workbench
 * powers, exactly as `/admin/*` refuses `viaAgent` in portal.ts.
 */
export async function loadCaller(env: Env, request: Request): Promise<AppCaller | null> {
  const token = bearer(request);
  if (!token) return null;
  const viaAgent = token.startsWith(AGENT_TOKEN_PREFIX);
  const user = viaAgent ? await agentUser(env, token) : await sessionUser(env, token);
  if (!user) return null;

  const developerProjectIds = viaAgent ? [] : (await accessFor(env, user)).developerProjectIds;
  const { results } = await env.DB.prepare(
    'SELECT project_id, project_role FROM user_projects WHERE user_id = ? ORDER BY project_id',
  )
    .bind(user.id)
    .all<{ project_id: string; project_role: string }>();
  const projectIds: string[] = [];
  const projectRoles: Record<string, LinkRole> = {};
  for (const row of results ?? []) {
    projectIds.push(row.project_id);
    projectRoles[row.project_id] = row.project_role === 'reporter' ? 'reporter' : 'approver';
  }
  const owned = await env.DB.prepare('SELECT id FROM projects WHERE owner_user_id = ? ORDER BY id')
    .bind(user.id)
    .all<{ id: string }>();
  const superAdmin = !viaAgent && user.role === 'admin';
  return {
    user,
    viaAgent,
    superAdmin,
    developerProjectIds,
    projectIds,
    projectRoles,
    ownedProjectIds: (owned.results ?? []).map((row) => row.id),
    reporterOnly: superAdmin ? false : await isReporterOnly(env, user.id),
  };
}

/** The viewer record for one row: the role is this caller's role *on that item*. */
function viewerFor(caller: AppCaller, row: TicketRow): WorkItemViewer {
  const projectId = row.project_id;
  return {
    userId: caller.user.id,
    role: resolveViewerRole({
      isAdmin: caller.superAdmin,
      isTrustedDev: projectId ? caller.developerProjectIds.includes(projectId) : false,
      isProjectOwner: Boolean(projectId) && row.project_owner_id === caller.user.id,
      isOnProject: projectId ? caller.projectIds.includes(projectId) : false,
      projectRole: projectId ? (caller.projectRoles[projectId] ?? null) : null,
      isAuthor: row.user_id === caller.user.id,
    }),
    projectIds: caller.projectIds,
    developerProjectIds: caller.developerProjectIds,
  };
}

/** The SQL half of the gate: the rows a caller may see at all. */
export function workScope(caller: AppCaller): { sql: string; bindings: string[] } {
  if (caller.superAdmin) return { sql: '1 = 1', bindings: [] };
  const parts = [VISIBLE_TICKETS_SQL];
  const bindings = [caller.user.id, caller.user.id];
  if (caller.developerProjectIds.length) {
    parts.push(DEV_PROJECTS_SQL);
    bindings.push(caller.user.id);
  }
  return { sql: `(${parts.join(' OR ')})`, bindings };
}

/** The projects a caller may open: links, ownership or a trusted-dev grant. */
export function projectsScope(caller: AppCaller): { sql: string; bindings: string[] } {
  if (caller.superAdmin) return { sql: '1 = 1', bindings: [] };
  return {
    sql: `(EXISTS (SELECT 1 FROM user_projects up2 WHERE up2.project_id = p.id AND up2.user_id = ?)
        OR p.owner_user_id = ?
        OR EXISTS (SELECT 1 FROM project_memberships pm WHERE pm.project_id = p.id AND pm.user_id = ? AND pm.member_type = 'trusted_developer'))`,
    bindings: [caller.user.id, caller.user.id, caller.user.id],
  };
}

/* ——————————————————————— lenses (pure) ——————————————————————— */

/** How many rows one `/app/work` request considers. Counts cover this window. */
export const MAX_WORK_ROWS = 500;
const DEFAULT_LIMIT = 60;
const MAX_LIMIT = 200;

const DECISION_ORDER: Record<DecisionKind, number> = {
  approve_work: 0,
  review_output: 1,
  answer_client: 2,
  approve_proposal: 3,
  publish_preview: 4,
  none: 9,
};

const BOARD_ORDER: Record<Status, number> = {
  new: 0,
  approved: 1,
  in_progress: 2,
  review: 3,
  done: 4,
  declined: 5,
};

/**
 * A lens is a saved filter over the same items. `job` is invisible everywhere
 * except `system_jobs`, server-side: that is the one rule that removes most of
 * the noise from the nine places a ticket shows up in v1.
 */
export function lensMatches(lens: WorkLens, item: WorkItemView): boolean {
  if (lens === 'system_jobs') return item.kind === 'job';
  if (item.kind === 'job') return false;
  switch (lens) {
    case 'today':
      return item.decision.kind !== 'none';
    case 'open':
    case 'board':
    case 'by_project':
      return item.status !== 'done' && item.status !== 'declined';
    case 'queue':
      return item.status === 'approved';
    case 'done':
      return item.status === 'done' || item.status === 'declined';
    default:
      return true;
  }
}

function lensOrder(lens: WorkLens, a: WorkItemView, b: WorkItemView): number {
  if (lens === 'today') {
    const byDecision = DECISION_ORDER[a.decision.kind] - DECISION_ORDER[b.decision.kind];
    if (byDecision !== 0) return byDecision;
    return b.updatedAt - a.updatedAt || b.id - a.id;
  }
  if (lens === 'board') {
    const byStatus = BOARD_ORDER[a.status] - BOARD_ORDER[b.status];
    if (byStatus !== 0) return byStatus;
    return b.updatedAt - a.updatedAt || b.id - a.id;
  }
  if (lens === 'by_project') {
    const byProject = (a.projectName ?? '\uffff').localeCompare(b.projectName ?? '\uffff');
    if (byProject !== 0) return byProject;
    return b.updatedAt - a.updatedAt || b.id - a.id;
  }
  if (lens === 'queue') return a.updatedAt - b.updatedAt || a.id - b.id;
  return b.updatedAt - a.updatedAt || b.id - a.id;
}

export interface WorkCounts {
  total: number;
  byLens: Record<WorkLens, number>;
  byKind: Record<WorkItemKind, number>;
}

/** Counts for every lens, from the caller's whole visible window. */
export function countWork(items: WorkItemView[]): WorkCounts {
  const byLens = Object.fromEntries(WORK_LENSES.map((id) => [id, 0])) as Record<WorkLens, number>;
  const byKind: Record<WorkItemKind, number> = { request: 0, task: 0, proposal: 0, job: 0 };
  for (const item of items) {
    byKind[item.kind] += 1;
    for (const id of WORK_LENSES) if (lensMatches(id, item)) byLens[id] += 1;
  }
  return { total: items.length, byLens, byKind };
}

/* ——————————————————————— EveryApp queued writes in Today (pure) ——————————————————————— */

/**
 * A write an app tool asked for through the client's EveryApp Gateway, waiting
 * for a person. It is a `queued_writes` row like any connector write; Today
 * shows it beside the ticket decisions, and approving it is the existing
 * queued-write approve/reject route — there is no EveryApp-specific approval.
 */
export interface QueuedWriteDecisionView {
  id: string;
  kind: 'connector_write';
  source: 'everyapp';
  tenantId: string;
  projectId: string | null;
  projectName: string | null;
  /** The Gateway tool, e.g. `crm_create_deal`. */
  operation: string;
  app: string | null;
  gateway: string | null;
  destructive: boolean;
  createdAt: number;
  title: string;
  actions: ('approve' | 'reject')[];
  approvePath: string;
  rejectPath: string;
}

export interface QueuedWriteRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  operation: string;
  created_at: number;
  project_name?: string | null;
  connector_slug?: string | null;
  definition_json?: string | null;
}

/** One pending EveryApp write as a Today decision; null for any other connector. */
export function toEveryAppDecision(row: QueuedWriteRow): QueuedWriteDecisionView | null {
  if (!row.connector_slug || !/^everyapp-[0-9a-f]{12}$/.test(row.connector_slug)) return null;
  let definition: { everyapp?: { gatewayDomain?: unknown }; operations?: { name?: unknown; app?: unknown; destructive?: unknown }[] } = {};
  try { definition = JSON.parse(row.definition_json || '{}'); } catch { definition = {}; }
  const op = (Array.isArray(definition.operations) ? definition.operations : []).find((o) => o?.name === row.operation);
  const gateway = typeof definition.everyapp?.gatewayDomain === 'string' ? definition.everyapp.gatewayDomain : null;
  const tenant = encodeURIComponent(row.tenant_id);
  const id = encodeURIComponent(row.id);
  return {
    id: row.id,
    kind: 'connector_write',
    source: 'everyapp',
    tenantId: row.tenant_id,
    projectId: row.project_id,
    projectName: row.project_name ?? null,
    operation: row.operation,
    app: typeof op?.app === 'string' ? op.app : null,
    gateway,
    destructive: op?.destructive === true,
    createdAt: row.created_at,
    title: `EveryApp: ${row.operation} waiting`,
    actions: ['approve', 'reject'],
    approvePath: `/factory/tenants/${tenant}/queued-writes/${id}/approve`,
    rejectPath: `/factory/tenants/${tenant}/queued-writes/${id}/reject`,
  };
}

/**
 * Pending EveryApp writes the caller decides: every one for a super admin,
 * else those on projects they own. A reporter, member or agent token sees none.
 */
async function pendingEveryAppDecisions(env: Env, caller: AppCaller): Promise<QueuedWriteDecisionView[]> {
  if (caller.viaAgent) return [];
  if (!caller.superAdmin && caller.ownedProjectIds.length === 0) return [];
  const scoped = caller.superAdmin ? '' : `AND qw.project_id IN (${caller.ownedProjectIds.map(() => '?').join(',')})`;
  try {
    const { results } = await env.DB.prepare(
      `SELECT qw.id, qw.tenant_id, qw.project_id, qw.operation, qw.created_at,
              p.name AS project_name, c.slug AS connector_slug, c.definition_json
         FROM queued_writes qw
         JOIN connector_bindings b ON b.id = qw.binding_id
         JOIN connectors c ON c.id = b.connector_id
         LEFT JOIN projects p ON p.id = qw.project_id
        WHERE qw.status = 'pending' AND c.slug LIKE 'everyapp-%' ${scoped}
        ORDER BY qw.created_at ASC
        LIMIT 100`,
    )
      .bind(...(caller.superAdmin ? [] : caller.ownedProjectIds))
      .all<QueuedWriteRow>();
    return (results ?? []).map(toEveryAppDecision).filter((d): d is QueuedWriteDecisionView => d !== null);
  } catch {
    // A database without the factory tables has no queued writes.
    return [];
  }
}

/* ——————————————————————— small server helpers ——————————————————————— */

type AppCtx = Context<HonoEnv>;

const reply = (c: AppCtx, data: unknown, status = 200): Response =>
  json(data, status, c.req.header('origin') ?? null);

function intParam(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function isWorkLens(value: string | undefined): value is WorkLens {
  return typeof value === 'string' && (WORK_LENSES as readonly string[]).includes(value);
}

/** A `since` cursor in unix seconds; a millisecond value is accepted too. */
export function parseSince(raw: string | null | undefined): number {
  const value = Number(raw ?? '');
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value > 1e11 ? value / 1000 : value);
}

/**
 * How many required credentials a project's solutions still need stored. The
 * count comes from the integrations the solutions name, not from the node
 * capabilities in `solutions.requires` (`os:macos`, `xcode`): those are facts
 * about the machine that builds, never something a client can connect.
 */
export function missingCredentialCount(solutions: unknown, stored: Iterable<string>): number {
  const present = new Set(stored);
  const catalog = new Map(INTEGRATION_CATALOG.map((entry) => [entry.id, entry]));
  // The stored column is JSON; a caller may also hand the array straight in.
  const ids = typeof solutions === 'string' ? parseSolutions(solutions) : Array.isArray(solutions) ? solutions : [];
  let missing = 0;
  for (const ref of integrationsFor(ids)) {
    if (ref.optional) continue;
    const entry = catalog.get(ref.id);
    if (entry) missing += integrationStatus(entry, present).missing.length;
  }
  return missing;
}

async function storedSecretNames(env: Env, projectId: string): Promise<string[]> {
  try {
    const { results } = await env.DB.prepare('SELECT name FROM project_secrets WHERE project_id = ?')
      .bind(projectId)
      .all<{ name: string }>();
    return (results ?? []).map((row) => row.name);
  } catch {
    return [];
  }
}

/** `working` while an intake ticket is in flight, so a reload is safe. */
async function intakeState(env: Env, projectId: string, ownerId: string | null): Promise<'idle' | 'working' | 'done' | 'failed'> {
  const row = await env.DB.prepare(
    `SELECT status FROM tickets
      WHERE kind = 'intake' AND (project_id = ? OR (? IS NOT NULL AND user_id = ?))
      ORDER BY id DESC LIMIT 1`,
  )
    .bind(projectId, ownerId, ownerId)
    .first<{ status: string }>();
  if (!row?.status) return 'idle';
  if (row.status === 'declined') return 'failed';
  if (row.status === 'review' || row.status === 'done') return 'done';
  return 'working';
}

/* ——————————————————————— the sub-app ——————————————————————— */

export const appReadModels = new Hono<HonoEnv>();

/**
 * The same origin allow-list the portal applies to its token-bearing routes.
 * A bearer GET from a foreign origin is refused before any row is read; a
 * preflight is answered here so the browser never sees a 401 for an OPTIONS.
 */
appReadModels.use('/app/*', async (c, next) => {
  const origin = c.req.header('origin') ?? null;
  if (origin && !isAllowedOrigin(origin)) return reply(c, { error: 'origin_not_allowed' }, 403);
  if (c.req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
  return next();
});

/** 1. Identity plus one capability object. */
appReadModels.get('/app/session', async (c) => {
  const env = c.env;
  const caller = await loadCaller(env, c.req.raw);
  if (!caller) return reply(c, { error: 'unauthorized' }, 401);
  const settings = await getSettings(env);
  const capabilities = computeCapabilities({
    isAdmin: caller.user.role === 'admin',
    viaAgent: caller.viaAgent,
    developerProjectIds: caller.developerProjectIds,
    projectRoles: capabilityProjectRoles({
      superAdmin: caller.superAdmin,
      linkRoles: caller.projectRoles,
      ownedProjectIds: caller.ownedProjectIds,
    }),
    reporterOnly: caller.reporterOnly,
    clientPublish: settings.clientPublish,
    canUseAssistant: canUseAssistant(env, { email: caller.user.email, role: caller.user.role }),
  });
  return reply(c, {
    user: {
      id: caller.user.id,
      email: caller.user.email,
      name: caller.user.name ?? null,
      locale: caller.user.locale ?? null,
      translation: caller.user.translation ?? null,
      viaAgent: caller.viaAgent,
    },
    capabilities,
  });
});

/** 2. One lens over the caller's work. */
appReadModels.get('/app/work', async (c) => {
  const env = c.env;
  const caller = await loadCaller(env, c.req.raw);
  if (!caller) return reply(c, { error: 'unauthorized' }, 401);

  const requested = c.req.query('lens');
  const lens: WorkLens = isWorkLens(requested) ? requested : 'open';
  const projectFilter = c.req.query('project') || null;
  const cursor = intParam(c.req.query('cursor'), 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = intParam(c.req.query('limit'), DEFAULT_LIMIT, 1, MAX_LIMIT);
  const scope = workScope(caller);
  const { results } = await env.DB.prepare(
    `SELECT t.*, ${LATEST_RUN_STATUS_SQL}, p.name AS project_name, p.slug AS project_slug, p.owner_user_id AS project_owner_id,
            u.email AS client_email
       FROM tickets t
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN users u ON u.id = t.user_id
      WHERE ${scope.sql} ${projectFilter ? 'AND t.project_id = ?' : ''}
      ORDER BY t.updated_at DESC, t.id DESC
      LIMIT ?`,
  )
    .bind(...scope.bindings, ...(projectFilter ? [projectFilter] : []), MAX_WORK_ROWS)
    .all<TicketRow>();

  const visible: WorkItemView[] = [];
  for (const row of results ?? []) {
    const item = toWorkItemView(row, viewerFor(caller, row));
    if (item) visible.push(item);
  }
  const items = visible.filter((item) => lensMatches(lens, item)).sort((a, b) => lensOrder(lens, a, b));
  const nextCursor = cursor + limit < items.length ? cursor + limit : null;
  // Today also holds the connector writes waiting for this person (EveryApp app tools).
  const decisions = lens === 'today'
    ? (await pendingEveryAppDecisions(env, caller)).filter((d) => !projectFilter || d.projectId === projectFilter)
    : undefined;
  return reply(c, {
    lens,
    items: items.slice(cursor, cursor + limit),
    nextCursor,
    counts: countWork(visible),
    ...(decisions ? { decisions } : {}),
  });
});

/** 3. One item: the normalized envelope. */
appReadModels.get('/app/work/:id', async (c) => {
  const env = c.env;
  const caller = await loadCaller(env, c.req.raw);
  if (!caller) return reply(c, { error: 'unauthorized' }, 401);
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) return reply(c, { error: 'not_found' }, 404);

  const row = await env.DB.prepare(
    `SELECT t.*, ${LATEST_RUN_STATUS_SQL}, p.name AS project_name, p.slug AS project_slug, p.owner_user_id AS project_owner_id,
            u.email AS client_email
       FROM tickets t
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN users u ON u.id = t.user_id
      WHERE t.id = ?`,
  )
    .bind(id)
    .first<TicketRow>();
  if (!row) return reply(c, { error: 'not_found' }, 404);
  const viewer = viewerFor(caller, row);
  if (!toWorkItemView(row, viewer)) return reply(c, { error: 'not_found' }, 404);

  const staff = canSeeInternals(viewer.role);
  const { results } = await env.DB.prepare(
    `SELECT id, author, body, internal, created_at, lang, feedback, judge_held, judge_note
       FROM ticket_messages WHERE ticket_id = ? ORDER BY id`,
  )
    .bind(id)
    .all<TicketMessageRow>();
  // The reader's own language, from the existing bridge; a translation is a
  // best-effort extra and never blocks the envelope.
  const messages = await threadFor(env, id, results ?? [], staff ? 'ali' : 'client', (p) => {
    void Promise.resolve(p).catch(() => {});
  }, 2000);

  const input: WorkItemDetailInput = {
    messages,
    screenshots: await screenshotsFor(env, id, siteUrl(env)),
  };
  if (staff) {
    input.runs = await ticketRuns(env, id);
    input.review = await latestReview(env, id);
    input.land = {
      requestedAt: row.land_requested_at ?? null,
      ref: row.landed_ref ?? null,
      sha: row.landed_sha ?? null,
    };
    input.spawnedTicketId = row.kind === 'intake' ? await spawnedTicketId(env, id, row.user_id) : null;
  }
  const detail = toWorkItemDetail(row, viewer, input);
  if (!detail) return reply(c, { error: 'not_found' }, 404);
  return reply(c, detail);
});

/** The real request an intake ticket filed, when it filed one. */
async function spawnedTicketId(env: Env, ticketId: number, userId: string): Promise<number | null> {
  const action = await env.DB.prepare(
    `SELECT result_json FROM ticket_actions WHERE ticket_id = ? AND action = 'file_request' ORDER BY id DESC LIMIT 1`,
  )
    .bind(ticketId)
    .first<{ result_json: string | null }>();
  if (!action?.result_json) return null;
  let childId: number | null = null;
  try {
    const parsed = JSON.parse(action.result_json) as { ticket?: { id?: unknown } };
    if (typeof parsed?.ticket?.id === 'number') childId = parsed.ticket.id;
  } catch {
    return null;
  }
  if (childId === null) return null;
  const child = await env.DB.prepare('SELECT id FROM tickets WHERE id = ? AND user_id = ?')
    .bind(childId, userId)
    .first<{ id: number }>();
  return child?.id ?? null;
}

/** 4a. Every project the caller may open. */
appReadModels.get('/app/projects', async (c) => {
  const env = c.env;
  const caller = await loadCaller(env, c.req.raw);
  if (!caller) return reply(c, { error: 'unauthorized' }, 401);
  const rows = await loadProjects(env, caller);
  // One settings read and one screenshot read for the whole directory: this is
  // a 10s poll, not a page render.
  const settings = await getSettings(env);
  const shots = rows.length ? await latestShotsByProject(env, rows.map((row) => row.id), siteUrl(env)) : new Map();
  const projects = await Promise.all(
    rows.map((row) => projectViewFor(env, caller, row, { withOnboarding: false, settings, shots })),
  );
  return reply(c, { projects });
});

/** 4b. One project, with the onboarding snapshot. */
appReadModels.get('/app/projects/:id', async (c) => {
  const env = c.env;
  const caller = await loadCaller(env, c.req.raw);
  if (!caller) return reply(c, { error: 'unauthorized' }, 401);
  const row = await projectRow(env, caller, c.req.param('id'));
  if (!row) return reply(c, { error: 'not_found' }, 404);
  return reply(c, { project: await projectViewFor(env, caller, row, { withOnboarding: true }) });
});

/** 5. A change cursor for a visible tab's 10s poll. */
appReadModels.get('/app/changes', async (c) => {
  const env = c.env;
  const caller = await loadCaller(env, c.req.raw);
  if (!caller) return reply(c, { error: 'unauthorized' }, 401);

  const since = parseSince(c.req.query('since'));
  type Marks = { work: number; projects: number; sites: number; runs: number; inbox: number; fleet: number; settings: number };
  const empty: Marks = { work: 0, projects: 0, sites: 0, runs: 0, inbox: 0, fleet: 0, settings: 0 };
  let marks: Marks = empty;
  try {
    const row = await env.DB.prepare(
      `SELECT
         (SELECT COALESCE(MAX(updated_at), 0) FROM tickets) AS work,
         (SELECT COALESCE(MAX(created_at), 0) FROM projects) AS projects,
         (SELECT COALESCE(MAX(updated_at), 0) FROM sites) AS sites,
         (SELECT COALESCE(MAX(COALESCE(finished_at, started_at)), 0) FROM ticket_runs) AS runs,
         (SELECT COALESCE(MAX(COALESCE(handled_at, created_at)), 0) FROM superagent_inbox) AS inbox,
         (SELECT COALESCE(MAX(last_seen_at), 0) FROM nodes) AS fleet,
         (SELECT COALESCE(MAX(updated_at), 0) FROM settings) AS settings`,
    ).first<Marks>();
    if (row) marks = { ...empty, ...row };
  } catch {
    // A database without an optional desk's table still answers for the rest.
    const row = await env.DB.prepare(
      `SELECT
         (SELECT COALESCE(MAX(updated_at), 0) FROM tickets) AS work,
         (SELECT COALESCE(MAX(created_at), 0) FROM projects) AS projects,
         (SELECT COALESCE(MAX(updated_at), 0) FROM sites) AS sites,
         (SELECT COALESCE(MAX(COALESCE(finished_at, started_at)), 0) FROM ticket_runs) AS runs`,
    ).first<Partial<Marks>>();
    if (row) marks = { ...empty, ...row };
  }
  const cursor = Math.max(marks.work, marks.projects, marks.sites, marks.runs, marks.inbox, marks.fleet, marks.settings);
  return reply(c, {
    cursor,
    cursorMs: cursor * 1000,
    changed: {
      work: marks.work > since || marks.runs > since,
      projects: marks.projects > since || marks.sites > since,
      inbox: marks.inbox > since,
      fleet: marks.fleet > since,
      settings: marks.settings > since,
    },
  });
});

/* ——————————————————————— project loading ——————————————————————— */

const PROJECT_COLUMNS = `p.id, p.slug, p.name, p.kind, p.brief, p.repo, p.repo_kind, p.repo_wanted, p.repo_error,
  p.github_installation_id, p.created_by, p.created_at, p.solutions, p.deploy_target,
  p.house_rules, p.protected_areas, p.monthly_budget_cents, p.owner_user_id, p.tenant_id, p.slack_channel_id,
  p.watchmen_config, p.digest_enabled, p.last_digest_week, p.product_id,
  uo.name AS owner_name, uo.email AS owner_email,
  up.project_role, pr.slug AS product_slug, pr.name AS product_name, pr.is_default AS product_is_default,
  pr.factory_enabled AS product_factory_enabled, pr.main_project_id AS product_main_project_id,
  mp.name AS product_main_project_name`;

async function loadProjects(env: Env, caller: AppCaller): Promise<ProjectRow[]> {
  const scope = projectsScope(caller);
  const { results } = await env.DB.prepare(
    `SELECT ${PROJECT_COLUMNS}
       FROM projects p
       LEFT JOIN users uo ON uo.id = p.owner_user_id
       LEFT JOIN products pr ON pr.id = p.product_id
       LEFT JOIN projects mp ON mp.id = pr.main_project_id
       LEFT JOIN user_projects up ON up.project_id = p.id AND up.user_id = ?
      WHERE ${scope.sql}
      ORDER BY p.name`,
  )
    .bind(caller.user.id, ...scope.bindings)
    .all<ProjectRow>();
  return results ?? [];
}

async function projectRow(env: Env, caller: AppCaller, projectId: string): Promise<ProjectRow | null> {
  const scope = projectsScope(caller);
  return env.DB.prepare(
    `SELECT ${PROJECT_COLUMNS}
       FROM projects p
       LEFT JOIN users uo ON uo.id = p.owner_user_id
       LEFT JOIN products pr ON pr.id = p.product_id
       LEFT JOIN projects mp ON mp.id = pr.main_project_id
       LEFT JOIN user_projects up ON up.project_id = p.id AND up.user_id = ?
      WHERE p.id = ? AND ${scope.sql}`,
  )
    .bind(caller.user.id, projectId, ...scope.bindings)
    .first<ProjectRow>();
}

const ONBOARDING_VIEWER: Record<ViewerRole, 'admin' | 'owner' | 'member' | 'trusted_dev'> = {
  admin: 'admin',
  trusted_dev: 'trusted_dev',
  owner: 'owner',
  approver: 'member',
  reporter: 'member',
  project_mate: 'member',
  stranger: 'member',
};

/** The viewer's project role, as the client-facing label. */
function projectRoleLabel(role: ViewerRole): ProjectRole {
  if (role === 'owner' || role === 'admin' || role === 'trusted_dev') return 'owner';
  if (role === 'reporter') return 'reporter';
  return 'approver';
}

interface ProjectContext {
  withOnboarding: boolean;
  settings?: Settings;
  shots?: Map<string, IdentityShotView & { runId: number }>;
}

async function projectViewFor(
  env: Env,
  caller: AppCaller,
  row: ProjectRow,
  context: ProjectContext,
): Promise<ProjectView> {
  const settings = context.settings ?? (await getSettings(env));
  const isTrustedDev = caller.developerProjectIds.includes(row.id);
  const role = resolveViewerRole({
    isAdmin: caller.superAdmin,
    isTrustedDev,
    isProjectOwner: row.owner_user_id === caller.user.id,
    isOnProject: caller.projectIds.includes(row.id),
    projectRole: caller.projectRoles[row.id] ?? null,
    isAuthor: false,
  });
  const ownerId = row.owner_user_id ?? null;
  const [siteRows, counts, secretNames, intake, bots] = await Promise.all([
    env.DB.prepare('SELECT * FROM sites WHERE project_id = ? ORDER BY is_primary DESC, created_at ASC')
      .bind(row.id)
      .all<SiteRow>(),
    projectCounts(env, row.id, ownerId),
    storedSecretNames(env, row.id),
    intakeState(env, row.id, ownerId),
    portalBotsFor(env, row.id),
  ]);
  const sites = (siteRows.results ?? [])
    .map((site) => siteView(site, settings.sitesDomain))
    .filter((site): site is SiteView => site !== null);
  const shots = context.shots ?? (sites.length ? await latestShotsByProject(env, [row.id], siteUrl(env)) : new Map());
  const shot = shots.get(row.id);
  const published = (siteRows.results ?? []).some(
    (site) => site.production_deploy !== null && site.production_deploy !== PLACEHOLDER_DEPLOY,
  );
  const nextStep = computeNextStep({
    ownerUserId: ownerId,
    missingCredentialCount: missingCredentialCount(row.solutions, secretNames),
    needsWebDelivery: capabilitiesFor(parseSolutions(row.solutions)).web,
    hasDeployTarget: Boolean(readDeployTarget(row.deploy_target)),
    siteCount: sites.length,
    requestCount: counts.requests + counts.proposals,
    awaitingApproval: counts.awaitingApproval,
    unpublishedDone: counts.unpublishedDone,
    published,
    memberCount: counts.people,
    intakeState: intake,
  });
  let onboarding: OnboardingSnapshot | null | undefined;
  if (context.withOnboarding) {
    onboarding = await buildProjectOnboarding(env, row.id, ONBOARDING_VIEWER[role], {}, { userId: caller.user.id });
  }
  return toProjectView(row, {
    role: projectRoleLabel(role),
    isOwner: row.owner_user_id === caller.user.id || caller.superAdmin,
    sites,
    identityShot: shot ? { url: shot.url, pageUrl: shot.pageUrl, createdAt: shot.createdAt } : null,
    counts,
    nextStep,
    onboarding,
    bots,
    clientSafe: !canSeeInternals(role),
  });
}

async function projectCounts(env: Env, projectId: string, ownerId: string | null): Promise<ProjectCounts> {
  const totals = await env.DB.prepare(
    `SELECT
       SUM(CASE WHEN t.kind = 'client' AND COALESCE(t.proposed, 0) = 0 THEN 1 ELSE 0 END) AS requests,
       SUM(CASE WHEN COALESCE(t.proposed, 0) = 1 THEN 1 ELSE 0 END) AS proposals,
       SUM(CASE WHEN t.status = 'new' AND COALESCE(t.proposed, 0) = 0 THEN 1 ELSE 0 END) AS awaiting_approval,
       SUM(CASE WHEN t.status IN ('approved', 'in_progress') THEN 1 ELSE 0 END) AS in_progress,
       SUM(CASE WHEN t.status = 'review' THEN 1 ELSE 0 END) AS awaiting_review,
       SUM(CASE WHEN t.status = 'done' THEN 1 ELSE 0 END) AS done,
       SUM(CASE WHEN t.status = 'done' AND t.published_at IS NULL THEN 1 ELSE 0 END) AS unpublished_done
     FROM tickets t WHERE t.project_id = ? AND t.review_of IS NULL`,
  )
    .bind(projectId)
    .first<Record<string, number | null>>();
  const [people, sites] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM (
         SELECT user_id FROM user_projects WHERE project_id = ?
          UNION SELECT ? WHERE ? IS NOT NULL
          UNION SELECT user_id FROM project_memberships WHERE project_id = ? AND member_type = 'trusted_developer'
       )`,
    )
      .bind(projectId, ownerId, ownerId, projectId)
      .first<{ n: number }>(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM sites WHERE project_id = ?').bind(projectId).first<{ n: number }>(),
  ]);
  const n = (value: number | null | undefined) => Number(value ?? 0);
  return {
    requests: n(totals?.requests),
    proposals: n(totals?.proposals),
    awaitingApproval: n(totals?.awaiting_approval),
    inProgress: n(totals?.in_progress),
    awaitingReview: n(totals?.awaiting_review),
    done: n(totals?.done),
    unpublishedDone: n(totals?.unpublished_done),
    sites: n(sites?.n),
    people: n(people?.n),
  };
}

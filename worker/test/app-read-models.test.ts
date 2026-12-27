/*
 * `/app/*` read models: the golden visibility matrix, the pure projections and
 * the routes over real SQLite.
 *
 * The matrix is the security contract. Ordering matters here too: every lens
 * test asserts that `kind: 'job'` is invisible outside `system_jobs`, and the
 * envelope tests assert that a client never receives runs, a review, landing
 * state, a judge note or an internal message.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/app-read-models.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  MAX_WORK_ROWS,
  PROJECT_NEXT_STEPS,
  appReadModels,
  canSeeInternals,
  capabilityProjectRoles,
  canSeeMoney,
  classifyWorkItem,
  computeCapabilities,
  computeDecision,
  computeNextActor,
  computeNextStep,
  countWork,
  lensMatches,
  missingCredentialCount,
  parseSince,
  resolveViewerRole,
  toProjectView,
  toWorkItemDetail,
  toWorkItemView,
  WORK_LENSES,
  type ProjectRow,
  type TicketRow,
  type ViewerRole,
  type WorkItemViewer,
} from '../src/appReadModels.ts';
import {
  SYSTEM_EVENT_CODES,
  formatSystemEvent,
  isStructuredSystemEvent,
  parseSystemEvent,
  systemEventKey,
} from '../src/eventCodes.ts';
import { sha256 } from '../src/shared.ts';

/* ——————————————————————— fixtures ——————————————————————— */

const ADMIN = 'u-admin';
const OWNER = 'u-owner';
const APPROVER = 'u-approver';
const REPORTER = 'u-reporter';
const MATE = 'u-mate';
const DEV = 'u-dev';
const STRANGER = 'u-stranger';
const OUTSIDER = 'u-outsider';

const PROJECT = 'p-leziz';

/** A ticket carrying every sensitive field with a recognisable value. */
function ticket(overrides: Partial<TicketRow> = {}): TicketRow {
  return {
    id: 7,
    user_id: OWNER,
    project_id: PROJECT,
    site_id: 's-1',
    title: 'Add a price list page',
    title_en: null,
    status: 'review',
    kind: 'client',
    source: 'portal',
    attention: 'checked',
    priority: 0,
    proposed: 0,
    proposal_source: null,
    reporter_name: null,
    created_at: 1_000,
    updated_at: 2_000,
    client_waiting_since: null,
    price_cents: 640,
    budget_cents: 5_000,
    human_seconds: 1_800,
    ai_micro_usd: 12_345,
    first_preview: 0,
    first_preview_done_at: null,
    preview_built_at: 2_000,
    published_at: null,
    marketing_cycle: 0,
    seo_cycle: 0,
    guide_cycle: 0,
    land_requested_at: 1_900,
    landed_ref: 'refs/heads/work/7',
    landed_sha: 'a'.repeat(40),
    project_name: 'Leziz App',
    project_slug: 'leziz-app',
    project_owner_id: OWNER,
    client_email: 'owner@example.com',
    ...overrides,
  };
}

/** Every viewer role, with the follower id that makes `mine` true where it matters. */
interface RoleFixture {
  role: ViewerRole;
  viewer: WorkItemViewer;
  mine: boolean;
}

function viewers(): Record<'admin' | 'owner' | 'approver' | 'reporter' | 'project_mate' | 'trusted_dev' | 'stranger', RoleFixture> {
  const base = { projectIds: [PROJECT] as string[], developerProjectIds: [] as string[] };
  return {
    // Staff see someone else's request, so `mine` is false everywhere below.
    admin: { role: 'admin', mine: false, viewer: { ...base, userId: ADMIN, role: 'admin' } },
    trusted_dev: {
      role: 'trusted_dev',
      mine: false,
      viewer: { ...base, userId: DEV, role: 'trusted_dev', projectIds: [], developerProjectIds: [PROJECT] },
    },
    // The owner filed the request in the fixture.
    owner: { role: 'owner', mine: true, viewer: { ...base, userId: OWNER, role: 'owner' } },
    approver: {
      role: 'approver',
      mine: false,
      viewer: { ...base, userId: APPROVER, role: 'approver' },
    },
    reporter: { role: 'reporter', mine: false, viewer: { ...base, userId: REPORTER, role: 'reporter' } },
    project_mate: { role: 'project_mate', mine: false, viewer: { ...base, userId: MATE, role: 'project_mate' } },
    stranger: {
      role: 'stranger',
      mine: false,
      viewer: { userId: STRANGER, role: 'stranger', projectIds: [OUTSIDER], developerProjectIds: [] },
    },
  };
}

/** The three thread rows: a public client message, an internal note, a held reply. */
const MESSAGES = [
  { id: 1, author: 'client', body: 'Please add a price list.', internal: 0, created_at: 1_000, lang: 'en-US', feedback: null, judge_held: 0, judge_note: null },
  { id: 2, author: 'ali', body: 'Internal: the client is on a tight budget.', internal: 1, created_at: 1_100, lang: null, feedback: null, judge_held: 0, judge_note: null },
  { id: 3, author: 'ali', body: 'Draft reply held by the judge.', internal: 0, created_at: 1_200, lang: null, feedback: null, judge_held: 1, judge_note: 'too familiar with the client' },
  { id: 4, author: 'system', body: 'Status changed to “In review”.', internal: 0, created_at: 1_300, lang: null, feedback: null, judge_held: 0, judge_note: null },
];

/* The matrix's field list, and where each field lives in the envelope. */
const SENSITIVE_FIELDS = [
  'priceCents',
  'budgetCents',
  'humanSeconds',
  'aiMicroUsd',
  'clientEmail',
  'internalMessages',
  'runs',
  'review',
  'land',
  'judgeNote',
] as const;

const IDENTIFYING_FIELDS = ['id', 'title', 'status'] as const;

/** What a role is allowed to see of each field. `null`/0/false means stripped. */
const MATRIX: Record<keyof ReturnType<typeof viewers>, Record<(typeof SENSITIVE_FIELDS)[number], boolean>> = {
  admin: { priceCents: true, budgetCents: true, humanSeconds: true, aiMicroUsd: true, clientEmail: true, internalMessages: true, runs: true, review: true, land: true, judgeNote: true },
  trusted_dev: { priceCents: true, budgetCents: true, humanSeconds: true, aiMicroUsd: true, clientEmail: true, internalMessages: true, runs: true, review: true, land: true, judgeNote: true },
  owner: { priceCents: true, budgetCents: true, humanSeconds: true, aiMicroUsd: true, clientEmail: false, internalMessages: false, runs: false, review: false, land: false, judgeNote: false },
  approver: { priceCents: false, budgetCents: false, humanSeconds: false, aiMicroUsd: false, clientEmail: false, internalMessages: false, runs: false, review: false, land: false, judgeNote: false },
  reporter: { priceCents: false, budgetCents: false, humanSeconds: false, aiMicroUsd: false, clientEmail: false, internalMessages: false, runs: false, review: false, land: false, judgeNote: false },
  project_mate: { priceCents: false, budgetCents: false, humanSeconds: false, aiMicroUsd: false, clientEmail: false, internalMessages: false, runs: false, review: false, land: false, judgeNote: false },
  stranger: { priceCents: false, budgetCents: false, humanSeconds: false, aiMicroUsd: false, clientEmail: false, internalMessages: false, runs: false, review: false, land: false, judgeNote: false },
};

/**
 * Flatten an envelope into the field names the matrix asserts on. A field that
 * is absent (because the projection never set it) reads as `undefined`, which
 * is exactly the "stripped" answer.
 */
function fieldValue(detail: NonNullable<ReturnType<typeof toWorkItemDetail>>, field: string): unknown {
  switch (field) {
    case 'internalMessages': {
      const internal = detail.messages.filter((m) => m.internal || m.body.startsWith('Internal:'));
      // A body that leaked without its `internal` flag is still a leak.
      return internal.length > 0;
    }
    case 'judgeNote':
      return detail.messages.some((m) => Boolean(m.judgeNote)) ? 'too familiar with the client' : null;
    case 'runs':
      return detail.runs === undefined ? undefined : detail.runs;
    case 'review':
      return detail.review === undefined ? undefined : detail.review ?? 'none';
    case 'land':
      return detail.land === undefined ? undefined : detail.land ?? 'none';
    default:
      return (detail.item as unknown as Record<string, unknown>)[field];
  }
}

/** A field counts as visible when it carries a real value. */
function isVisible(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0) return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** A field counts as stripped when it is absent, null, zero, or an empty list. */
function isStripped(value: unknown): boolean {
  return !isVisible(value);
}

/* ——————————————————————— the golden visibility matrix ——————————————————————— */

test('golden matrix: every viewer role sees exactly its allowed fields of an item', () => {
  const row = ticket();
  const roles = viewers();
  for (const [name, fixture] of Object.entries(roles)) {
    const detail = toWorkItemDetail(row, fixture.viewer, {
      messages: MESSAGES,
      runs: [{ id: 1, status: 'ok' }],
      review: { verdict: 'pass', headline: 'fine' },
      land: { requestedAt: 1_900, ref: 'refs/heads/work/7', sha: 'a'.repeat(40) },
      screenshots: [],
    });
    if (name === 'stranger') {
      assert.equal(detail, null, 'a stranger must not receive the item at all');
      continue;
    }
    assert.ok(detail, `${name} must receive the item`);
    assert.equal(detail!.item.mine, fixture.mine, `${name}.mine`);
    const expected = MATRIX[name as keyof typeof MATRIX];
    for (const field of SENSITIVE_FIELDS) {
      const value = fieldValue(detail!, field);
      if (expected[field]) {
        assert.ok(isVisible(value), `${name}.${field} must be visible, got ${JSON.stringify(value)}`);
      } else {
        assert.ok(isStripped(value), `${name}.${field} leaked: ${JSON.stringify(value)}`);
      }
    }
    // Semi-public identity fields are visible to everyone who gets the row.
    for (const field of IDENTIFYING_FIELDS) {
      assert.ok(isVisible(fieldValue(detail!, field)), `${name}.${field} must be visible`);
    }
    // No internal body ever reaches a client, whatever the flags say.
    if (!canSeeInternals(fixture.role)) {
      for (const message of detail!.messages) {
        assert.ok(!message.body.startsWith('Internal:'), `${name} received an internal note body`);
        assert.ok(!message.body.includes('Draft reply held by the judge'), `${name} received a judge-held reply`);
        assert.equal(message.judgeNote, null, `${name} received a judge note`);
      }
    }
  }
});

test('golden matrix: a client never sees money on someone else\'s request, even as owner', () => {
  // The same owner, viewing an approver's request: `mine` is false, so the bill
  // belongs to the author and is stripped (the v1 sharedTicket rule).
  const row = ticket({ user_id: APPROVER, id: 8 });
  const roles = viewers();
  const ownerDetail = toWorkItemDetail(row, roles.owner.viewer, { messages: MESSAGES, runs: [{}], review: {}, land: {} });
  assert.ok(ownerDetail);
  assert.equal(ownerDetail!.item.mine, false);
  assert.equal(ownerDetail!.item.priceCents, null);
  assert.equal(ownerDetail!.item.budgetCents, null);
  assert.equal(ownerDetail!.item.humanSeconds, 0);
  assert.equal(ownerDetail!.item.aiMicroUsd, 0);
  // An approver looking at their own request does see the bill.
  const ownDetail = toWorkItemDetail(row, roles.approver.viewer, { messages: MESSAGES });
  assert.ok(ownDetail);
  assert.equal(ownDetail!.item.mine, true);
  assert.equal(ownDetail!.item.priceCents, 640);
  assert.equal(ownDetail!.item.aiMicroUsd, 12_345);
});

test('golden matrix: the SQL scope and the row predicate agree on every role', () => {
  const row = ticket();
  const roles = viewers();
  assert.equal(resolveViewerRole({ isAdmin: true, isProjectOwner: false, isTrustedDev: false, isOnProject: false, projectRole: null, isAuthor: false }), 'admin');
  assert.equal(resolveViewerRole({ isAdmin: false, isProjectOwner: false, isTrustedDev: true, isOnProject: false, projectRole: null, isAuthor: false }), 'trusted_dev');
  assert.equal(resolveViewerRole({ isAdmin: false, isProjectOwner: true, isTrustedDev: false, isOnProject: true, projectRole: 'reporter', isAuthor: true }), 'owner');
  assert.equal(resolveViewerRole({ isAdmin: false, isProjectOwner: false, isTrustedDev: false, isOnProject: true, projectRole: 'reporter', isAuthor: true }), 'reporter');
  assert.equal(resolveViewerRole({ isAdmin: false, isProjectOwner: false, isTrustedDev: false, isOnProject: true, projectRole: 'approver', isAuthor: false }), 'approver');
  assert.equal(resolveViewerRole({ isAdmin: false, isProjectOwner: false, isTrustedDev: false, isOnProject: true, projectRole: null, isAuthor: false }), 'project_mate');
  assert.equal(resolveViewerRole({ isAdmin: false, isProjectOwner: false, isTrustedDev: false, isOnProject: false, projectRole: null, isAuthor: false }), 'stranger');
  // A project-less request is visible to, and only to, its author.
  assert.equal(resolveViewerRole({ isAdmin: false, isProjectOwner: false, isTrustedDev: false, isOnProject: false, projectRole: null, isAuthor: true }), 'approver');
  // And the row predicate returns null for exactly the stranger.
  for (const [name, fixture] of Object.entries(roles)) {
    const view = toWorkItemView(row, fixture.viewer);
    if (name === 'stranger') assert.equal(view, null);
    else assert.ok(view, `${name} should see the row`);
  }
});

test('money and internals are one switch each, whether or not the viewer filed it', () => {
  for (const role of ['admin', 'trusted_dev'] as ViewerRole[]) {
    assert.equal(canSeeMoney(role, false), true);
    assert.equal(canSeeInternals(role), true);
  }
  for (const role of ['reporter', 'project_mate', 'stranger'] as ViewerRole[]) {
    assert.equal(canSeeMoney(role, true), false, `${role} never sees money, not even their own`);
  }
  assert.equal(canSeeMoney('owner', true), true);
  assert.equal(canSeeMoney('owner', false), false);
  assert.equal(canSeeInternals('owner'), false);
});

/* ——————————————————————— kind / actor / decision ——————————————————————— */

test('kind is explicit and a cron cycle is a job, not a client request', () => {
  assert.equal(classifyWorkItem({ kind: 'client' }), 'request');
  assert.equal(classifyWorkItem({ kind: 'intake' }), 'request');
  assert.equal(classifyWorkItem({ kind: 'system' }), 'task');
  assert.equal(classifyWorkItem({ kind: 'client', proposed: 1 }), 'proposal');
  assert.equal(classifyWorkItem({ kind: 'system', marketing_cycle: 1 }), 'job');
  assert.equal(classifyWorkItem({ kind: 'client', seo_cycle: 1 }), 'job');
  assert.equal(classifyWorkItem({ kind: 'client', guide_cycle: 1 }), 'job');
});

test('nextActor is a fact about the item and covers every status', () => {
  assert.equal(computeNextActor(ticket({ status: 'new' })), 'ptech-admin');
  assert.equal(computeNextActor(ticket({ status: 'new', proposed: 1, kind: 'client' })), 'owner');
  assert.equal(computeNextActor(ticket({ status: 'approved' })), 'fleet');
  assert.equal(computeNextActor(ticket({ status: 'in_progress' })), 'fleet');
  assert.equal(computeNextActor(ticket({ status: 'review', source: 'portal' })), 'ptech-admin');
  assert.equal(computeNextActor(ticket({ status: 'review', source: 'assistant' })), 'client');
  assert.equal(computeNextActor(ticket({ status: 'done', published_at: null })), 'client');
  assert.equal(computeNextActor(ticket({ status: 'done', published_at: 1_500 })), 'none');
  assert.equal(computeNextActor(ticket({ status: 'done', preview_built_at: null, first_preview: 0 })), 'none');
  assert.equal(computeNextActor(ticket({ status: 'declined' })), 'none');
  assert.equal(computeNextActor(ticket({ status: 'in_progress', marketing_cycle: 1 })), 'fleet');
  // A client waiting for an answer outranks the run: a person promised it.
  assert.equal(computeNextActor(ticket({ status: 'in_progress', client_waiting_since: 1_500 })), 'ptech-admin');
});

test('failed assistant review belongs to staff even with an older publishable preview', () => {
  const row = ticket({source: 'assistant', latest_run_status: 'failed', client_waiting_since: null});
  const item = toWorkItemView(row, viewers().owner.viewer)!;
  assert.equal(item.nextActor, 'ptech-admin');
  assert.equal(item.latestRunStatus, 'failed');
  assert.deepEqual(item.decision.actions, []);
});

test('decision is the caller-relative half: what this viewer can do now', () => {
  const staff = computeDecision(ticket({ status: 'new' }), 'admin');
  assert.deepEqual(staff, { kind: 'approve_work', actions: ['approve', 'decline'] });
  // Only staff approve work.
  assert.equal(computeDecision(ticket({ status: 'new' }), 'owner').kind, 'none');
  // Answering a waiting client is staff only.
  assert.deepEqual(computeDecision(ticket({ client_waiting_since: 1_500 }), 'admin'), {
    kind: 'answer_client',
    actions: ['reply', 'answered'],
  });
  // A proposal is decided by an owner or approver, never by its reporter.
  const proposal = ticket({ proposed: 1, status: 'new' });
  assert.equal(computeDecision(proposal, 'owner').kind, 'approve_proposal');
  assert.equal(computeDecision(proposal, 'approver').kind, 'approve_proposal');
  assert.equal(computeDecision(proposal, 'reporter').kind, 'none');
  assert.equal(computeDecision(proposal, 'project_mate').kind, 'none');
  // Review: staff publish, the client's own assistant change is the client's call.
  assert.deepEqual(computeDecision(ticket({ status: 'review' }), 'admin'), {
    kind: 'review_output',
    actions: ['publish_preview', 'request_changes'],
  });
  assert.equal(computeDecision(ticket({ status: 'review' }), 'owner').kind, 'none');
  assert.deepEqual(computeDecision(ticket({ status: 'review', source: 'assistant' }), 'owner'), {
    kind: 'review_output',
    actions: ['request_review', 'keep'],
  });
  // Publish is the client's decision on their own project.
  const done = ticket({ status: 'done', published_at: null, preview_built_at: 2_000 });
  assert.deepEqual(computeDecision(done, 'owner'), { kind: 'publish_preview', actions: ['publish', 'rollback'] });
  assert.equal(computeDecision(done, 'reporter').kind, 'none');
  assert.equal(computeDecision(ticket({ kind: 'system', status: 'new' }), 'admin').kind, 'approve_work');
  assert.equal(computeDecision(ticket({ marketing_cycle: 1, status: 'new' }), 'admin').kind, 'none');
});

/* ——————————————————————— lenses ——————————————————————— */

test('a job is hidden from every lens except system_jobs', () => {
  const job = toWorkItemView(ticket({ marketing_cycle: 1 }), viewers().admin.viewer);
  assert.ok(job);
  assert.equal(job!.kind, 'job');
  for (const lens of WORK_LENSES) {
    assert.equal(lensMatches(lens, job!), lens === 'system_jobs', `job in lens ${lens}`);
  }
  const requests = countWork([job!]);
  for (const lens of WORK_LENSES) {
    assert.equal(requests.byLens[lens], lens === 'system_jobs' ? 1 : 0);
  }
  assert.equal(requests.byKind.job, 1);
});

test('counts cover every lens and never grow a job into another list', () => {
  const admin = viewers().admin.viewer;
  const items = [
    toWorkItemView(ticket({ id: 1, status: 'new' }), admin)!,
    toWorkItemView(ticket({ id: 2, status: 'approved' }), admin)!,
    toWorkItemView(ticket({ id: 3, status: 'done', published_at: 1_500 }), admin)!,
    toWorkItemView(ticket({ id: 4, marketing_cycle: 1, status: 'done' }), admin)!,
  ];
  const counts = countWork(items);
  assert.equal(counts.total, 4);
  assert.equal(counts.byLens.today, 1); // the new one needs Ali
  assert.equal(counts.byLens.open, 2); // new + approved
  assert.equal(counts.byLens.queue, 1);
  assert.equal(counts.byLens.done, 1); // the done request, not the job
  assert.equal(counts.byLens.system_jobs, 1);
  assert.deepEqual(counts.byKind, { request: 3, task: 0, proposal: 0, job: 1 });
});

/* ——————————————————————— capabilities ——————————————————————— */

test('capabilities replace role/access/projectRole/reporterOnly in one object', () => {
  const admin = computeCapabilities({
    isAdmin: true,
    developerProjectIds: [],
    projectRoles: {},
    reporterOnly: false,
    clientPublish: true,
    canUseAssistant: false,
  });
  assert.equal(admin.superAdmin, true);
  assert.equal(admin.canUseWorkbench, true);
  assert.equal(admin.canSeeBilling, true);
  assert.equal(admin.canPublish, true);
  assert.equal(admin.canManageFactory, true);

  // An agent token cannot become an admin, even for an admin's account.
  const agent = computeCapabilities({
    isAdmin: true,
    viaAgent: true,
    developerProjectIds: [PROJECT],
    projectRoles: {},
    reporterOnly: false,
    clientPublish: true,
    canUseAssistant: true,
  });
  assert.equal(agent.superAdmin, false);
  assert.deepEqual(agent.developerProjectIds, []);
  assert.equal(agent.canUseWorkbench, false);
  assert.equal(agent.canManageFactory, false);

  const owner = computeCapabilities({
    isAdmin: false,
    developerProjectIds: [],
    projectRoles: { [PROJECT]: 'owner' },
    reporterOnly: false,
    clientPublish: true,
    canUseAssistant: true,
  });
  assert.equal(owner.canUseWorkbench, false);
  assert.equal(owner.canSeeBilling, true);
  assert.equal(owner.canPublish, true);
  assert.equal(owner.canConnectAssistant, true);

  const reporterOnlyAccount = computeCapabilities({
    isAdmin: false,
    developerProjectIds: [],
    projectRoles: { [PROJECT]: 'reporter' },
    reporterOnly: true,
    clientPublish: true,
    canUseAssistant: false,
  });
  assert.equal(reporterOnlyAccount.canSeeBilling, false);
  assert.equal(reporterOnlyAccount.canPublish, false);

  // The global switch still wins for a client.
  const noPublish = computeCapabilities({
    isAdmin: false,
    developerProjectIds: [],
    projectRoles: { [PROJECT]: 'owner' },
    reporterOnly: false,
    clientPublish: false,
    canUseAssistant: false,
  });
  assert.equal(noPublish.canPublish, false);

  const dev = computeCapabilities({
    isAdmin: false,
    developerProjectIds: [PROJECT],
    projectRoles: {},
    reporterOnly: false,
    clientPublish: false,
    canUseAssistant: false,
  });
  assert.equal(dev.canUseWorkbench, true);
  assert.deepEqual(dev.developerProjectIds, [PROJECT]);
});

test('capabilityProjectRoles labels a project by ownership, not by the link row', () => {
  assert.deepEqual(
    capabilityProjectRoles({
      superAdmin: false,
      linkRoles: { a: 'approver', b: 'reporter' },
      ownedProjectIds: ['c'],
    }),
    { a: 'approver', b: 'reporter', c: 'owner' },
  );
  // Ownership beats a reporter link: the person who pays still owns it.
  assert.deepEqual(
    capabilityProjectRoles({ superAdmin: false, linkRoles: { c: 'reporter' }, ownedProjectIds: ['c'] }),
    { c: 'owner' },
  );
  // An admin's own projects are all owners; their links keep their link role.
  assert.deepEqual(
    capabilityProjectRoles({ superAdmin: true, linkRoles: { b: 'reporter' }, ownedProjectIds: ['c'] }),
    { b: 'reporter', c: 'owner' },
  );
  // No projects at all is an empty map, never undefined.
  assert.deepEqual(capabilityProjectRoles({ superAdmin: false, linkRoles: {}, ownedProjectIds: [] }), {});
});

/* ——————————————————————— nextStep ——————————————————————— */

const READY_FACTS = {
  ownerUserId: OWNER,
  missingCredentialCount: 0,
  needsWebDelivery: true,
  hasDeployTarget: true,
  siteCount: 1,
  requestCount: 3,
  awaitingApproval: 0,
  unpublishedDone: 0,
  published: true,
  memberCount: 3,
  intakeState: 'done' as const,
};

test('nextStep is deterministic and follows the documented order', () => {
  const order = PROJECT_NEXT_STEPS;
  assert.deepEqual([...order], ['owner_needed', 'connect', 'intake', 'approve', 'publish', 'invite', 'ready']);
  assert.equal(computeNextStep({ ...READY_FACTS, ownerUserId: null }).id, 'owner_needed');
  assert.equal(computeNextStep({ ...READY_FACTS, missingCredentialCount: 2 }).id, 'connect');
  assert.equal(computeNextStep({ ...READY_FACTS, siteCount: 0 }).id, 'connect');
  assert.equal(computeNextStep({ ...READY_FACTS, intakeState: 'working' }).id, 'intake');
  assert.equal(computeNextStep({ ...READY_FACTS, requestCount: 0 }).id, 'intake');
  assert.equal(computeNextStep({ ...READY_FACTS, awaitingApproval: 1 }).id, 'approve');
  assert.equal(computeNextStep({ ...READY_FACTS, unpublishedDone: 1 }).id, 'publish');
  assert.equal(computeNextStep({ ...READY_FACTS, published: false }).id, 'publish');
  assert.equal(computeNextStep({ ...READY_FACTS, memberCount: 1 }).id, 'invite');
  assert.equal(computeNextStep(READY_FACTS).id, 'ready');
  // Same facts, same answer: the banner cannot flicker between two screens.
  assert.deepEqual(computeNextStep({ ...READY_FACTS, awaitingApproval: 2 }), computeNextStep({ ...READY_FACTS, awaitingApproval: 2 }));
  // Ordering is absolute: an unconnected ownerless project reports the owner first.
  assert.equal(computeNextStep({ ...READY_FACTS, ownerUserId: null, missingCredentialCount: 9 }).id, 'owner_needed');
  // A non-web solution never asks for a deploy target.
  assert.equal(computeNextStep({ ...READY_FACTS, needsWebDelivery: false, siteCount: 0, hasDeployTarget: false }).id, 'ready');
});

test('missingCredentialCount counts only the integrations a solution names', () => {
  // `web` needs no credential of its own: the deploy target is the connect step.
  assert.equal(missingCredentialCount('["web"]', []), 0);
  assert.equal(missingCredentialCount('[]', []), 0);
  // A shop project cannot connect without its store token.
  assert.ok(missingCredentialCount('["shopify"]', []) > 0);
  assert.equal(missingCredentialCount('["shopify"]', ['SHOPIFY_STORE_DOMAIN', 'SHOPIFY_ADMIN_TOKEN']), 0);
});

/* ——————————————————————— event codes ——————————————————————— */

test('parseSystemEvent normalizes the legacy English lines to the same codes', () => {
  const cases: Array<[string, string, Record<string, string | number | boolean> | null]> = [
    ['Status changed to “In review”.', 'status_changed', { status: 'review', label: 'In review' }],
    ['Status changed to “Done”. Total: $6.40.', 'status_changed', { status: 'done', label: 'Done', total: '$6.40' }],
    ['Status changed to “In progress”.', 'status_changed', { status: 'in_progress', label: 'In progress' }],
    ['Status changed to “Waiting for a developer”.', 'status_changed', { status: 'new', label: 'Waiting for a developer' }],
    ['Status changed to “Declined”.', 'status_changed', { status: 'declined', label: 'Declined' }],
    ['Status changed to "Approved".', 'status_changed', { status: 'approved', label: 'Approved' }],
    ['First preview ready: https://abc.ptechsolutions.dev. This is a rough first version.', 'first_preview_ready', { url: 'https://abc.ptechsolutions.dev' }],
    ['The preview has this change: https://abc.ptechsolutions.dev. Nothing is live until it is published.', 'preview_ready', { url: 'https://abc.ptechsolutions.dev' }],
    ['The preview has this change. Nothing is live until it is published.', 'preview_ready', null],
    ['Published to production by ali@ptechsolutions.net.', 'published', { actor: 'ali@ptechsolutions.net' }],
    [
      'Published to production by ali@ptechsolutions.net, without a review. Taking it live unreviewed was the client’s decision.',
      'published',
      { actor: 'ali@ptechsolutions.net', unreviewed: true },
    ],
    ['Proposal approved and added to the request queue.', 'proposal_approved', null],
    ['Proposal dismissed.', 'proposal_dismissed', null],
    ['Loop breaker: 2 consecutive runs failed without new input. Moved to review.', 'run_failed', { streak: 2 }],
    ['ali@example.com rolled Leziz App back to deploy abc123.', 'rolled_back', { actor: 'ali@example.com', project: 'Leziz App', deploy: 'abc123' }],
    ['The setup assistant finished. A developer will check the account.', 'intake_ready', null],
    ['I have set that up. Reply here if anything is wrong, or a developer will take a look.', 'intake_ready', null],
    ['The client withdrew this request.', 'custom', null],
    ['', 'custom', null],
  ];
  for (const [body, code, params] of cases) {
    const event = parseSystemEvent(body);
    assert.equal(event.code, code, `code for ${JSON.stringify(body)}`);
    if (params) for (const [key, value] of Object.entries(params)) assert.equal(event.params[key], value, `${key} for ${body}`);
  }
  // A custom line keeps its text, so a renderer can still show it verbatim.
  assert.equal(parseSystemEvent('The client withdrew this request.').params.text, 'The client withdrew this request.');
});

test('parseSystemEvent reads the structured form and keeps an unknown code legible', () => {
  const body = formatSystemEvent('status_changed', { status: 'review', label: 'In review' });
  assert.ok(isStructuredSystemEvent(body));
  assert.deepEqual(parseSystemEvent(body), { code: 'status_changed', params: { status: 'review', label: 'In review' } });
  // It round-trips through the envelope the UI reads.
  const event = parseSystemEvent(formatSystemEvent('published', { actor: 'ali', unreviewed: false }));
  assert.deepEqual(event, { code: 'published', params: { actor: 'ali', unreviewed: false } });
  // A code from a newer build does not crash this one.
  const future = parseSystemEvent('[[p6event]]{"code":"someday","params":{"n":3}}');
  assert.equal(future.code, 'custom');
  assert.equal(future.params.code, 'someday');
  assert.equal(future.params.n, 3);
  // Broken JSON is a custom line, never a throw.
  assert.equal(parseSystemEvent('[[p6event]]not json').code, 'custom');
  assert.equal(parseSystemEvent('[[p6event]]null').code, 'custom');
  // Nested or absurd values never reach a caller.
  const long = 'x'.repeat(900);
  const cleaned = parseSystemEvent(`[[p6event]]{"code":"custom","params":{"a":{"x":1},"b":"${long}"}}`);
  assert.equal(cleaned.params.a, undefined);
  assert.equal((cleaned.params.b as string).length, 500);
  // The taxonomy is closed and its keys are stable.
  assert.ok(SYSTEM_EVENT_CODES.includes('custom'));
  assert.equal(new Set(SYSTEM_EVENT_CODES).size, SYSTEM_EVENT_CODES.length);
  assert.equal(systemEventKey('status_changed'), 'card.sys.event.status_changed');
  assert.throws(() => formatSystemEvent('nope' as never), /unknown_system_event_code/);
});

/* ——————————————————————— project view ——————————————————————— */

function projectRow(overrides: Partial<ProjectRow> = {}): ProjectRow {
  return {
    id: PROJECT,
    slug: 'leziz-app',
    name: 'Leziz App',
    kind: 'existing',
    brief: '{}',
    repo: null,
    repo_kind: 'none',
    repo_wanted: 0,
    repo_error: null,
    github_installation_id: null,
    created_by: OWNER,
    created_at: 100,
    solutions: '["web"]',
    deploy_target: null,
    house_rules: '["Never touch Turkish pricing"]',
    protected_areas: '[{"path":"src/pricing.ts","note":"money math"}]',
    monthly_budget_cents: 20_000,
    owner_user_id: OWNER,
    tenant_id: 'ten-owner',
    slack_channel_id: null,
    watchmen_config: null,
    digest_enabled: 0,
    last_digest_week: null,
    project_role: 'approver',
    product_id: 'prod-1',
    product_name: 'Leziz',
    product_is_default: 0,
    product_factory_enabled: 1,
    ...overrides,
  };
}

const COUNTS = {
  requests: 3,
  proposals: 1,
  awaitingApproval: 0,
  inProgress: 0,
  awaitingReview: 0,
  done: 2,
  unpublishedDone: 0,
  sites: 1,
  people: 2,
};

test('toProjectView is normalized camelCase and strips what a client may not see', () => {
  const nextStep = computeNextStep(READY_FACTS);
  const view = toProjectView(projectRow(), {
    role: 'owner',
    isOwner: true,
    sites: [
      {
        id: 's-1',
        name: null,
        isPrimary: true,
        state: 'ready',
        slug: 'leziz-app',
        host: 'cloudflare',
        previewUrl: 'https://preview.example.dev',
        feedbackUrl: null,
        productionUrl: 'https://leziz.example.dev',
        customDomain: 'leziz.example.dev',
        error: null,
        previewDeploy: 'd1',
        productionDeploy: 'd2',
        rebuildRequestedAt: null,
        rebuildError: null,
        cloudflare: { accountId: 'cf-account-secret', previewUrl: null, productionUrl: null, error: null },
        updatedAt: 10,
      },
    ],
    counts: COUNTS,
    nextStep,
    clientSafe: true,
  });
  assert.equal(view.id, PROJECT);
  assert.equal(view.projectRole, 'owner');
  assert.equal(view.kind, 'existing');
  assert.deepEqual(view.solutions, ['web']);
  assert.equal(view.sites.length, 1);
  assert.equal(view.site?.id, 's-1');
  assert.equal(view.deployTarget, null);
  // The account id names the client's own account: it is dropped for a client.
  assert.equal(view.sites[0].cloudflare?.accountId, null);
  assert.equal(view.monthlyBudgetCents, 20_000);
  assert.equal((view.watchmen as { enabled: boolean }).enabled, false);
  assert.equal(view.nextStep.id, nextStep.id);
  assert.deepEqual(view.counts, COUNTS);
  assert.deepEqual(view.houseRules, ['Never touch Turkish pricing']);
  assert.equal(view.protectedAreas[0].path, 'src/pricing.ts');
  assert.equal(view.onboarding, undefined, 'onboarding is only on the detail route');
  assert.equal(view.tenantId, null);

  const staffView = toProjectView(projectRow(), {
    role: 'owner',
    isOwner: true,
    sites: [],
    counts: COUNTS,
    nextStep,
    clientSafe: false,
  });
  assert.equal(staffView.tenantId, 'ten-owner');

  // A reporter never sees the meter, the budget or the watchmen config.
  const reporterView = toProjectView(projectRow(), {
    role: 'reporter',
    isOwner: false,
    sites: [],
    counts: COUNTS,
    nextStep,
    monthlySpentCents: 9_999,
    clientSafe: true,
  });
  assert.equal(reporterView.monthlyBudgetCents, null);
  assert.equal(reporterView.monthlySpentCents, null);
  assert.equal(reporterView.factoryEnabled, false);
  assert.deepEqual(reporterView.watchmen, { enabled: false });
});

test('a deploy target arrives as a client-safe view, never the connection row', () => {
  const target = {
    provider: 'cloudflare',
    kind: 'pages',
    name: 'leziz-app',
    connectionId: 42,
    accountId: 'a'.repeat(32),
    productionBranch: 'main',
    builds: 'fleet',
  };
  const view = toProjectView(projectRow({ deploy_target: JSON.stringify(target) }), {
    role: 'owner',
    isOwner: true,
    sites: [],
    counts: COUNTS,
    nextStep: computeNextStep(READY_FACTS),
  });
  assert.ok(view.deployTarget);
  assert.equal(view.deployTarget!.name, 'leziz-app');
  assert.equal(view.deployTarget!.productionBranch, 'main');
  const text = JSON.stringify(view.deployTarget);
  assert.ok(!text.includes('connectionId'));
  assert.ok(!text.includes('a'.repeat(32)));
});

/* ——————————————————————— pure helpers ——————————————————————— */

test('parseSince reads seconds and milliseconds without ambiguity', () => {
  assert.equal(parseSince('1700000000'), 1_700_000_000);
  assert.equal(parseSince('1700000000000'), 1_700_000_000);
  assert.equal(parseSince('0'), 0);
  assert.equal(parseSince('-5'), 0);
  assert.equal(parseSince('nonsense'), 0);
  assert.equal(parseSince(undefined), 0);
  assert.equal(parseSince(null), 0);
});

test('MAX_WORK_ROWS bounds one /app/work read', () => {
  assert.ok(MAX_WORK_ROWS >= 200 && MAX_WORK_ROWS <= 2_000);
});

/* ——————————————————————— SQLite integration ——————————————————————— */

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url))
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          values = args.map((v) => (v === undefined ? null : v));
          return stmt;
        },
        async first() {
          return sql.prepare(query).get(...(values as never[])) ?? null;
        },
        async all() {
          return { results: sql.prepare(query).all(...(values as never[])) };
        },
        async run() {
          const r = sql.prepare(query).run(...(values as never[]));
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };

  // Users: one admin, one project owner, one approver, one reporter, one mate.
  sql.exec(`
    INSERT INTO users (id, email, role, name, locale, translation, created_at, verified_at) VALUES
      ('${ADMIN}', 'ali@ptechsolutions.net', 'admin', 'Ali', 'en-US', 'off', 1, 1),
      ('${OWNER}', 'owner@example.com', 'client', 'Owner', 'en-US', 'off', 1, 1),
      ('${APPROVER}', 'approver@example.com', 'client', 'Approver', 'en-US', 'off', 1, 1),
      ('${REPORTER}', 'reporter@example.com', 'client', 'Reporter', 'en-US', 'off', 1, 1),
      ('${MATE}', 'mate@example.com', 'client', 'Mate', 'en-US', 'off', 1, 1),
      ('${DEV}', 'dev@example.com', 'client', 'Dev', 'en-US', 'off', 1, 1),
      ('${STRANGER}', 'stranger@example.com', 'client', 'Stranger', 'en-US', 'off', 1, 1);
    INSERT INTO tenants (id, slug, name, owner_user_id, created_at, updated_at) VALUES
      ('ten-owner', 'ten-owner', 'Owner Tenant', '${OWNER}', 1, 1);
    INSERT INTO projects (id, slug, name, kind, solutions, owner_user_id, tenant_id, created_by, created_at) VALUES
      ('${PROJECT}', 'leziz-app', 'Leziz App', 'existing', '["web"]', '${OWNER}', 'ten-owner', '${OWNER}', 100);
    INSERT INTO products (id, slug, name, is_default, factory_enabled, main_project_id, created_at, updated_at) VALUES
      ('prod-leziz', 'leziz-product', NULL, 0, 1, '${PROJECT}', 1, 1);
    UPDATE projects SET product_id = 'prod-leziz' WHERE id = '${PROJECT}';
    INSERT INTO user_projects (user_id, project_id, project_role) VALUES
      ('${OWNER}', '${PROJECT}', 'approver'),
      ('${APPROVER}', '${PROJECT}', 'approver'),
      ('${REPORTER}', '${PROJECT}', 'reporter'),
      ('${MATE}', '${PROJECT}', 'approver');
    INSERT INTO project_memberships (project_id, user_id, member_type, granted_by, created_at) VALUES
      ('${PROJECT}', '${DEV}', 'trusted_developer', '${ADMIN}', 1);
    INSERT INTO sites (id, project_id, slug, name, is_primary, state, host, created_at, updated_at) VALUES
      ('s-1', '${PROJECT}', 'leziz-app', 'Leziz Web', 1, 'ready', 'ours', 100, 100);
  `);

  // The invoice matter: every sensitive field populated.
  sql.exec(`
    INSERT INTO tickets (id, user_id, project_id, site_id, title, status, kind, created_at, updated_at,
                         price_cents, budget_cents, human_seconds, ai_micro_usd, preview_built_at,
                         published_at, client_waiting_since, marketing_cycle, seo_cycle, guide_cycle)
    VALUES
      (1, '${OWNER}', '${PROJECT}', 's-1', 'Add a price list page', 'review', 'client', 1000, 2000,
       640, 5000, 1800, 12345, 2000, NULL, NULL, 0, 0, 0),
      (2, '${APPROVER}', '${PROJECT}', NULL, 'Approver request', 'new', 'client', 1001, 2001,
       NULL, NULL, 0, 0, NULL, NULL, NULL, 0, 0, 0),
      (3, '${OWNER}', '${PROJECT}', NULL, 'Marketing cycle', 'done', 'system', 1002, 2002,
       NULL, NULL, 0, 0, NULL, 1500, NULL, 1, 0, 0),
      (4, '${OWNER}', '${PROJECT}', NULL, 'Reporter proposal', 'new', 'client', 1003, 2003,
       NULL, NULL, 0, 0, NULL, NULL, NULL, 0, 0, 0),
      (5, '${OWNER}', NULL, NULL, 'Private request', 'new', 'client', 1004, 2004,
       NULL, NULL, 0, 0, NULL, NULL, NULL, 0, 0, 0),
      (6, '${OWNER}', '${PROJECT}', NULL, 'Queued change', 'approved', 'client', 1005, 2005,
       NULL, NULL, 0, 0, NULL, NULL, NULL, 0, 0, 0);
    UPDATE tickets SET proposed = 1, proposal_source = 'team', reporter_name = 'Reporter' WHERE id = 4;
    INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at, lang, judge_held, judge_note) VALUES
      (1, 'client', 'Please add a price list.', 0, 1000, 'en-US', 0, NULL),
      (1, 'ali', 'Internal: the client is on a tight budget.', 1, 1100, NULL, 0, NULL),
      (1, 'ali', 'Draft reply held by the judge.', 0, 1200, NULL, 1, 'too familiar with the client'),
      (1, 'system', 'Status changed to “In review”.', 0, 1300, NULL, 0, NULL);
    INSERT INTO ticket_runs (id, ticket_id, executor, status, started_at, finished_at, summary) VALUES
      (1, 1, 'dsh', 'ok', 1100, 1900, 'did the work');
    INSERT INTO run_reviews (ticket_id, run_id, verdict, headline, created_at) VALUES
      (1, 1, 'pass', 'fine', 1950);
    UPDATE tickets SET land_requested_at = 1900, landed_ref = 'refs/heads/work/1', landed_sha = '${'a'.repeat(40)}' WHERE id = 1;
    INSERT INTO settings (key, value, updated_at) VALUES ('client_publish', 'true', 3000);
  `);

  const env = {
    DB,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    PORTAL_URL: 'https://ptechsolutions.net',
    RATE_LIMIT: { async get() { return null; }, async put() {} },
  };
  return { sql, env: env as never };
}

/** A bearer session for one seeded user, created the way /auth/verify does it. */
async function bearerFor(sql: DatabaseSync, userId: string): Promise<string> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}${Date.now()}`;
  sql
    .prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(await sha256(token), userId, Math.floor(Date.now() / 1000) + 3600, Math.floor(Date.now() / 1000));
  return `Bearer ${token}`;
}

async function get(env: never, path: string, authorization: string | null): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (authorization) headers.authorization = authorization;
  const response = await appReadModels.request(`http://worker.test${path}`, { headers }, env);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

test('/app/session returns one capability object per actor', async () => {
  const { sql, env } = fixture();
  const admin = await get(env, '/app/session', await bearerFor(sql, ADMIN));
  assert.equal(admin.status, 200);
  assert.equal(admin.body.user.id, ADMIN);
  assert.equal(admin.body.capabilities.superAdmin, true);
  assert.equal(admin.body.capabilities.canUseWorkbench, true);
  assert.equal(admin.body.capabilities.canSeeBilling, true);
  assert.equal(admin.body.capabilities.canPublish, true);
  assert.equal(admin.body.capabilities.canManageFactory, true);
  assert.ok(Array.isArray(admin.body.capabilities.developerProjectIds));

  const owner = await get(env, '/app/session', await bearerFor(sql, OWNER));
  assert.equal(owner.body.capabilities.superAdmin, false);
  assert.equal(owner.body.capabilities.canUseWorkbench, false);
  assert.equal(owner.body.capabilities.canPublish, true);
  // Ownership is the label, not the link row: the owner's project reads 'owner'.
  assert.deepEqual(owner.body.capabilities.projectRoles, { [PROJECT]: 'owner' });
  const mate = await get(env, '/app/session', await bearerFor(sql, MATE));
  assert.deepEqual(mate.body.capabilities.projectRoles, { [PROJECT]: 'approver' });
  const reporter = await get(env, '/app/session', await bearerFor(sql, REPORTER));
  assert.deepEqual(reporter.body.capabilities.projectRoles, { [PROJECT]: 'reporter' });
  assert.equal(reporter.body.capabilities.canSeeBilling, false);
  assert.equal(reporter.body.capabilities.canPublish, false);

  const dev = await get(env, '/app/session', await bearerFor(sql, DEV));
  assert.equal(dev.body.capabilities.canUseWorkbench, true);
  assert.deepEqual(dev.body.capabilities.developerProjectIds, [PROJECT]);

  assert.equal((await get(env, '/app/session', null)).status, 401);
  assert.equal((await get(env, '/app/session', 'Bearer nope')).status, 401);
});

test('/app/work keeps jobs out of every lens but system_jobs', async () => {
  const { sql, env } = fixture();
  const auth = await bearerFor(sql, ADMIN);

  const open = await get(env, '/app/work?lens=open', auth);
  assert.equal(open.status, 200);
  assert.ok(open.body.items.length > 0);
  assert.ok(open.body.items.every((item: any) => item.kind !== 'job'), 'a job leaked into open');
  assert.ok(!open.body.items.some((item: any) => item.title === 'Marketing cycle'));
  assert.equal(open.body.counts.byKind.job, 1);

  const jobs = await get(env, '/app/work?lens=system_jobs', auth);
  assert.equal(jobs.status, 200);
  assert.deepEqual(jobs.body.items.map((item: any) => item.title), ['Marketing cycle']);
  assert.equal(jobs.body.items[0].kind, 'job');
  assert.equal(jobs.body.items[0].nextActor, 'fleet');

  // The lens list is closed: an unknown lens is not an error, it is `open`.
  const bogus = await get(env, '/app/work?lens=nope', auth);
  assert.equal(bogus.status, 200);
  assert.equal(bogus.body.lens, 'open');

  // today is the decisions only; queue is the fleet's approved work.
  const today = await get(env, '/app/work?lens=today', auth);
  assert.ok(today.body.items.some((item: any) => item.id === 2));
  assert.ok(today.body.items.every((item: any) => item.decision.kind !== 'none'));
  const queue = await get(env, '/app/work?lens=queue', auth);
  assert.ok(queue.body.items.length > 0);
  assert.ok(queue.body.items.every((item: any) => item.status === 'approved'));
  assert.ok(queue.body.items.every((item: any) => item.kind !== 'job'));

  // Pagination is stable and terminates.
  const page1 = await get(env, '/app/work?lens=open&limit=1', auth);
  assert.equal(page1.body.items.length, 1);
  assert.equal(page1.body.nextCursor, 1);
  const page2 = await get(env, '/app/work?lens=open&limit=1&cursor=1', auth);
  assert.equal(page2.body.items.length, 1);
  assert.notEqual(page1.body.items[0].id, page2.body.items[0].id);

  // A project filter is honoured.
  const filtered = await get(env, `/app/work?lens=open&project=${PROJECT}`, auth);
  assert.ok(filtered.body.items.every((item: any) => item.projectId === PROJECT));
});

test('work list and detail agree after a lost lease and a late report from the previous attempt', async () => {
  const {sql, env} = fixture();
  const auth = await bearerFor(sql, OWNER);
  sql.exec(`UPDATE tickets SET status='review',source='assistant' WHERE id=1;
    INSERT INTO ticket_runs(id,ticket_id,executor,status,started_at,finished_at,summary)
    VALUES(2,1,'dsh','failed',2000,2050,'private lease diagnostic');
    UPDATE ticket_runs SET finished_at=2100 WHERE id=1`);
  const list = await get(env, '/app/work?lens=open', auth);
  const detail = await get(env, '/app/work/1', auth);
  for (const item of [list.body.items.find((row: {id: number}) => row.id === 1), detail.body.item]) {
    assert.equal(item.latestRunStatus, 'failed');
    assert.equal(item.nextActor, 'ptech-admin');
    assert.deepEqual(item.decision.actions, []);
  }
  assert.doesNotMatch(JSON.stringify(detail.body), /private lease diagnostic/);
});

test('/app/work scopes rows per actor and hides a project-less request', async () => {
  const { sql, env } = fixture();
  // The owner sees their own project requests and their own private one, never a mate's.
  const owner = await get(env, '/app/work?lens=open&limit=100', await bearerFor(sql, OWNER));
  const ownerIds = owner.body.items.map((item: any) => item.id).sort();
  assert.deepEqual(ownerIds, [1, 2, 4, 5, 6].sort());
  // The mate sees the shared project's client requests, never the private one.
  const mate = await get(env, '/app/work?lens=open&limit=100', await bearerFor(sql, MATE));
  const mateIds = mate.body.items.map((item: any) => item.id).sort();
  assert.deepEqual(mateIds, [1, 2, 4, 6].sort());
  // The stranger sees nothing of anyone else's.
  const stranger = await get(env, '/app/work?lens=open&limit=100', await bearerFor(sql, STRANGER));
  assert.deepEqual(stranger.body.items, []);
  assert.equal(stranger.body.counts.total, 0);
  // The trusted developer sees the granted project's work, jobs included in counts.
  const dev = await get(env, '/app/work?lens=open&limit=100', await bearerFor(sql, DEV));
  assert.ok(dev.body.items.every((item: any) => item.projectId === PROJECT));
  assert.ok(dev.body.items.some((item: any) => item.id === 1));
});

test('/app/work/:id never leaks internals, runs or money to a client', async () => {
  const { sql, env } = fixture();

  const client = await get(env, '/app/work/1', await bearerFor(sql, OWNER));
  assert.equal(client.status, 200);
  const item = client.body.item;
  // The owner filed it: the bill is theirs to see.
  assert.equal(item.priceCents, 640);
  assert.equal(item.aiMicroUsd, 12_345);
  assert.equal(item.humanSeconds, 1_800);
  assert.equal(item.budgetCents, 5_000);
  // But never the author's email, the internal note, the run, the review or land.
  assert.equal(item.clientEmail, null);
  assert.equal(client.body.runs, undefined);
  assert.equal(client.body.review, undefined);
  assert.equal(client.body.land, undefined);
  assert.ok(!client.body.messages.some((m: any) => m.internal === true));
  assert.ok(!client.body.messages.some((m: any) => m.body.startsWith('Internal:')));
  assert.ok(!client.body.messages.some((m: any) => m.body.includes('Draft reply held by the judge')));
  assert.ok(client.body.messages.every((m: any) => m.judgeNote === null));
  // The system line arrives as a code, not as prose to be re-parsed in the UI.
  const systemLine = client.body.messages.find((m: any) => m.author === 'system');
  assert.deepEqual(systemLine.event, { code: 'status_changed', params: { status: 'review', label: 'In review' } });
  assert.equal(systemLine.body, 'Status changed to “In review”.');
  // The envelope carries the decision the client can act on.
  assert.equal(item.nextActor, 'ptech-admin');
  assert.equal(item.decision.kind, 'none');

  // A project mate sees the thread but no bill at all.
  const mate = await get(env, '/app/work/1', await bearerFor(sql, MATE));
  assert.equal(mate.status, 200);
  assert.equal(mate.body.item.mine, false);
  assert.equal(mate.body.item.priceCents, null);
  assert.equal(mate.body.item.humanSeconds, 0);
  assert.equal(mate.body.item.aiMicroUsd, 0);
  assert.equal(mate.body.item.budgetCents, null);

  // Staff get the whole thing.
  const admin = await get(env, '/app/work/1', await bearerFor(sql, ADMIN));
  assert.equal(admin.status, 200);
  assert.equal(admin.body.item.clientEmail, 'owner@example.com');
  assert.ok(Array.isArray(admin.body.runs));
  assert.equal(admin.body.runs.length, 1);
  assert.ok(admin.body.review);
  assert.equal(admin.body.review.verdict, 'pass');
  assert.ok(admin.body.land);
  assert.equal(admin.body.land.requestedAt, 1_900);
  assert.ok(admin.body.messages.some((m: any) => m.internal === true));
  const held = admin.body.messages.find((m: any) => m.body.includes('Draft reply held by the judge'));
  assert.equal(held.judgeNote, 'too familiar with the client');

  // A stranger gets 404, and so does a request on a project they cannot see.
  assert.equal((await get(env, '/app/work/1', await bearerFor(sql, STRANGER))).status, 404);
  assert.equal((await get(env, '/app/work/5', await bearerFor(sql, MATE))).status, 404);
  assert.equal((await get(env, '/app/work/999', await bearerFor(sql, ADMIN))).status, 404);
  assert.equal((await get(env, '/app/work/abc', await bearerFor(sql, ADMIN))).status, 404);
  assert.equal((await get(env, '/app/work/1', null)).status, 401);
});

test('/app/projects/:id carries nextStep and (only there) the onboarding snapshot', async () => {
  const { sql, env } = fixture();
  const auth = await bearerFor(sql, OWNER);

  const list = await get(env, '/app/projects', auth);
  assert.equal(list.status, 200);
  assert.equal(list.body.projects.length, 1);
  const listed = list.body.projects[0];
  assert.equal(listed.id, PROJECT);
  assert.equal(listed.name, 'Leziz App');
  assert.equal(listed.onboarding, undefined);
  assert.ok(listed.nextStep && listed.nextStep.id);
  assert.ok(listed.counts);
  assert.equal(listed.counts.requests >= 2, true);
  assert.equal(listed.projectRole, 'owner');
  assert.equal(listed.tenantId, null);
  assert.equal(listed.productId, null);
  assert.equal(listed.productName, null);
  assert.equal(listed.isMainProject, null);

  const detail = await get(env, `/app/projects/${PROJECT}`, auth);
  assert.equal(detail.status, 200);
  const project = detail.body.project;
  assert.equal(project.id, PROJECT);
  assert.equal(project.nextStep.id, listed.nextStep.id);
  assert.ok(project.onboarding, 'the detail route carries the guide snapshot');
  assert.ok(Array.isArray(project.onboarding.steps));
  assert.ok(project.onboarding.links.project.includes(PROJECT));
  assert.equal(project.tenantId, null);
  assert.equal(project.productId, null);
  assert.equal(project.productName, null);
  assert.equal(project.isMainProject, null);

  const adminAuth = await bearerFor(sql, ADMIN);
  const adminList = await get(env, '/app/projects', adminAuth);
  assert.equal(adminList.body.projects[0].tenantId, 'ten-owner');
  assert.equal(adminList.body.projects[0].productId, 'prod-leziz');
  assert.equal(adminList.body.projects[0].productName, 'Leziz App');
  assert.equal(adminList.body.projects[0].isMainProject, true);
  const adminDetail = await get(env, `/app/projects/${PROJECT}`, adminAuth);
  assert.equal(adminDetail.body.project.tenantId, 'ten-owner');
  assert.equal(adminDetail.body.project.productId, 'prod-leziz');
  assert.equal(adminDetail.body.project.productName, 'Leziz App');
  assert.equal(adminDetail.body.project.isMainProject, true);

  // A stranger cannot open the project at all.
  assert.equal((await get(env, `/app/projects/${PROJECT}`, await bearerFor(sql, STRANGER))).status, 404);
  assert.equal((await get(env, '/app/projects/does-not-exist', auth)).status, 404);
  assert.equal((await get(env, '/app/projects', null)).status, 401);
});

test('/app/changes answers a cheap cursor and only flags what moved', async () => {
  const { sql, env } = fixture();
  const auth = await bearerFor(sql, ADMIN);

  const first = await get(env, '/app/changes?since=0', auth);
  assert.equal(first.status, 200);
  assert.ok(first.body.cursor > 0);
  assert.equal(first.body.cursorMs, first.body.cursor * 1000);
  assert.equal(first.body.changed.work, true);
  assert.equal(first.body.changed.projects, true);
  assert.equal(first.body.changed.settings, true);

  // Polling with the cursor it just returned reports nothing new.
  const quiet = await get(env, `/app/changes?since=${first.body.cursor}`, auth);
  assert.deepEqual(quiet.body.changed, { work: false, projects: false, inbox: false, fleet: false, settings: false });
  // A millisecond cursor is the same instant.
  const quietMs = await get(env, `/app/changes?since=${first.body.cursorMs}`, auth);
  assert.deepEqual(quietMs.body.changed, quiet.body.changed);

  // A ticket update moves the work bucket and the cursor.
  sql.exec(`UPDATE tickets SET updated_at = ${first.body.cursor + 50} WHERE id = 1`);
  const moved = await get(env, `/app/changes?since=${first.body.cursor}`, auth);
  assert.equal(moved.body.changed.work, true);
  assert.equal(moved.body.changed.projects, false);
  assert.ok(moved.body.cursor > first.body.cursor);

  // A new site moves the projects bucket.
  const afterWork = moved.body.cursor;
  sql.exec(`INSERT INTO sites (id, project_id, slug, name, is_primary, state, host, created_at, updated_at)
            VALUES ('s-2', '${PROJECT}', 'leziz-blog', 'Blog', 0, 'ready', 'ours', ${afterWork + 10}, ${afterWork + 10})`);
  const siteMoved = await get(env, `/app/changes?since=${afterWork}`, auth);
  assert.equal(siteMoved.body.changed.projects, true);
  assert.equal(siteMoved.body.changed.work, false);

  assert.equal((await get(env, '/app/changes', null)).status, 401);
});

test('an agent token is a client credential: never staff, never internals', async () => {
  const { sql, env } = fixture();

  // The admin's own account, reachable through an assistant token, because the
  // address is in ASSISTANT_EMAILS. It must still behave like a client.
  const adminToken = `cat_${'a'.repeat(48)}`;
  sql
    .prepare('INSERT INTO agent_tokens (user_id, label, token_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(ADMIN, 'admin assistant', await sha256(adminToken), 1);
  const assistantEnv = { ...(env as unknown as Record<string, unknown>), ASSISTANT_EMAILS: 'ali@ptechsolutions.net' } as never;

  const session = await get(assistantEnv, '/app/session', `Bearer ${adminToken}`);
  assert.equal(session.status, 200);
  assert.equal(session.body.user.viaAgent, true);
  assert.equal(session.body.capabilities.superAdmin, false);
  assert.equal(session.body.capabilities.canUseWorkbench, false);
  assert.equal(session.body.capabilities.canManageFactory, false);
  assert.deepEqual(session.body.capabilities.developerProjectIds, []);
  // So the item is invisible, not merely stripped.
  assert.equal((await get(assistantEnv, '/app/work/1', `Bearer ${adminToken}`)).status, 404);
  assert.deepEqual((await get(assistantEnv, '/app/work', `Bearer ${adminToken}`)).body.items, []);

  // A client's own assistant token sees the item, but none of the staff fields.
  const clientToken = `cat_${'c'.repeat(48)}`;
  sql
    .prepare('INSERT INTO agent_tokens (user_id, label, token_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(OWNER, 'client assistant', await sha256(clientToken), 1);
  const own = await get(assistantEnv, '/app/work/1', `Bearer ${clientToken}`);
  assert.equal(own.status, 200);
  assert.equal(own.body.item.priceCents, 640);
  assert.equal(own.body.item.clientEmail, null);
  assert.equal(own.body.runs, undefined);
  assert.equal(own.body.review, undefined);
  assert.equal(own.body.land, undefined);
  assert.ok(!own.body.messages.some((m: any) => m.internal === true));
});

test('a foreign origin is refused before any row is read', async () => {
  const { sql, env } = fixture();
  const auth = await bearerFor(sql, ADMIN);
  const response = await appReadModels.request('http://worker.test/app/session', {
    headers: { authorization: auth, origin: 'https://evil.example' },
  }, env);
  assert.equal(response.status, 403);
  assert.equal((await response.json() as { error: string }).error, 'origin_not_allowed');

  // The portal's own origin is allowed through.
  const allowed = await appReadModels.request('http://worker.test/app/session', {
    headers: { authorization: auth, origin: 'https://ptechsolutions.net' },
  }, env);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://ptechsolutions.net');
});

test('/app/projects/:id counts never include review handoffs', async () => {
  const { sql, env } = fixture();
  const auth = await bearerFor(sql, OWNER);
  const before = await get(env, `/app/projects/${PROJECT}`, auth);
  assert.equal(before.status, 200);
  const baseline = before.body.project.counts;

  // Internal review work on the same project, in countable statuses.
  sql.exec(`
    INSERT INTO tickets (user_id, project_id, title, status, kind, created_at, updated_at, review_of, review_run_id, bot_id) VALUES
      ('${ADMIN}', '${PROJECT}', 'Review: shipped work', 'done', 'system', 3000, 3000, 1, 1, 'review'),
      ('${ADMIN}', '${PROJECT}', 'Review: queued work', 'approved', 'system', 3001, 3001, 2, 1, 'review');
  `);

  const after = await get(env, `/app/projects/${PROJECT}`, auth);
  assert.equal(after.status, 200);
  assert.deepEqual(after.body.project.counts, baseline, 'review_of rows stay out of every project count');
});

/* ——————————————————————— sanity ——————————————————————— */

test('the sub-app exports exactly the documented routes', () => {
  const paths = new Set(
    appReadModels.routes.map((route) => `${route.method} ${route.path}`),
  );
  for (const route of [
    'GET /app/session',
    'GET /app/work',
    'GET /app/work/:id',
    'GET /app/projects',
    'GET /app/projects/:id',
    'GET /app/changes',
  ]) {
    assert.ok(paths.has(route), `missing ${route}`);
  }
});

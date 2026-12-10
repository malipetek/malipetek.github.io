/*
 * Layer 1 HTTP contract, onboarding v2.
 *
 * These tests talk only to the real local Worker (vite dev) on a throwaway D1,
 * with the deterministic fake GitHub/Cloudflare/DeepSeek/mail control plane
 * from `test/lib/e2e-harness.mjs`. They pin the HTTP contract the portal and
 * the admin workbench rely on:
 *
 *   - who sees which graph (admin, owner, member, trusted developer),
 *   - per-actor guide state (`onboarding_view`): one person's step or
 *     dismissal never moves another's,
 *   - the write handlers that keep guide facts honest (solutions, deploy
 *     target, repo, secrets, integration verification, owner),
 *   - rule #2 and rule #4 over HTTP: an owner's credentials carry the work, a
 *     project without an owner asks PTech, and adopting an existing site never
 *     creates or deploys anything in the client's Cloudflare account.
 *
 * No network leaves this machine and every provider URL is the harness's.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startHarness } from '../lib/e2e-harness.mjs';

/**
 * Start one hermetic world. Other work in the same checkout (another agent's
 * dev server, a vite dependency re-optimization) can make the very first boot
 * exceed the harness's startup budget; that is a boot problem, not a contract
 * one, so give it a second and a third try before failing.
 */
async function startWorld(attempts = 3) {
  let last;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await startHarness();
    } catch (error) {
      last = error;
      if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  throw last;
}

const ADMIN_EMAIL = 'ops@ptech.test';
const OWNER_EMAIL = 'owner@acme.test';
/** A Cloudflare account id is 32 lowercase hex characters (hosting.ts). */
const ACCOUNT_ROSA = 'a'.repeat(32);
const ACCOUNT_STUDIO = 'b'.repeat(32);
const NOW = Math.floor(Date.now() / 1000);

/* —————————————————————— small helpers —————————————————————— */

function slug() {
  return `p-${randomUUID().slice(0, 8)}`;
}

function expectStatus(res, status, what) {
  assert.equal(res.status, status, `${what}: expected ${status}, got ${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

function onboardingPath(base) {
  return (id) => `${base}/projects/${id}/onboarding`;
}

async function createProject(h, auth, { solutions = ['web'], name = 'Acme Site' } = {}) {
  const res = await h.call('/admin/projects', {
    method: 'POST',
    auth,
    body: { name, slug: slug(), kind: 'existing', solutions },
  });
  return expectStatus(res, 201, 'create project');
}

async function inviteClient(h, auth, projectId, email) {
  const res = await h.call('/admin/clients', {
    method: 'POST',
    auth,
    body: { email, projectIds: [projectId] },
  });
  assert.ok([200, 201].includes(res.status), `invite ${email}: ${res.status} ${JSON.stringify(res.data)}`);
  // Flatten the invite view so `devLink` (the link the mail carries in dev) is
  // beside the invited account, as the UI receives it.
  return { ...(res.data.invite ?? {}), user: res.data.user, projects: res.data.projects };
}

function tokenOf(link) {
  const token = String(link ?? '').match(/#token=([^&]+)/)?.[1];
  assert.ok(token, `no token in ${link}`);
  return token;
}

async function verifyToken(h, token) {
  return h.call('/auth/verify', { method: 'POST', body: { token } });
}

async function verifyInvite(h, invite) {
  const res = await verifyToken(h, tokenOf(invite.devLink));
  const data = expectStatus(res, 200, 'verify invite');
  assert.ok(data.session && data.user?.id);
  return data;
}

/** A project, its invited client, and that client as the owner (rule #2). */
async function ownerProject(h, admin, { solutions = ['web'], email = OWNER_EMAIL, name = 'Acme Site' } = {}) {
  const project = await createProject(h, admin.session, { solutions, name });
  const invite = await inviteClient(h, admin.session, project.id, email);
  const client = await verifyInvite(h, invite);
  const owned = await h.call(`/admin/projects/${project.id}`, {
    method: 'PATCH',
    auth: admin.session,
    body: { ownerUserId: email },
  });
  expectStatus(owned, 200, 'make owner');
  return { project, client, invite };
}

async function snapshot(h, auth, projectId, base = '/portal') {
  const res = await h.call(`${onboardingPath(base)(projectId)}`, { auth });
  return expectStatus(res, 200, `onboarding ${projectId}`);
}

const stepOf = (snap, id) => snap.steps.find((step) => step.id === id);
const idsOf = (snap) => snap.steps.map((step) => step.id);

/** The percentage the snapshot's own counts imply (progress is recomputed, never cached). */
function expectedPercent(snap) {
  const countable = snap.steps.filter((step) => step.id !== 'ready');
  const skipped = countable.filter((step) => step.state === 'skipped').length;
  const done = countable.filter((step) => step.state === 'done').length;
  const denominator = countable.length - skipped;
  return denominator > 0 ? Math.round((done / denominator) * 100) : 0;
}

function rows(h, query) {
  return h.rows(query);
}

/** One live Cloudflare OAuth grant (onboarding reads `accounts`, not the token). */
function seedCloudflareGrant(h, userId, id, accounts) {
  const json = JSON.stringify(accounts);
  h.sql(
    `INSERT INTO cloudflare_connections (id, user_id, accounts, scopes, access_enc, refresh_enc, expires_at, created_at, updated_at)
     VALUES (${id}, '${userId}', '${json}', 'zone.read page.read', 'enc', NULL, NULL, ${NOW}, ${NOW})`,
  );
}

function seedGithubInstallation(h, id, userId, accountLogin, selection = 'all') {
  h.sql(
    `INSERT INTO github_installations (id, user_id, account_login, account_type, repository_selection, created_at, updated_at)
     VALUES (${id}, '${userId}', '${accountLogin}', 'User', '${selection}', ${NOW}, ${NOW})`,
  );
}

function adoptTarget(projectId, h, admin, body) {
  return h.call(`/admin/projects/${projectId}/deploy-target`, { method: 'PUT', auth: admin.session, body: { target: body } });
}

/* —————————————————————— P0 —————————————————————— */

test('p0/admin-created-ownerless: admin sees their job, the client sees PTech doing it, and nothing blocked is required of the client', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const project = await createProject(h, admin.session, { solutions: ['web'] });
    const invited = await inviteClient(h, admin.session, project.id, 'member@acme.test');
    const client = await verifyInvite(h, invited);

    const adminSnap = await snapshot(h, admin.session, project.id, '/admin');
    const owner = stepOf(adminSnap, 'owner');
    assert.equal(owner.state, 'todo');
    assert.equal(owner.actor, 'you');
    assert.equal(owner.required, true);
    assert.equal(owner.reasonCode, 'no_owner');
    assert.ok(owner.actions.some((action) => action.id === 'assign_owner'), 'admin gets an Assign owner control');
    assert.equal(stepOf(adminSnap, 'github').blockedBy, 'owner');

    const clientSnap = await snapshot(h, client.session, project.id);
    assert.equal(clientSnap.viewer, 'member');
    assert.equal(clientSnap.readOnly, false);
    const clientOwner = stepOf(clientSnap, 'owner');
    assert.equal(clientOwner.state, 'blocked');
    assert.equal(clientOwner.actor, 'ptech');
    assert.equal(clientOwner.required, false);
    assert.equal(clientOwner.reasonCode, 'no_owner');
    assert.match(`${clientOwner.summary} ${clientOwner.detail}`, /assigning an owner/i);

    for (const id of ['github', 'hosting']) {
      const step = stepOf(clientSnap, id);
      assert.equal(step.state, 'blocked', `${id} waits for the owner`);
      assert.equal(step.required, false, `${id} is never a required step the client cannot finish`);
      assert.equal(step.blockedBy, 'owner');
      assert.equal(step.reasonCode, 'no_owner');
    }
    assert.deepEqual(
      clientSnap.steps.filter((step) => step.required && step.state === 'blocked').map((step) => step.id),
      [],
      'the client is never asked to complete a blocked step',
    );
    assert.equal(stepOf(clientSnap, 'ready').state, 'blocked');
    assert.equal(clientSnap.progress.ready, false);
  } finally {
    await h.stop();
  }
});

test('p0/client-invite-lands: the mailed invite signs in, reads a real snapshot, and the step they open persists', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const project = await createProject(h, admin.session, { solutions: ['web'] });
    const email = 'brandnew@acme.test';
    const invite = await inviteClient(h, admin.session, project.id, email);
    const owned = await h.call(`/admin/projects/${project.id}`, { method: 'PATCH', auth: admin.session, body: { ownerUserId: email } });
    expectStatus(owned, 200, 'make the invited client the owner');

    // The link really is in the invite mail the client would open.
    const mail = await h.mailOutbox({ to: email });
    assert.ok(mail.length >= 1, 'the invite landed in the outbox');
    const text = mail.at(-1).text;
    assert.match(text, /\/portal\/verify#token=/, 'the mail carries the verify link');
    assert.match(text, /Acme Site/, 'the mail names the project');

    const token = tokenOf(text.match(/#token=[^\s)]+/)?.[0]);
    const verified = await verifyToken(h, token);
    const data = expectStatus(verified, 200, 'invite sign-in');
    assert.equal(data.user.email, email);
    assert.equal(data.user.role, 'client');

    const snap = await snapshot(h, data.session, project.id);
    assert.equal(snap.viewer, 'owner', 'the owner reads the owner graph');
    assert.equal(snap.readOnly, false);
    assert.ok(snap.progress.total > 0);

    const target = snap.nextStepId;
    const patched = await h.call(`/portal/projects/${project.id}/onboarding`, {
      method: 'PATCH',
      auth: data.session,
      body: { currentStep: target },
    });
    const saved = expectStatus(patched, 200, 'persist current step');
    assert.equal(saved.state.currentStep, target);
    assert.equal(saved.activeStepId, target);

    const again = await snapshot(h, data.session, project.id);
    assert.equal(again.state.currentStep, target, 'a second read still sees the step they opened');

    // The invite is single use.
    const reused = await verifyToken(h, token);
    assert.equal(reused.status, 401);
  } finally {
    await h.stop();
  }
});

test('p0/first-run-intake: an intake request is tracked honestly across reads and its ticket belongs to the person', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project, client } = await ownerProject(h, admin);

    const idle = await snapshot(h, client.session, project.id);
    assert.equal(idle.intakeState, 'idle');

    const filed = await h.call('/portal/tickets', {
      method: 'POST',
      auth: client.session,
      body: { title: 'Start our project', body: 'We need a shop that works on phones.', intake: true },
    });
    const ticket = expectStatus(filed, 201, 'file intake');
    assert.equal(ticket.intake, true);

    const stored = rows(h, `SELECT id, kind, project_id, user_id, status FROM tickets WHERE id = ${ticket.id}`)[0];
    assert.equal(stored.kind, 'intake');
    assert.equal(stored.project_id, null, 'an intake ticket is not attached to a project');
    assert.equal(stored.user_id, client.user.id);

    // The setup assistant works in the background; either state is legitimate now.
    const working = await snapshot(h, client.session, project.id);
    assert.ok(['working', 'done'].includes(working.intakeState), `intakeState ${working.intakeState}`);

    const setStatus = (status) => h.sql(`UPDATE tickets SET status = '${status}' WHERE id = ${ticket.id}`);
    const readIntake = async () => (await snapshot(h, client.session, project.id)).intakeState;

    setStatus('declined');
    assert.equal(await readIntake(), 'failed', 'a declined intake reads as failed');
    setStatus('review');
    assert.equal(await readIntake(), 'done', 'an intake awaiting review reads as done');
    setStatus('in_progress');
    assert.equal(await readIntake(), 'working');
    setStatus('done');
    assert.equal(await readIntake(), 'done');
  } finally {
    await h.stop();
  }
});

test('p0/adoption-rule-4: adopting an existing Pages project is a record, never a create or a deploy in the client Cloudflare account', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project, client } = await ownerProject(h, admin);
    h.fake.addPagesProject({
      name: 'rosa-florist',
      productionBranch: 'main',
      domains: ['rosaflorist.com'],
      source: { type: 'github', config: { owner: 'RosaFlorist', repo_name: 'site', production_branch: 'main' } },
    });
    seedCloudflareGrant(h, client.user.id, 5, [{ id: ACCOUNT_ROSA, name: 'Rosa Florist LLC' }]);

    const adopted = await adoptTarget(project.id, h, admin, {
      kind: 'pages',
      name: 'rosa-florist',
      productionBranch: 'main',
      builds: 'provider',
      connectionId: 5,
      accountId: ACCOUNT_ROSA,
    });
    expectStatus(adopted, 200, 'adopt Pages project');

    const snap = await snapshot(h, admin.session, project.id, '/admin');
    const hosting = stepOf(snap, 'hosting');
    assert.equal(hosting.state, 'done');
    assert.equal(hosting.reasonCode, null);
    assert.match(hosting.detail, /rosa-florist/);
    assert.match(hosting.detail, /Rosa Florist LLC/);
    assert.match(hosting.detail, new RegExp(ACCOUNT_ROSA));

    const stored = JSON.parse(rows(h, `SELECT deploy_target FROM projects WHERE id = '${project.id}'`)[0].deploy_target);
    assert.deepEqual(stored, {
      provider: 'cloudflare',
      kind: 'pages',
      name: 'rosa-florist',
      productionBranch: 'main',
      builds: 'provider',
      connectionId: 5,
      accountId: ACCOUNT_ROSA,
    });

    // Rule #4: adoption touches nothing in the client's account.
    const writes = h.fake.state.cloudflare.requests.filter((request) => request.method !== 'GET');
    assert.deepEqual(writes, [], 'adoption made no Cloudflare write call');
    assert.equal(
      h.fake.state.cloudflare.requests.filter((request) => /\/pages\/projects$/.test(request.path)).length,
      0,
      'no Pages project was listed or created',
    );
    assert.deepEqual(h.fake.state.cloudflare.deploys, [], 'nothing was deployed');
    assert.deepEqual(h.fake.state.cloudflare.uploads, [], 'nothing was uploaded');
    assert.equal(h.fake.state.cloudflare.pages.length, 1, 'the existing Pages project is untouched');
  } finally {
    await h.stop();
  }
});

test('p0/ready-needs-no-orphan-step: a read never stamps completion, an empty or Watchmen graph is not ready, and a real change is', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const project = await createProject(h, admin.session, { solutions: [] });
    const invite = await inviteClient(h, admin.session, project.id, OWNER_EMAIL);
    const client = await verifyInvite(h, invite);
    const owned = await h.call(`/admin/projects/${project.id}`, { method: 'PATCH', auth: admin.session, body: { ownerUserId: OWNER_EMAIL } });
    expectStatus(owned, 200, 'make owner');

    const stateCount = () => Number(rows(h, 'SELECT count(*) AS n FROM project_onboarding_state')[0].n);
    const viewCount = () => Number(rows(h, 'SELECT count(*) AS n FROM onboarding_view')[0].n);
    const completedAt = () => rows(h, `SELECT completed_at FROM project_onboarding_state WHERE project_id = '${project.id}'`)[0]?.completed_at ?? null;

    // `[]` has only the solutions step: reading it twice writes nothing.
    const empty = await snapshot(h, admin.session, project.id, '/admin');
    assert.deepEqual(idsOf(empty), ['solutions', 'ready']);
    assert.equal(empty.progress.ready, false);
    assert.equal(empty.state.completedAt, null);
    await snapshot(h, admin.session, project.id, '/admin');
    assert.equal(stateCount(), 0, 'GET does not create project_onboarding_state');
    assert.equal(viewCount(), 0, 'GET does not create onboarding_view');

    // Watchmen is not ready either (its own type is still to be chosen), so it cannot stamp completion.
    expectStatus(
      await h.call(`/admin/projects/${project.id}/solutions`, { method: 'PUT', auth: admin.session, body: { solutions: ['watchmen'] } }),
      200,
      'choose watchmen',
    );
    const watchmen = await snapshot(h, admin.session, project.id, '/admin');
    assert.equal(watchmen.progress.ready, false);
    assert.equal(watchmen.state.completedAt, null);
    assert.equal(stepOf(watchmen, 'hosting'), undefined, 'Watchmen is not web delivery');
    assert.ok(stepOf(watchmen, 'github'), 'Watchmen still needs the code');
    assert.equal(stateCount(), 0, 'a non-ready facts change writes no completion row');

    // A type with no other required step is ready; only the write stamps it.
    expectStatus(
      await h.call(`/admin/projects/${project.id}/solutions`, { method: 'PUT', auth: admin.session, body: { solutions: ['ai-workspace'] } }),
      200,
      'choose ai-workspace',
    );
    const ready = await snapshot(h, admin.session, project.id, '/admin');
    assert.equal(ready.progress.ready, true);
    const stamped = completedAt();
    assert.ok(stamped, 'the solutions write stamped completion');
    assert.equal(ready.state.completedAt, stamped);

    const readAgain = await snapshot(h, admin.session, project.id, '/admin');
    assert.equal(readAgain.state.completedAt, stamped, 'a read reports the stamp without moving it');
    assert.equal(completedAt(), stamped);

    // Regressing to no type withdraws completion.
    expectStatus(
      await h.call(`/admin/projects/${project.id}/solutions`, { method: 'PUT', auth: admin.session, body: { solutions: [] } }),
      200,
      'clear solutions',
    );
    const emptyAgain = await snapshot(h, admin.session, project.id, '/admin');
    assert.equal(emptyAgain.progress.ready, false);
    assert.equal(emptyAgain.state.completedAt, null);
  } finally {
    await h.stop();
  }
});

test('p0/no-cross-user-credentials: a stranger’s grant never satisfies a project; a member lends Cloudflare only by choice', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project, client: owner } = await ownerProject(h, admin);
    const otherInvite = await inviteClient(h, admin.session, project.id, 'other@vendor.test');
    const other = await verifyInvite(h, otherInvite);

    // The other person has a real Cloudflare grant and GitHub installation.
    seedCloudflareGrant(h, other.user.id, 11, [{ id: ACCOUNT_STUDIO, name: 'Other Studio' }]);
    seedGithubInstallation(h, 44, other.user.id, 'otherorg');
    h.fake.addInstallation({ id: 44, account: 'otherorg', repositories: ['site'] });

    // A repo under @acme belongs to the project owner, who has not connected GitHub.
    h.sql(`UPDATE projects SET repo = 'https://github.com/acme/site', repo_kind = 'repo' WHERE id = '${project.id}'`);

    // Someone not on the project has a grant to the same account: never usable.
    const stranger = h.account('stranger@vendor.test');
    seedCloudflareGrant(h, stranger.user.id, 12, [{ id: ACCOUNT_STUDIO, name: 'Stranger Studio' }]);
    const refused = await adoptTarget(project.id, h, admin, {
      kind: 'pages',
      name: 'stolen-site',
      productionBranch: 'main',
      connectionId: 12,
      accountId: ACCOUNT_STUDIO,
    });
    expectStatus(refused, 400, 'adopt with a stranger’s grant');
    assert.equal(refused.data.error, 'connection_not_on_project');
    assert.equal(rows(h, `SELECT deploy_target FROM projects WHERE id = '${project.id}'`)[0].deploy_target, null);

    // The owner's own GitHub diagnosis is honest, and the other grant is not borrowed.
    const adminSnap = await snapshot(h, admin.session, project.id, '/admin');
    const github = stepOf(adminSnap, 'github');
    assert.equal(github.reasonCode, 'owner_no_github');
    assert.notEqual(github.state, 'done');
    assert.equal(stepOf(adminSnap, 'hosting').reasonCode, 'no_target');
    assert.equal(rows(h, `SELECT github_installation_id FROM projects WHERE id = '${project.id}'`)[0].github_installation_id, null);

    // The other person sees the same facts as a member: no adoption, no borrowed install.
    const memberSnap = await snapshot(h, other.session, project.id);
    assert.equal(memberSnap.viewer, 'member');
    assert.notEqual(stepOf(memberSnap, 'hosting').state, 'done');
    assert.equal(stepOf(memberSnap, 'github').reasonCode, 'owner_no_github');

    // The owner themself also cannot reach the other person's grant.
    const ownerSnap = await snapshot(h, owner.session, project.id);
    assert.equal(ownerSnap.viewer, 'owner');
    assert.notEqual(stepOf(ownerSnap, 'hosting').state, 'done');
    assert.equal(stepOf(ownerSnap, 'github').reasonCode, 'owner_no_github');

    // Rule 2 (2026-12-10): a member's own Cloudflare connection may be chosen for the project.
    const lent = await adoptTarget(project.id, h, admin, {
      kind: 'pages',
      name: 'studio-site',
      productionBranch: 'main',
      connectionId: 11,
      accountId: ACCOUNT_STUDIO,
    });
    expectStatus(lent, 200, 'adopt with a member’s grant');
  } finally {
    await h.stop();
  }
});

/* —————————————————————— P1 —————————————————————— */

test('p1/lapsed-grant: revoking the owner’s Cloudflare grant turns adoption into an honest error with the reconnect control', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project, client } = await ownerProject(h, admin);
    seedCloudflareGrant(h, client.user.id, 5, [{ id: ACCOUNT_ROSA, name: 'Rosa Florist LLC' }]);
    expectStatus(
      await adoptTarget(project.id, h, admin, {
        kind: 'pages',
        name: 'rosa-florist',
        productionBranch: 'main',
        connectionId: 5,
        accountId: ACCOUNT_ROSA,
      }),
      200,
      'adopt site',
    );

    const adopted = await snapshot(h, client.session, project.id);
    assert.equal(stepOf(adopted, 'hosting').state, 'done');
    assert.match(stepOf(adopted, 'hosting').detail, /Rosa Florist LLC/);

    // The client disconnects in the portal (the real revoke route).
    const revoked = await h.call('/portal/cloudflare/5', { method: 'DELETE', auth: client.session });
    expectStatus(revoked, 200, 'revoke grant');

    for (const [who, auth, base] of [
      ['admin', admin.session, '/admin'],
      ['owner', client.session, '/portal'],
    ]) {
      const snap = await snapshot(h, auth, project.id, base);
      const hosting = stepOf(snap, 'hosting');
      assert.equal(hosting.state, 'error', who);
      assert.equal(hosting.reasonCode, 'grant_lapsed', who);
      assert.match(hosting.detail, /removed|expired/i, who);
      assert.ok(hosting.actions.some((action) => action.id === 'reconnect_cloudflare'), `${who} gets Reconnect Cloudflare`);
      assert.notEqual(hosting.state, 'done');
    }
  } finally {
    await h.stop();
  }
});

test('p1/multi-account: adoption keeps the exact accountId and connectionId and names that account, whichever of the two is chosen', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project, client } = await ownerProject(h, admin);
    seedCloudflareGrant(h, client.user.id, 5, [
      { id: ACCOUNT_ROSA, name: 'Rosa Florist LLC' },
      { id: ACCOUNT_STUDIO, name: 'Second Studio' },
    ]);

    // Both accounts are offered by the one grant.
    const connections = expectStatus(await h.call('/portal/cloudflare', { auth: client.session }), 200, 'list connections');
    assert.equal(connections.connections.length, 1);
    assert.deepEqual(
      connections.connections[0].accounts.map((account) => [account.id, account.name]),
      [
        [ACCOUNT_ROSA, 'Rosa Florist LLC'],
        [ACCOUNT_STUDIO, 'Second Studio'],
      ],
    );

    expectStatus(
      await adoptTarget(project.id, h, admin, {
        kind: 'pages',
        name: 'studio-site',
        productionBranch: 'main',
        connectionId: 5,
        accountId: ACCOUNT_STUDIO,
      }),
      200,
      'adopt the second account',
    );
    const second = await snapshot(h, client.session, project.id);
    const secondHosting = stepOf(second, 'hosting');
    assert.equal(secondHosting.state, 'done');
    assert.match(secondHosting.detail, /Second Studio/);
    assert.match(secondHosting.detail, new RegExp(ACCOUNT_STUDIO));
    assert.doesNotMatch(secondHosting.detail, /Rosa Florist LLC/);
    assert.deepEqual(JSON.parse(rows(h, `SELECT deploy_target FROM projects WHERE id = '${project.id}'`)[0].deploy_target), {
      provider: 'cloudflare',
      kind: 'pages',
      name: 'studio-site',
      productionBranch: 'main',
      builds: 'fleet',
      connectionId: 5,
      accountId: ACCOUNT_STUDIO,
    });

    // Switching to the other account rewrites both ids exactly.
    expectStatus(
      await adoptTarget(project.id, h, admin, {
        kind: 'pages',
        name: 'rosa-florist',
        productionBranch: 'main',
        connectionId: 5,
        accountId: ACCOUNT_ROSA,
      }),
      200,
      'adopt the first account',
    );
    const first = await snapshot(h, client.session, project.id);
    const firstHosting = stepOf(first, 'hosting');
    assert.equal(firstHosting.state, 'done');
    assert.match(firstHosting.detail, /Rosa Florist LLC/);
    assert.match(firstHosting.detail, new RegExp(ACCOUNT_ROSA));
    assert.equal(
      JSON.parse(rows(h, `SELECT deploy_target FROM projects WHERE id = '${project.id}'`)[0].deploy_target).accountId,
      ACCOUNT_ROSA,
    );

    // A connection that no longer covers the recorded account is an error, never "adopted".
    h.sql(`UPDATE cloudflare_connections SET accounts = '[{"id":"${ACCOUNT_STUDIO}","name":"Second Studio"}]' WHERE id = 5`);
    const mismatched = await snapshot(h, client.session, project.id);
    assert.equal(stepOf(mismatched, 'hosting').state, 'error');
    assert.equal(stepOf(mismatched, 'hosting').reasonCode, 'account_mismatch');
  } finally {
    await h.stop();
  }
});

test('p1/github-reasons: no_repo, owner_no_github, github_error and repo_not_granted stay distinct over HTTP, each with a recovery control', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project, client } = await ownerProject(h, admin);

    const reasonOf = async () => {
      const snap = await snapshot(h, admin.session, project.id, '/admin');
      const github = stepOf(snap, 'github');
      return { github, snap };
    };

    // 1. No repository recorded yet.
    const noRepo = (await reasonOf()).github;
    assert.equal(noRepo.reasonCode, 'no_repo');
    assert.equal(noRepo.state, 'todo');
    assert.ok(noRepo.actions.length > 0, 'no_repo offers a control');

    // 2. A repo under the owner's account, but the owner has no GitHub installation.
    h.sql(`UPDATE projects SET repo = 'https://github.com/acme/site', repo_kind = 'repo' WHERE id = '${project.id}'`);
    const ownerNoGithub = (await reasonOf()).github;
    assert.equal(ownerNoGithub.reasonCode, 'owner_no_github');
    assert.equal(ownerNoGithub.state, 'warning');
    assert.ok(ownerNoGithub.actions.length > 0, 'owner_no_github offers a control');

    // 3. An installation GitHub refuses to mint a token for: a temporary error, not a missing grant.
    seedGithubInstallation(h, 77, client.user.id, 'elsewhere', 'all');
    const githubError = (await reasonOf()).github;
    assert.equal(githubError.reasonCode, 'github_error');
    assert.equal(githubError.state, 'error');
    assert.ok(githubError.actions.length > 0, 'github_error offers a retry');

    // 4. The installation exists but its repository selection does not include this repo.
    h.sql('DELETE FROM github_installations WHERE id = 77');
    seedGithubInstallation(h, 7, client.user.id, 'acme', 'selected');
    h.fake.addInstallation({ id: 7, account: 'acme', repositorySelection: 'selected', repositories: ['other'] });
    const notGranted = (await reasonOf()).github;
    assert.equal(notGranted.reasonCode, 'repo_not_granted');
    assert.equal(notGranted.state, 'error');
    assert.ok(notGranted.actions.length > 0, 'repo_not_granted offers a recovery control');

    const codes = [noRepo.reasonCode, ownerNoGithub.reasonCode, githubError.reasonCode, notGranted.reasonCode];
    assert.equal(new Set(codes).size, 4, `distinct reason codes: ${codes.join(', ')}`);
    for (const code of codes) assert.notEqual(code, undefined);

    // The owner gets the GitHub App settings control; a plain member does not.
    const ownerSnap = await snapshot(h, client.session, project.id);
    assert.ok((stepOf(ownerSnap, 'github').actions ?? []).some((action) => action.id === 'grant_repo'));
    const memberInvite = await inviteClient(h, admin.session, project.id, 'watcher@vendor.test');
    const member = await verifyInvite(h, memberInvite);
    const memberSnap = await snapshot(h, member.session, project.id);
    assert.equal(memberSnap.viewer, 'member');
    const memberActions = (stepOf(memberSnap, 'github').actions ?? []).map((action) => action.id);
    assert.equal(memberActions.includes('grant_repo'), false, 'a member is never offered settings they do not own');
    assert.ok(memberActions.includes('ask_owner') || memberActions.includes('ask_ptech'));
  } finally {
    await h.stop();
  }
});

test('p1/skip-lifecycle: skipping an optional step shows as skipped, and changing solutions drops it and recomputes progress', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project, client } = await ownerProject(h, admin, { solutions: ['mobile-cross'], email: 'app@acme.test' });

    const skipped = expectStatus(
      await h.call(`/portal/projects/${project.id}/onboarding`, {
        method: 'PATCH',
        auth: client.session,
        body: { skipStep: 'integration:expo' },
      }),
      200,
      'skip Expo',
    );
    assert.ok(skipped.state.skippedSteps.includes('integration:expo'));
    assert.equal(stepOf(skipped, 'integration:expo').state, 'skipped');
    assert.equal(skipped.progress.skipped, 1);
    assert.equal(skipped.progress.percent, expectedPercent(skipped));
    assert.deepEqual(JSON.parse(rows(h, `SELECT skipped_steps FROM project_onboarding_state WHERE project_id = '${project.id}'`)[0].skipped_steps), ['integration:expo']);

    // The client switches to iOS: Expo is not in that graph any more.
    expectStatus(
      await h.call(`/admin/projects/${project.id}/solutions`, { method: 'PUT', auth: admin.session, body: { solutions: ['mobile-ios'] } }),
      200,
      'switch to iOS',
    );

    const after = await snapshot(h, client.session, project.id);
    assert.equal(stepOf(after, 'integration:expo'), undefined, 'the Expo step left the graph');
    assert.deepEqual(after.state.skippedSteps, [], 'the skip was pruned with the step');
    assert.equal(after.progress.skipped, 0);
    assert.equal(after.progress.percent, expectedPercent(after));
    assert.deepEqual(JSON.parse(rows(h, `SELECT skipped_steps FROM project_onboarding_state WHERE project_id = '${project.id}'`)[0].skipped_steps), []);

    const adminSnap = await snapshot(h, admin.session, project.id, '/admin');
    assert.deepEqual(adminSnap.state.skippedSteps, []);
    assert.equal(adminSnap.progress.percent, expectedPercent(adminSnap));
  } finally {
    await h.stop();
  }
});

test('p1/current-step-invalidation: a step removed by the solutions falls back and announces step_removed instead of pretending it exists', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project, client } = await ownerProject(h, admin, { solutions: ['mobile-cross'], email: 'app@acme.test' });

    const opened = expectStatus(
      await h.call(`/portal/projects/${project.id}/onboarding`, { method: 'PATCH', auth: client.session, body: { currentStep: 'integration:expo' } }),
      200,
      'open Expo step',
    );
    assert.equal(opened.activeStepId, 'integration:expo');
    assert.equal(opened.state.currentStep, 'integration:expo');
    assert.equal(opened.notice, null);

    expectStatus(
      await h.call(`/admin/projects/${project.id}/solutions`, { method: 'PUT', auth: admin.session, body: { solutions: ['mobile-ios'] } }),
      200,
      'switch to iOS',
    );

    const after = await snapshot(h, client.session, project.id);
    assert.equal(stepOf(after, 'integration:expo'), undefined);
    assert.equal(after.notice, 'step_removed');
    assert.equal(after.state.currentStep, null);
    assert.equal(after.activeStepId, after.nextStepId, 'the guide falls back to the next real step');
    assert.notEqual(after.activeStepId, 'integration:expo');
  } finally {
    await h.stop();
  }
});

test('p1/verify-race: a failed verification with no detail is an error, credentials_changed is reported honestly, and new credentials clear the old verdict', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project } = await ownerProject(h, admin, { solutions: ['shopify'], email: 'shop@acme.test' });

    for (const [name, value] of [
      ['SHOPIFY_STORE_DOMAIN', 'acme.myshopify.com'],
      ['SHOPIFY_ADMIN_TOKEN', 'shpat_e2e_token'],
    ]) {
      expectStatus(
        await h.call(`/admin/projects/${project.id}/secrets/${name}`, { method: 'PUT', auth: admin.session, body: { value } }),
        200,
        `store ${name}`,
      );
    }

    // Saved but not verified yet.
    const saved = stepOf(await snapshot(h, admin.session, project.id, '/admin'), 'integration:shopify');
    assert.equal(saved.state, 'warning');
    assert.equal(saved.reasonCode, 'unverified');
    assert.equal(saved.verifyError, null);

    const integrationStep = async () => stepOf(await snapshot(h, admin.session, project.id, '/admin'), 'integration:shopify');

    // A rejected verification with an empty detail is still an error with copy.
    h.sql(`INSERT INTO project_integration_checks (project_id, integration, ok, detail, checked_at)
           VALUES ('${project.id}', 'shopify', 0, NULL, ${NOW})`);
    const failed = await integrationStep();
    assert.equal(failed.state, 'error');
    assert.equal(failed.reasonCode, 'verify_failed');
    assert.equal(failed.verifyError, 'verification_failed');
    assert.ok(failed.detail.length > 0, 'the client is told what to do, not left blank');

    // The check that lost a race against credential rotation says so.
    h.sql(`UPDATE project_integration_checks SET detail = 'credentials_changed' WHERE project_id = '${project.id}' AND integration = 'shopify'`);
    const raced = await integrationStep();
    assert.equal(raced.state, 'error');
    assert.equal(raced.reasonCode, 'credentials_changed');
    assert.equal(raced.verifyError, 'credentials_changed');
    assert.match(raced.detail, /changed/i);

    // Writing new credentials drops the stale verdict instead of keeping a lie.
    expectStatus(
      await h.call(`/admin/projects/${project.id}/secrets/SHOPIFY_ADMIN_TOKEN`, {
        method: 'PUT',
        auth: admin.session,
        body: { value: 'shpat_e2e_token_rotated' },
      }),
      200,
      'rotate the token',
    );
    const rotated = await snapshot(h, admin.session, project.id, '/admin');
    const step = stepOf(rotated, 'integration:shopify');
    assert.equal(step.state, 'warning');
    assert.equal(step.reasonCode, 'unverified');
    assert.equal(step.verifyError, null);
    assert.equal(Number(rows(h, `SELECT count(*) AS n FROM project_integration_checks WHERE project_id = '${project.id}' AND integration = 'shopify'`)[0].n), 0);
  } finally {
    await h.stop();
  }
});

test('p1/invite-expiry: an expired invite is refused, and the ordinary sign-in still reaches the attached project and its guide', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const project = await createProject(h, admin.session, { solutions: ['web'] });
    const email = 'late@acme.test';
    const invite = await inviteClient(h, admin.session, project.id, email);
    expectStatus(
      await h.call(`/admin/projects/${project.id}`, { method: 'PATCH', auth: admin.session, body: { ownerUserId: email } }),
      200,
      'make owner',
    );
    const staleToken = tokenOf(invite.devLink);

    h.sql(`UPDATE login_tokens SET expires_at = 1 WHERE email = '${email}' AND purpose = 'invite' AND used_at IS NULL`);

    const expired = await verifyToken(h, staleToken);
    assert.equal(expired.status, 401);
    assert.equal(expired.data.error, 'link_expired');

    // Fallback: a normal sign-in from the same address.
    const fresh = await h.signIn(email);
    assert.ok(fresh.session);
    assert.equal(fresh.user.email, email);

    const me = expectStatus(await h.call('/portal/me', { auth: fresh.session }), 200, 'portal me');
    const linked = (me.projects ?? []).find((entry) => (entry.id ?? entry.projectId) === project.id);
    assert.ok(linked, 'the project is attached after the fallback sign-in');

    const snap = await snapshot(h, fresh.session, project.id);
    assert.equal(snap.viewer, 'owner');
    assert.ok(idsOf(snap).includes('solutions'));
    assert.ok(snap.progress.total > 0);
  } finally {
    await h.stop();
  }
});

test('p1/cross-actor-dismiss: the admin’s dismissal and open step never move the client’s guide', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project, client } = await ownerProject(h, admin);

    expectStatus(
      await h.call(`/admin/projects/${project.id}/onboarding`, {
        method: 'PATCH',
        auth: admin.session,
        body: { dismissed: true, currentStep: 'hosting' },
      }),
      200,
      'admin dismisses',
    );

    const adminSnap = await snapshot(h, admin.session, project.id, '/admin');
    assert.equal(adminSnap.state.dismissed, true);
    assert.equal(adminSnap.state.currentStep, 'hosting');

    const clientSnap = await snapshot(h, client.session, project.id);
    assert.equal(clientSnap.state.dismissed, false, 'the operator’s collapse is not the client’s');
    assert.equal(clientSnap.state.currentStep, null);
    assert.equal(clientSnap.activeStepId, clientSnap.nextStepId, 'the client gets their own derived position');

    // And the client's choice does not move the operator's.
    expectStatus(
      await h.call(`/portal/projects/${project.id}/onboarding`, { method: 'PATCH', auth: client.session, body: { currentStep: 'github' } }),
      200,
      'client opens GitHub',
    );
    const clientAgain = await snapshot(h, client.session, project.id);
    assert.equal(clientAgain.state.currentStep, 'github');
    assert.equal(clientAgain.state.dismissed, false);

    const adminAgain = await snapshot(h, admin.session, project.id, '/admin');
    assert.equal(adminAgain.state.currentStep, 'hosting', 'the client’s step is not the operator’s');
    assert.equal(adminAgain.state.dismissed, true);
  } finally {
    await h.stop();
  }
});

/* —————————————————————— P2 —————————————————————— */

test('p2/snapshot-parity: admin and client read the same step graph when ownership is settled, and differ only where ownership is at stake', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project, client } = await ownerProject(h, admin);

    const adminSnap = await snapshot(h, admin.session, project.id, '/admin');
    const ownerSnap = await snapshot(h, client.session, project.id);

    assert.equal(adminSnap.viewer, 'admin');
    assert.equal(ownerSnap.viewer, 'owner');
    assert.deepEqual(idsOf(adminSnap), idsOf(ownerSnap), 'the same steps, in the same order');
    for (const id of idsOf(adminSnap)) {
      assert.equal(stepOf(adminSnap, id).state, stepOf(ownerSnap, id).state, `state of ${id}`);
      assert.equal(stepOf(adminSnap, id).reasonCode, stepOf(ownerSnap, id).reasonCode, `reason of ${id}`);
      assert.equal(stepOf(adminSnap, id).required, stepOf(ownerSnap, id).required, `required of ${id}`);
    }
    assert.deepEqual(adminSnap.progress, ownerSnap.progress);
    assert.equal(idsOf(adminSnap).includes('owner'), false, 'a settled project has no owner step for either');

    // The owner-only control set is the one deliberate difference.
    const adminGithub = (stepOf(adminSnap, 'github').actions ?? []).map((action) => action.id);
    const ownerGithub = (stepOf(ownerSnap, 'github').actions ?? []).map((action) => action.id);
    assert.ok(adminGithub.includes('set_repo'));
    assert.equal(adminGithub.includes('ask_ptech'), false);
    assert.ok(ownerGithub.includes('ask_ptech'));

    // Remove the owner and the divergence is exactly the owner-gated steps.
    expectStatus(
      await h.call(`/admin/projects/${project.id}`, { method: 'PATCH', auth: admin.session, body: { ownerUserId: null } }),
      200,
      'clear owner',
    );
    const ownerlessAdmin = await snapshot(h, admin.session, project.id, '/admin');
    const ownerlessClient = await snapshot(h, client.session, project.id);
    assert.deepEqual(idsOf(ownerlessAdmin), idsOf(ownerlessClient), 'the owner step appears in both graphs');
    assert.equal(stepOf(ownerlessAdmin, 'owner').state, 'todo');
    assert.equal(stepOf(ownerlessClient, 'owner').state, 'blocked');
    for (const id of idsOf(ownerlessAdmin)) {
      if (['owner', 'github', 'hosting', 'ready'].includes(id)) continue;
      assert.equal(stepOf(ownerlessAdmin, id).state, stepOf(ownerlessClient, id).state, `state of ${id}`);
    }
    for (const id of ['github', 'hosting', 'ready']) {
      assert.equal(stepOf(ownerlessClient, id).state, 'blocked', `${id} waits for the owner`);
      assert.equal(stepOf(ownerlessClient, id).required, false, `${id} is not required of the client`);
    }
  } finally {
    await h.stop();
  }
});

test('p2/trusted-developer: a trusted_developer membership gets an honest read-only snapshot, never the owner’s controls', async () => {
  const h = await startWorld();
  try {
    const admin = h.account(ADMIN_EMAIL, { role: 'admin' });
    const { project, client: owner } = await ownerProject(h, admin, { solutions: ['shopify'], email: 'shop@acme.test' });
    const dev = h.account('dev@vendor.test');
    h.sql(
      `INSERT INTO user_projects (user_id, project_id) VALUES ('${dev.user.id}', '${project.id}');
       INSERT INTO project_memberships (project_id, user_id, member_type, granted_by, created_at)
       VALUES ('${project.id}', '${dev.user.id}', 'trusted_developer', '${owner.user.id}', ${NOW})`,
    );

    const devSnap = await snapshot(h, dev.session, project.id);
    assert.equal(devSnap.viewer, 'trusted_dev');
    assert.equal(devSnap.readOnly, true);
    for (const step of devSnap.steps) {
      assert.deepEqual(step.actions ?? [], [], `${step.id} offers no control to a read-only viewer`);
      assert.equal(step.actor, 'owner', `${step.id} names who is really responsible`);
    }
    assert.equal(stepOf(devSnap, 'solutions').state, 'done');
    assert.equal(stepOf(devSnap, 'github').state, 'todo');
    assert.equal(stepOf(devSnap, 'integration:shopify').state, 'todo');
    assert.equal(stepOf(devSnap, 'ready').state, 'todo');
    assert.equal(devSnap.progress.ready, false);

    // Same graph as the owner, minus the controls.
    const ownerSnap = await snapshot(h, owner.session, project.id);
    assert.equal(ownerSnap.viewer, 'owner');
    assert.deepEqual(idsOf(devSnap), idsOf(ownerSnap));
    for (const id of idsOf(devSnap)) {
      assert.equal(stepOf(devSnap, id).state, stepOf(ownerSnap, id).state, `state of ${id}`);
    }
    assert.ok((stepOf(ownerSnap, 'integration:shopify').actions ?? []).length > 0, 'the owner still gets their controls');

    // The workbench surface is honest too: a developer who can open it reads
    // the same read-only graph, never the operator's controls.
    const workbench = await snapshot(h, dev.session, project.id, '/admin');
    assert.equal(workbench.viewer, 'trusted_dev');
    assert.equal(workbench.readOnly, true);
    assert.deepEqual(idsOf(workbench), idsOf(devSnap));
    for (const step of workbench.steps) assert.deepEqual(step.actions ?? [], [], `${step.id} offers no control on the workbench either`);
  } finally {
    await h.stop();
  }
});

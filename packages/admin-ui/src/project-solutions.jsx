/*
 * What kind of work a project is, and the client accounts that work needs.
 * The kinds (the Worker's "solutions") save as they are chosen; each
 * connection's state comes from GET /admin/projects/:id/integrations, and the
 * Worker verifies a connected one on demand. The catalog mirrors the Worker's
 * (solutions.js), so the chips render even before /admin/settings answers —
 * and for a trusted developer, who never gets the settings catalog at all.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useAdmin } from './store.js';
import { SOLUTION_CATALOG, INTEGRATION_CATALOG } from './solutions.js';
import { ago, errorText } from './format.js';
import { Button, Chips, Dot, ErrorNote, Field, Modal, Tag } from './ui.jsx';

const pathFor = (project) => `/admin/projects/${encodeURIComponent(project.id)}`;

/** Where the client pastes the values; the copy steps point here. */
export const CLIENT_PORTAL_URL = 'https://ptechsolutions.net/portal';

/** Short names for the header tags, where the full labels are too wide. */
const SHORT = {
  web: 'Web', shopify: 'Shopify', 'mobile-ios': 'iOS', 'mobile-android': 'Android',
  'mobile-cross': 'Cross-platform', 'app-release': 'Store release', server: 'Server',
  aws: 'AWS', gcp: 'GCP', 'ai-workspace': 'AI workspace',
};

const list = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string') : []);

/**
 * Capabilities named the way a person says them, so the fleet note never leaks
 * machine ids like "os:macos". The live catalog's label wins when present.
 */
const REQUIRE_WORDS = {
  'os:macos': 'a Mac', 'os:linux': 'Linux', 'xcode': 'Xcode', 'android': 'Android',
  docker: 'Docker', gpu: 'a GPU', 'always-on': 'an always-on machine', sandbox: 'a sandbox',
};
const requirementWords = (requires, catalog) => {
  const catalogLabel = (id) => catalog?.capabilities?.find((c) => c.id === id)?.label;
  return requires.map((id) => REQUIRE_WORDS[id] ?? catalogLabel(id) ?? id);
};
const requirementText = (words) =>
  words.length > 1 ? `${words[0]} with ${words.slice(1).join(' and ')}` : String(words[0] ?? '');
const machineText = (nodes, state = 'online') => {
  const names = nodes.map((n) => n.id).join(' or ');
  return `${names} ${nodes.length > 1 ? 'are' : 'is'} ${state}`;
};

const VERIFY_ERRORS = {
  missing_fields: 'values are still missing',
  verification_failed: 'verification failed',
  credentials_changed: 'the values changed during the check',
  secrets_unavailable: 'the secret store is unavailable',
};
const verifyText = (error) => VERIFY_ERRORS[error] ?? error ?? 'verification failed';

/*
 * One snapshot per project, shared by every mount (the section on the People
 * tab today, anything else later): the rows load once, a verify refreshes
 * them, and a static render reads whatever is already there.
 */
const IDLE = { loaded: false, integrations: null, error: null };
const psolStore = {
  byProject: new Map(),
  listeners: new Set(),
  inflight: new Set(),
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  },
  snapshot(id) {
    return this.byProject.get(String(id)) ?? IDLE;
  },
  emit() {
    for (const listener of this.listeners) listener();
  },
  async load(api, id) {
    const key = String(id);
    if (this.inflight.has(key)) return;
    this.inflight.add(key);
    try {
      const value = await api('GET', `/admin/projects/${encodeURIComponent(key)}/integrations`);
      this.byProject.set(key, { loaded: true, integrations: value?.integrations ?? [], error: null });
    } catch (error) {
      const previous = this.byProject.get(key) ?? IDLE;
      this.byProject.set(key, { ...previous, loaded: true, error });
    } finally {
      this.inflight.delete(key);
    }
    this.emit();
  },
};

/** The test seam: project-solutions.test.mjs seeds the rows to render each state. */
export const __psolStore = psolStore;

const MOBILE_SOLUTIONS = new Set(['mobile-ios', 'mobile-android', 'mobile-cross', 'app-release']);
const PIPELINE_LABELS = { 'xcode-cloud': 'Xcode Cloud', 'github-actions': 'GitHub Actions', eas: 'Expo EAS' };
const activePipelineNames = (active) => (active ?? []).map((id) => PIPELINE_LABELS[id] ?? id).join(', ');

const IDLE_PIPELINES = { loaded: false, view: null, error: null };
const pipelinesStore = {
  byProject: new Map(),
  listeners: new Set(),
  inflight: new Set(),
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  },
  snapshot(id) {
    return this.byProject.get(String(id)) ?? IDLE_PIPELINES;
  },
  emit() {
    for (const listener of this.listeners) listener();
  },
  async load(api, id) {
    const key = String(id);
    if (this.inflight.has(key)) return;
    this.inflight.add(key);
    try {
      const view = await api('GET', `/admin/projects/${encodeURIComponent(key)}/pipelines`);
      this.byProject.set(key, { loaded: true, view: view ?? null, error: null });
    } catch (error) {
      const previous = this.byProject.get(key) ?? IDLE_PIPELINES;
      this.byProject.set(key, { ...previous, loaded: true, error });
    } finally {
      this.inflight.delete(key);
    }
    this.emit();
  },
};

export const __pipelinesStore = pipelinesStore;

/** The live catalog when it has content, the bundled mirror otherwise. */
const catalogsFor = (data) => {
  const catalog = data?.catalog;
  return {
    catalog,
    solutionsCatalog: catalog?.solutions?.length ? catalog.solutions : SOLUTION_CATALOG,
    integrationsCatalog: catalog?.integrations?.length ? catalog.integrations : INTEGRATION_CATALOG,
  };
};
const nodesOf = (data) => (Array.isArray(data?.nodes) ? data.nodes : []);
const isSuperAdmin = (data) => data?.access?.superAdmin === true;
const hasCloudBuilds = (pipelines) => Boolean(pipelines?.hasCloudBuilds);
const hasRows = (rows) => Boolean(rows?.length);

/** A predicate: a field the entry allows that is still blank in the current values. */
const allowedEmptyField = (entry, currentValues) => {
  const allowed = new Set((entry?.fields ?? []).map((f) => f.name));
  return (name) => allowed.has(name) && !String(currentValues?.[name] ?? '').trim();
};

/** The GCP project id inside a dropped service-account JSON, or null. */
const gcpProjectId = (text) => {
  if (!String(text ?? '').trim().startsWith('{')) return null;
  try {
    const parsed = JSON.parse(text);
    const id = parsed?.project_id;
    return typeof id === 'string' && id.trim() ? id.trim() : null;
  } catch {
    // Not valid JSON; keep only the raw field value.
    return null;
  }
};

/** Derive companion values from a dropped credential file (e.g. AuthKey_<ID>.p8 -> ASC_KEY_ID). */
export function extractCredentialFile(entry, fieldName, fileName, text, currentValues = {}) {
  const updates = { [fieldName]: text };
  const empty = allowedEmptyField(entry, currentValues);
  const base = String(fileName ?? '').split(/[\\/]/).pop() ?? '';
  const ascMatch = /^AuthKey_([A-Za-z0-9]+)\.p8$/i.exec(base);
  if (ascMatch && empty('ASC_KEY_ID')) updates.ASC_KEY_ID = ascMatch[1];
  const projectId = gcpProjectId(text);
  if (projectId && empty('GCP_PROJECT_ID')) updates.GCP_PROJECT_ID = projectId;
  return updates;
}

function ciSetupBrief(project, provider, solutions) {
  const isIos = solutions.includes('mobile-ios') || solutions.includes('app-release');
  const isAndroid = solutions.includes('mobile-android');
  const isCross = solutions.includes('mobile-cross');
  if (provider === 'eas') {
    return {
      title: `Set up Expo EAS automated builds for ${project.name}`,
      brief: [
        `Configure Expo Application Services (EAS) automated builds for ${project.name}.`,
        '1. Inspect the repository and add or update eas.json with development, preview (internal distribution), and production build profiles.',
        '2. Add a GitHub Actions workflow (.github/workflows/eas-build.yml) that validates on pull requests and triggers EAS builds on pushes to main using EXPO_TOKEN.',
        '3. Document any remaining store credentials or secrets needed in a short note on this ticket.',
      ].join('\n'),
    };
  }
  const targets = [isIos && 'iOS (TestFlight)', isAndroid && 'Android (Google Play)', isCross && 'iOS + Android'].filter(Boolean).join(', ') || 'app';
  return {
    title: `Set up GitHub Actions CI/CD for ${project.name}`,
    brief: [
      `Set up automated GitHub Actions builds for ${project.name} (${targets}).`,
      '1. Inspect the repository structure (Xcode project/workspace, Gradle, or cross-platform tooling) and add .github/workflows/ci-release.yml.',
      '2. Run build/test verification on pull requests, and archive + upload TestFlight / testing builds on pushes to main (or version tags).',
      '3. Read credentials from GitHub Actions secrets (never commit keys) and list the exact secret names required in the PR summary.',
    ].join('\n'),
  };
}

const dotState = (row) =>
  !row.connected && row.required ? 'bad'
    : row.verifiedAt && !row.verifyError ? 'ok'
      : row.verifyError || row.connected ? 'warn'
        : 'muted';

/** The one-line fleet note under the chips, or nothing when nothing is required. */
function FleetNote({ requires, catalog, pipelines, nodes, fleetKnown }) {
  if (!requires.length) return null;
  const needsText = requirementText(requirementWords(requires, catalog?.capabilities));
  const canBuild = (node) => requires.every((r) => (node.capabilities ?? []).includes(r));
  const capable = nodes.filter((node) => node.online && canBuild(node));
  const offlineCapable = nodes.filter((node) => !node.online && canBuild(node));
  const cloudReady = Boolean(pipelines?.hasCloudBuilds) && requires.some((r) => r === 'os:macos' || r === 'xcode');
  if (cloudReady) {
    return <p className="aw-psol__fleet">Cloud builds active ({activePipelineNames(pipelines.active)}) · {needsText} optional for local builds.</p>;
  }
  if (capable.length) {
    return <p className="aw-psol__fleet">Needs {needsText} · {machineText(capable)}.</p>;
  }
  const offlineNote = offlineCapable.length ? ` — ${machineText(offlineCapable, 'offline')}` : '';
  return fleetKnown
    ? <p className="aw-psol__fleet aw-psol__fleet--warn">Needs {needsText} · no online machine can build it yet{offlineNote}.</p>
    : <p className="aw-psol__fleet">Needs {needsText}.</p>;
}

/** The verify-error / verified-ago note inside a connection row. */
function RowVerifyNote({ row }) {
  if (row.verifyError) return <span className="aw-psol__err">{verifyText(row.verifyError)}</span>;
  if (row.verifiedAt) return <span className="aw-muted">verified {ago(row.verifiedAt)} ago</span>;
  return null;
}

/** One connection row: status dot, labels, and the connect / verify / copy actions. */
function ConnectionRow({ row, entry, verifying, onEnter, onVerify, onCopy }) {
  const needsAction = !row.connected && row.required;
  const thisVerifying = verifying === row.id;
  const vendor = entry?.vendor;
  const missing = row.missing?.length;
  return (
    <li className="aw-psol__row">
      <Dot state={dotState(row)} />
      <div className="aw-psol__rowmain">
        <strong>{row.label}</strong>
        {vendor ? <span className="aw-muted">{vendor}</span> : null}
        <Tag tone={row.required ? undefined : 'dash'}>{row.required ? 'required' : 'optional'}</Tag>
        {missing ? <span className="aw-psol__miss">needs {row.missing.join(', ')}</span> : null}
        <RowVerifyNote row={row} />
      </div>
      <RowActions row={row} entry={entry} needsAction={needsAction} thisVerifying={thisVerifying} onEnter={onEnter} onVerify={onVerify} onCopy={onCopy} />
    </li>
  );
}

/** The connect / verify / copy buttons on a connection row. */
function RowActions({ row, entry, needsAction, thisVerifying, onEnter, onVerify, onCopy }) {
  return (
    <div className="aw-psol__rowact">
      {entry ? <Button size="sm" kind={needsAction ? 'primary' : 'default'} onClick={() => onEnter(entry)}>Connect values</Button> : null}
      <Button size="sm" disabled={thisVerifying} onClick={() => onVerify(row)}>{thisVerifying ? 'Verifying…' : 'Verify'}</Button>
      {entry ? <button type="button" className="aw-link aw-psol__copy" onClick={() => onCopy(entry)}>Copy client steps</button> : null}
    </div>
  );
}

/** The connections body: a skeleton while loading, an empty line, or the rows. */
function ConnectionsBody({ rows, hasError, integrationById, verifying, onEnter, onVerify, onCopy }) {
  if (rows === null || rows === undefined) {
    return (
      <div className="aw-psol__skel" role="status" aria-label="Loading connections…">
        <span className="aw-sr-only">Loading connections…</span>
        <span aria-hidden="true" /><span aria-hidden="true" />
      </div>
    );
  }
  if (!rows.length && !hasError) {
    return <p className="aw-muted">No connections needed for the chosen kinds.</p>;
  }
  return (
    <ul className="aw-psol__rows">
      {rows.map((row) => (
        <ConnectionRow
          key={row.id}
          row={row}
          entry={integrationById.get(row.id)}
          verifying={verifying}
          onEnter={onEnter}
          onVerify={onVerify}
          onCopy={onCopy}
        />
      ))}
    </ul>
  );
}

/** The folded-away "what we deliver / ask the client" brief for the chosen kinds. */
function DeliverablesBrief({ chosen }) {
  return (
    <details className="aw-psol__brief">
      <summary>What we deliver / ask the client</summary>
      {chosen.map((s) => <div className="aw-psol__briefitem" key={s.id}>
        <strong>{s.label}</strong>
        <p className="aw-psol__h">We deliver</p>
        <ul>{(s.deliverables ?? []).map((item) => <li key={item}>{item}</li>)}</ul>
        <p className="aw-psol__h">We ask</p>
        <ul>{(s.questions ?? []).map((item) => <li key={item}>{item}</li>)}</ul>
      </div>)}
    </details>
  );
}

/** The credential-entry and Xcode Cloud modals the section can open. */
function SolutionsModals({ project, pipelines, entering, creatingXc, onEnteringClose, onEnteringSaved, onXcClose, onXcCreated }) {
  return (
    <>
      {entering ? (
        <IntegrationFieldsModal project={project} entry={entering} onClose={onEnteringClose} onSaved={onEnteringSaved} />
      ) : null}
      {creatingXc && pipelines ? (
        <XcodeCloudWorkflowModal project={project} pipelines={pipelines} onClose={onXcClose} onCreated={onXcCreated} />
      ) : null}
    </>
  );
}

/**
 * The kinds of work, the fleet note, the connections and the client-facing
 * copy for one project. Compact by design: chips, one line about the fleet,
 * one row per connection, and the deliverables folded away.
 */
export function ProjectSolutions({ project }) {
  const { api, data, notify, reload } = useAdmin();
  const id = String(project.id);
  const { catalog, solutionsCatalog, integrationsCatalog } = catalogsFor(data);
  const solutionById = new Map(solutionsCatalog.map((s) => [s.id, s]));
  const integrationById = new Map(integrationsCatalog.map((i) => [i.id, i]));

  const [selected, setSelected] = useState(() => list(project.solutions));
  const [busy, setBusy] = useState(false);
  const [verifying, setVerifying] = useState(null);
  const [entering, setEntering] = useState(null);
  const [creatingXc, setCreatingXc] = useState(false);
  const [queueingCi, setQueueingCi] = useState(null);

  // The project object is re-fetched on every reload; follow the server's
  // kinds unless a save of ours is still in flight.
  const serverIds = list(project.solutions);
  const localKey = selected.join('\n');
  const serverKey = serverIds.join('\n');
  useEffect(() => {
    if (!busy && localKey !== serverKey) setSelected(serverIds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, localKey, serverKey]);

  const subscribe = useCallback((listener) => psolStore.subscribe(listener), []);
  const read = useCallback(() => psolStore.snapshot(id), [id]);
  const status = useSyncExternalStore(subscribe, read, read);
  const refreshStatus = useCallback(() => void psolStore.load(api, id), [api, id]);
  useEffect(() => { refreshStatus(); }, [refreshStatus]);

  const wantsPipelines = selected.some((sid) => MOBILE_SOLUTIONS.has(sid));
  const subscribePipelines = useCallback((listener) => pipelinesStore.subscribe(listener), []);
  const readPipelines = useCallback(() => pipelinesStore.snapshot(id), [id]);
  const pipelinesState = useSyncExternalStore(subscribePipelines, readPipelines, readPipelines);
  const refreshPipelines = useCallback(() => void pipelinesStore.load(api, id), [api, id]);
  useEffect(() => {
    if (wantsPipelines) refreshPipelines();
  }, [wantsPipelines, refreshPipelines]);

  const choose = (next) => {
    if (busy) return;
    const previous = selected;
    setSelected(next);
    setBusy(true);
    api('PUT', `${pathFor(project)}/solutions`, { solutions: next })
      .then(() => {
        notify('Kinds of work saved.');
        void reload?.();
        void refreshStatus();
      }, (error) => {
        setSelected(previous);
        notify(errorText(error), 'error');
      })
      .finally(() => setBusy(false));
  };

  const verify = (row) => {
    if (verifying) return;
    setVerifying(row.id);
    api('POST', `${pathFor(project)}/integrations/${encodeURIComponent(row.id)}/verify`)
      .then((out) => notify(
        out?.ok ? `${row.label}: ${out.detail ?? 'verified'}` : `${row.label}: ${verifyText(out?.error)}`,
        out?.ok ? 'ok' : 'error',
      ))
      .catch((error) => notify(errorText(error), 'error'))
      .finally(() => {
        setVerifying(null);
        void refreshStatus();
        if (wantsPipelines) void refreshPipelines();
      });
  };

  const queueCiSetup = (provider) => {
    if (queueingCi) return;
    setQueueingCi(provider);
    const { title, brief } = ciSetupBrief(project, provider, selected);
    api('POST', '/admin/work', { projectId: project.id, title, brief, approve: false, source: 'dsh' })
      .then((res) => {
        notify(`Drafted task #${res?.id ?? ''} to set up ${PIPELINE_LABELS[provider] ?? provider}.`);
        void reload?.();
      })
      .catch((error) => notify(errorText(error), 'error'))
      .finally(() => setQueueingCi(null));
  };

  const copySteps = async (entry) => {
    try {
      await navigator.clipboard.writeText(clientStepsText(project, entry));
      notify(`${entry.label} client steps copied.`);
    } catch {
      notify('Could not copy. Open Connect values and read the steps from there.', 'error');
    }
  };

  const chosen = selected.map((sid) => solutionById.get(sid)).filter(Boolean);
  // OAuth-covered vendors (GitHub, Cloudflare) never appear here; only a
  // chosen kind of work that still needs a pasted credential shows a block.
  const needsManual = chosen.some((s) => (s.integrations ?? []).length);
  const requires = [...new Set(chosen.flatMap((s) => s.requires ?? []))];
  const fleetKnown = isSuperAdmin(data);
  const nodes = nodesOf(data);
  const pipelines = pipelinesState.view;
  const showPipelines = wantsPipelines || hasCloudBuilds(pipelines);

  const rows = status.integrations;
  const showConnections = needsManual || hasRows(rows);
  return <div className="aw-psol">
    <p className="aw-psol__h">Kind of work</p>
    <Chips value={selected} options={solutionsCatalog.map((s) => ({ value: s.id, label: s.label, hint: s.summary }))} onChange={choose} disabled={busy} />
    <FleetNote requires={requires} catalog={catalog} pipelines={pipelines} nodes={nodes} fleetKnown={fleetKnown} />
    {showConnections ? (
      <>
        <p className="aw-psol__h">Connections</p>
        {status.error ? <ErrorNote error={status.error} onRetry={refreshStatus} /> : null}
        <ConnectionsBody
          rows={rows}
          hasError={Boolean(status.error)}
          integrationById={integrationById}
          verifying={verifying}
          onEnter={setEntering}
          onVerify={verify}
          onCopy={copySteps}
        />
      </>
    ) : null}
    {showPipelines && pipelines ? (
      <ProjectPipelinesSection
        project={project}
        solutions={selected}
        pipelines={pipelines}
        error={pipelinesState.error}
        queueing={queueingCi}
        onRefresh={refreshPipelines}
        onCreateXcodeCloud={() => setCreatingXc(true)}
        onQueueSetup={queueCiSetup}
      />
    ) : null}
    {chosen.length ? <DeliverablesBrief chosen={chosen} /> : null}
    <SolutionsModals
      project={project}
      pipelines={pipelines}
      entering={entering}
      creatingXc={creatingXc}
      onEnteringClose={() => setEntering(null)}
      onEnteringSaved={() => { refreshStatus(); if (wantsPipelines) refreshPipelines(); }}
      onXcClose={() => setCreatingXc(false)}
      onXcCreated={() => { setCreatingXc(false); refreshPipelines(); }}
    />
  </div>;
}

const xcDotState = (xc, active) => (active ? 'ok' : xc.error || xc.linked ? 'warn' : 'muted');
const xcTagText = (xc, active, recommended) =>
  active ? 'active' : xc.linked ? 'ready' : recommended === 'xcode-cloud' ? 'recommended' : 'optional';
const pipelineTag = (detected, recommended, id) =>
  detected ? 'active' : recommended === id ? 'recommended' : 'optional';
const stateDot = (ok, warn) => (ok ? 'ok' : warn ? 'warn' : 'muted');

/** The Xcode Cloud status line inside its row. */
function XcStatusText({ xc, active, latestNote }) {
  if (active) {
    return <span className="aw-muted">{xc.workflows.map((w) => w.name).join(', ')}{latestNote ? ` · ${latestNote}` : ''}</span>;
  }
  if (xc.linked) return <span className="aw-muted">GitHub linked — ready to create a TestFlight workflow</span>;
  if (xc.ascConnected) return <span className="aw-muted">25 free hrs/mo + automatic signing — link GitHub once in App Store Connect</span>;
  return <span className="aw-muted">Connect App Store Connect above to detect or create Xcode Cloud workflows</span>;
}

/** The Xcode Cloud row's buttons: create/manage a workflow, or the ASC link. */
function XcActions({ xc, active, setupUrl, onCreate, onRefresh }) {
  return (
    <div className="aw-psol__rowact">
      {xc.linked ? (
        <Button size="sm" kind={active ? 'default' : 'primary'} onClick={onCreate}>
          {active ? 'Add workflow' : 'Create TestFlight workflow'}
        </Button>
      ) : xc.ascConnected ? (
        <a className="aw-link aw-psol__copy" href={setupUrl} target="_blank" rel="noreferrer">
          Open App Store Connect
        </a>
      ) : null}
      <Button size="sm" onClick={onRefresh}>Refresh</Button>
    </div>
  );
}

/** The Xcode Cloud pipeline row. */
function XcodeCloudRow({ xc, pipelines, onCreateXcodeCloud, onRefresh }) {
  const active = xc.workflows.length > 0;
  const latest = xc.latestBuild;
  const latestNote = latest
    ? `build #${latest.number} ${String(latest.completionStatus ?? latest.state).toLowerCase()}`
    : null;
  return (
    <li className="aw-psol__row">
      <Dot state={xcDotState(xc, active)} />
      <div className="aw-psol__rowmain">
        <strong>Xcode Cloud</strong>
        <Tag tone={active ? undefined : 'dash'}>{xcTagText(xc, active, pipelines.recommended)}</Tag>
        <XcStatusText xc={xc} active={active} latestNote={latestNote} />
        {xc.error ? <span className="aw-psol__err">{xc.error}</span> : null}
      </div>
      <XcActions xc={xc} active={active} setupUrl={pipelines.xcodeCloudSetupUrl} onCreate={onCreateXcodeCloud} onRefresh={onRefresh} />
    </li>
  );
}

/** The GitHub Actions status line inside its row. */
function GhaStatusText({ gha, pipelines, projectName }) {
  if (gha.detected) return <span className="aw-muted">{gha.workflows.join(', ')}</span>;
  if (pipelines.githubConnected) return <span className="aw-muted">No workflow files in .github/workflows — PTech can draft a CI/CD PR</span>;
  return <span className="aw-muted">Connect GitHub on {projectName} to detect or add CI workflows</span>;
}

/** The GitHub Actions pipeline row. */
function GithubActionsRow({ gha, pipelines, xc, project, queueing, onQueueSetup }) {
  const offerSetup = !gha.detected && pipelines.githubConnected;
  const setupKind = !pipelines.hasCloudBuilds && !xc.linked ? 'primary' : 'default';
  const queueingGha = queueing === 'github-actions';
  return (
    <li className="aw-psol__row">
      <Dot state={stateDot(gha.detected, gha.error)} />
      <div className="aw-psol__rowmain">
        <strong>GitHub Actions</strong>
        <Tag tone={gha.detected ? undefined : 'dash'}>{pipelineTag(gha.detected, pipelines.recommended, 'github-actions')}</Tag>
        <GhaStatusText gha={gha} pipelines={pipelines} projectName={project.name} />
        {gha.error ? <span className="aw-psol__err">{gha.error}</span> : null}
      </div>
      <div className="aw-psol__rowact">
        {offerSetup ? (
          <Button size="sm" kind={setupKind} disabled={queueingGha} onClick={() => onQueueSetup('github-actions')}>
            {queueingGha ? 'Drafting…' : 'Set up GitHub Actions'}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

/** The Expo EAS status line inside its row. */
function EasStatusText({ eas }) {
  if (!eas.detected) return <span className="aw-muted">Cloud builds &amp; submissions for Expo / React Native apps</span>;
  const tokenNote = eas.tokenConnected ? ' · EXPO_TOKEN connected' : ' · connect Expo token to trigger cloud builds';
  return <span className="aw-muted">eas.json detected{tokenNote}</span>;
}

/** The Expo EAS pipeline row. */
function EasRow({ eas, pipelines, queueing, onQueueSetup }) {
  const offerSetup = !eas.detected && pipelines.githubConnected;
  const queueingEas = queueing === 'eas';
  return (
    <li className="aw-psol__row">
      <Dot state={eas.detected ? 'ok' : 'muted'} />
      <div className="aw-psol__rowmain">
        <strong>Expo EAS</strong>
        <Tag tone={eas.detected ? undefined : 'dash'}>{pipelineTag(eas.detected, pipelines.recommended, 'eas')}</Tag>
        <EasStatusText eas={eas} />
      </div>
      <div className="aw-psol__rowact">
        {offerSetup ? (
          <Button size="sm" disabled={queueingEas} onClick={() => onQueueSetup('eas')}>
            {queueingEas ? 'Drafting…' : 'Set up Expo EAS'}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function ProjectPipelinesSection({ project, solutions, pipelines, error, queueing, onRefresh, onCreateXcodeCloud, onQueueSetup }) {
  const xc = pipelines.xcodeCloud;
  const showIos = solutions.includes('mobile-ios') || solutions.includes('app-release') || solutions.includes('mobile-cross') || xc.workflows.length > 0;
  const showEas = solutions.includes('mobile-cross') || pipelines.eas.detected;
  return (
    <>
      <p className="aw-psol__h">Automated builds</p>
      {error ? <ErrorNote error={error} onRetry={onRefresh} /> : null}
      <ul className="aw-psol__rows">
        {showIos ? <XcodeCloudRow xc={xc} pipelines={pipelines} onCreateXcodeCloud={onCreateXcodeCloud} onRefresh={onRefresh} /> : null}
        <GithubActionsRow gha={pipelines.githubActions} pipelines={pipelines} xc={xc} project={project} queueing={queueing} onQueueSetup={onQueueSetup} />
        {showEas ? <EasRow eas={pipelines.eas} pipelines={pipelines} queueing={queueing} onQueueSetup={onQueueSetup} /> : null}
      </ul>
    </>
  );
}

const matchedProduct = (products) => products.find((p) => p.matched) ?? products[0] ?? null;
const initialContainer = (pipelines) => pipelines.xcodeContainers?.[0] ?? '';
const initialScheme = (matched, project) => matched?.name ?? project.name ?? '';

export function XcodeCloudWorkflowModal({ project, pipelines, onClose, onCreated }) {
  const { api, notify } = useAdmin();
  const matched = matchedProduct(pipelines.xcodeCloud.products);
  const [name, setName] = useState('PTech TestFlight (main)');
  const [branch, setBranch] = useState('main');
  const [containerFilePath, setContainerFilePath] = useState(() => initialContainer(pipelines));
  const [scheme, setScheme] = useState(() => initialScheme(matched, project));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const submitDisabled = busy || !containerFilePath.trim();

  const submit = () => {
    if (submitDisabled) return;
    setBusy(true);
    setError(null);
    api('POST', `${pathFor(project)}/pipelines/xcode-cloud/workflow`, {
      productId: matched?.id,
      name: name.trim(),
      branch: branch.trim() || 'main',
      scheme: scheme.trim(),
      containerFilePath: containerFilePath.trim(),
      testFlight: true,
    })
      .then((res) => {
        notify(`Xcode Cloud workflow “${res?.workflow?.name ?? name}” created.`);
        onCreated?.(res);
      })
      .catch((err) => {
        setError(err);
        setBusy(false);
      });
  };

  return (
    <Modal
      kind="create"
      title="Create Xcode Cloud TestFlight workflow"
      subtitle="Archives on every push to the selected branch and distributes to TestFlight using Apple-managed signing."
      onClose={onClose}
      actions={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button kind="primary" disabled={submitDisabled} onClick={submit}>
          {busy ? 'Creating…' : 'Create workflow'}
        </Button>
      </>}
    >
      {error ? <ErrorNote error={error} /> : null}
      <Field label="Workflow name">
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Branch">
        <input type="text" value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" />
      </Field>
      <Field label="Xcode project or workspace path" hint="Relative path inside the repository (auto-detected from GitHub when available).">
        <input type="text" value={containerFilePath} onChange={(e) => setContainerFilePath(e.target.value)} placeholder="App.xcodeproj or App.xcworkspace" />
      </Field>
      <Field label="Xcode scheme" hint="Must be a shared scheme in Xcode.">
        <input type="text" value={scheme} onChange={(e) => setScheme(e.target.value)} placeholder={project.name} />
      </Field>
    </Modal>
  );
}

/** The project's kinds of work as compact tags, for the header and list rows. */
export function SolutionTags({ solutions, catalog }) {
  const ids = list(solutions);
  if (!ids.length) return null;
  // The live catalog wins over the static one; labels and hints stay current.
  const entries = Array.isArray(catalog) && catalog.length ? catalog : SOLUTION_CATALOG;
  return <span className="aw-psol__tags">{ids.map((id) => {
    const entry = entries.find((s) => s.id === id);
    return <Tag key={id} title={entry?.label ?? id}>{SHORT[id] ?? entry?.label ?? id}</Tag>;
  })}</span>;
}

/** The plain-text message to send a client: the steps, then where to paste them. */
export function clientStepsText(project, entry) {
  return [
    `${entry.label} access for “${project.name}”`,
    '',
    ...entry.steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    `Then open ${CLIENT_PORTAL_URL} and pick “${project.name}”: its ${entry.label} section takes these values. Paste each one where its label matches.`,
  ].join('\n');
}

/** A multiline credential field: the textarea plus its drop zone and file picker. */
function CredentialDropField({ field, value, dragging, note, fileRefs, onEdit, onFile, setDragging }) {
  return (
    <div
      className={`aw-psol__drop${dragging ? ' aw-psol__drop--over' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragging(field.name); }}
      onDragLeave={() => setDragging((d) => (d === field.name ? null : d))}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(null);
        onFile(field, e.dataTransfer?.files?.[0]);
      }}
    >
      <textarea rows={4} placeholder={field.placeholder ?? ''} value={value} onChange={onEdit} />
      <div className="aw-psol__filebar">
        <input
          hidden
          type="file"
          accept={field.fileAccept}
          ref={(el) => { fileRefs.current[field.name] = el; }}
          onChange={(e) => {
            onFile(field, e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <Button size="sm" onClick={() => fileRefs.current[field.name]?.click()}>
          {field.fileAccept ? `Load ${field.fileAccept} file` : 'Load file'}
        </Button>
        <span className="aw-muted">{note ?? `Or drop ${field.fileAccept || 'a file'} here`}</span>
      </div>
    </div>
  );
}

/** One labelled credential input — the drop field for multiline, a text input otherwise. */
function CredentialField({ field, values, dragging, loadedNote, fileRefs, edit, onFile, setDragging }) {
  const label = `${field.label}${field.optional ? ' (optional)' : ''}`;
  const hint = field.secret ? 'Stored encrypted with the project; never displayed again.' : null;
  return (
    <Field label={label} hint={hint}>
      {field.multiline ? (
        <CredentialDropField
          field={field}
          value={values[field.name] ?? ''}
          dragging={dragging === field.name}
          note={loadedNote[field.name]}
          fileRefs={fileRefs}
          onEdit={edit(field)}
          onFile={onFile}
          setDragging={setDragging}
        />
      ) : (
        <input type={field.secret ? 'password' : 'text'} autoComplete="off" placeholder={field.placeholder ?? ''} value={values[field.name] ?? ''} onChange={edit(field)} />
      )}
    </Field>
  );
}

/**
 * The admin's side of a connection: the setup steps, the vendor's docs, and
 * one input per field. Only the fields actually typed are written, each
 * through the existing project secrets API, exactly where the client's own
 * portal writes land.
 */
export function IntegrationFieldsModal({ project, entry, onClose, onSaved }) {
  const { api, notify } = useAdmin();
  const [values, setValues] = useState({});
  const [loadedNote, setLoadedNote] = useState({});
  const [dragging, setDragging] = useState(null);
  const [busy, setBusy] = useState(false);
  const fileRefs = useRef({});
  const filled = entry.fields.filter((field) => String(values[field.name] ?? '').trim());
  const save = () => {
    if (busy || !filled.length) return;
    setBusy(true);
    Promise.all(filled.map((field) => api('PUT', `${pathFor(project)}/secrets/${encodeURIComponent(field.name)}`, { value: String(values[field.name]).trim() })))
      .then(() => {
        notify(`${entry.label} values saved.`);
        onSaved?.();
        onClose();
      })
      .catch((error) => {
        notify(errorText(error), 'error');
        setBusy(false);
      });
  };
  const edit = (field) => (event) => setValues((prev) => ({ ...prev, [field.name]: event.target.value }));
  const readCredentialFile = (field, file) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result ?? '');
      setValues((prev) => {
        const next = extractCredentialFile(entry, field.name, file.name, text, prev);
        const extras = Object.keys(next).filter((k) => k !== field.name);
        setLoadedNote((notes) => ({
          ...notes,
          [field.name]: extras.length ? `Loaded ${file.name} (filled ${extras.join(', ')})` : `Loaded ${file.name}`,
        }));
        return { ...prev, ...next };
      });
    };
    reader.readAsText(file);
  };
  return (
    <Modal kind="create"
      title={`Connect ${entry.label} values`}
      subtitle={entry.scope}
      onClose={onClose}
      actions={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button kind="primary" disabled={busy || !filled.length} onClick={save}>
          {busy ? 'Saving…' : filled.length ? `Save ${filled.length} value${filled.length === 1 ? '' : 's'}` : 'Save'}
        </Button>
      </>}
    >
      <ol className="aw-psol__steps">{entry.steps.map((step) => <li key={step}>{step}</li>)}</ol>
      <p className="aw-muted"><a href={entry.docs} target="_blank" rel="noreferrer">{entry.docs}</a></p>
      {entry.fields.map((field) => (
        <CredentialField
          key={field.name}
          field={field}
          values={values}
          dragging={dragging}
          loadedNote={loadedNote}
          fileRefs={fileRefs}
          edit={edit}
          onFile={readCredentialFile}
          setDragging={setDragging}
        />
      ))}
    </Modal>
  );
}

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

/** Derive companion values from a dropped credential file (e.g. AuthKey_<ID>.p8 -> ASC_KEY_ID). */
export function extractCredentialFile(entry, fieldName, fileName, text, currentValues = {}) {
  const updates = { [fieldName]: text };
  const allowed = new Set((entry?.fields ?? []).map((f) => f.name));
  const empty = (name) => allowed.has(name) && !String(currentValues?.[name] ?? '').trim();
  const base = String(fileName ?? '').split(/[\\/]/).pop() ?? '';
  const ascMatch = /^AuthKey_([A-Za-z0-9]+)\.p8$/i.exec(base);
  if (ascMatch && empty('ASC_KEY_ID')) updates.ASC_KEY_ID = ascMatch[1];
  if (String(text ?? '').trim().startsWith('{') && empty('GCP_PROJECT_ID')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.project_id === 'string' && parsed.project_id.trim()) {
        updates.GCP_PROJECT_ID = parsed.project_id.trim();
      }
    } catch {
      // Not valid JSON; keep only the raw field value.
    }
  }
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

/**
 * The kinds of work, the fleet note, the connections and the client-facing
 * copy for one project. Compact by design: chips, one line about the fleet,
 * one row per connection, and the deliverables folded away.
 */
export function ProjectSolutions({ project }) {
  const { api, data, notify, reload } = useAdmin();
  const id = String(project.id);
  const catalog = data?.catalog;
  const solutionsCatalog = catalog?.solutions?.length ? catalog.solutions : SOLUTION_CATALOG;
  const integrationsCatalog = catalog?.integrations?.length ? catalog.integrations : INTEGRATION_CATALOG;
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
  const fleetKnown = data?.access?.superAdmin === true;
  const nodes = Array.isArray(data?.nodes) ? data.nodes : [];
  const canBuild = (node) => requires.every((r) => (node.capabilities ?? []).includes(r));
  const capable = requires.length ? nodes.filter((node) => node.online && canBuild(node)) : [];
  const offlineCapable = requires.length ? nodes.filter((node) => !node.online && canBuild(node)) : [];
  const pipelines = pipelinesState.view;
  const hasCloudBuilds = Boolean(pipelines?.hasCloudBuilds);
  const needsText = requirementText(requirementWords(requires, catalog?.capabilities));
  const fleetNote = !requires.length ? null
    : hasCloudBuilds && requires.some((r) => r === 'os:macos' || r === 'xcode')
      ? <p className="aw-psol__fleet">Cloud builds active ({activePipelineNames(pipelines.active)}) · {needsText} optional for local builds.</p>
      : capable.length
        ? <p className="aw-psol__fleet">Needs {needsText} · {machineText(capable)}.</p>
        : fleetKnown
          ? <p className="aw-psol__fleet aw-psol__fleet--warn">Needs {needsText} · no online machine can build it yet{offlineCapable.length ? ` — ${machineText(offlineCapable, 'offline')}` : ''}.</p>
          : <p className="aw-psol__fleet">Needs {needsText}.</p>;

  const rows = status.integrations;
  const showPipelines = wantsPipelines || hasCloudBuilds;
  return <div className="aw-psol">
    <p className="aw-psol__h">Kind of work</p>
    <Chips value={selected} options={solutionsCatalog.map((s) => ({ value: s.id, label: s.label, hint: s.summary }))} onChange={choose} disabled={busy} />
    {fleetNote}
    {needsManual || rows?.length ? (
      <>
        <p className="aw-psol__h">Connections</p>
        {status.error
          ? <ErrorNote error={status.error} onRetry={refreshStatus} />
          : null}
        {rows === null || rows === undefined
          ? <div className="aw-psol__skel" role="status" aria-label="Loading connections…"><span className="aw-sr-only">Loading connections…</span><span aria-hidden="true" /><span aria-hidden="true" /></div>
          : !rows.length && !status.error
            ? <p className="aw-muted">No connections needed for the chosen kinds.</p>
            : <ul className="aw-psol__rows">
            {rows.map((row) => {
              const entry = integrationById.get(row.id);
              const needsAction = !row.connected && row.required;
              return <li className="aw-psol__row" key={row.id}>
                <Dot state={dotState(row)} />
                <div className="aw-psol__rowmain">
                  <strong>{row.label}</strong>
                  {entry?.vendor ? <span className="aw-muted">{entry.vendor}</span> : null}
                  <Tag tone={row.required ? undefined : 'dash'}>{row.required ? 'required' : 'optional'}</Tag>
                  {row.missing?.length ? <span className="aw-psol__miss">needs {row.missing.join(', ')}</span> : null}
                  {row.verifyError
                    ? <span className="aw-psol__err">{verifyText(row.verifyError)}</span>
                    : row.verifiedAt ? <span className="aw-muted">verified {ago(row.verifiedAt)} ago</span> : null}
                </div>
                <div className="aw-psol__rowact">
                  {entry ? <Button size="sm" kind={needsAction ? 'primary' : 'default'} onClick={() => setEntering(entry)}>Connect values</Button> : null}
                  <Button size="sm" disabled={verifying === row.id} onClick={() => verify(row)}>{verifying === row.id ? 'Verifying…' : 'Verify'}</Button>
                  {entry ? <button type="button" className="aw-link aw-psol__copy" onClick={() => void copySteps(entry)}>Copy client steps</button> : null}
                </div>
              </li>;
            })}
          </ul>}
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
    {chosen.length ? (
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
    ) : null}
    {entering ? <IntegrationFieldsModal project={project} entry={entering} onClose={() => setEntering(null)} onSaved={() => { refreshStatus(); if (wantsPipelines) refreshPipelines(); }} /> : null}
    {creatingXc && pipelines ? (
      <XcodeCloudWorkflowModal
        project={project}
        pipelines={pipelines}
        onClose={() => setCreatingXc(false)}
        onCreated={() => { setCreatingXc(false); refreshPipelines(); }}
      />
    ) : null}
  </div>;
}

function ProjectPipelinesSection({ project, solutions, pipelines, error, queueing, onRefresh, onCreateXcodeCloud, onQueueSetup }) {
  const showIos = solutions.includes('mobile-ios') || solutions.includes('app-release') || solutions.includes('mobile-cross') || pipelines.xcodeCloud.workflows.length > 0;
  const showEas = solutions.includes('mobile-cross') || pipelines.eas.detected;
  const xc = pipelines.xcodeCloud;
  const xcActive = xc.workflows.length > 0;
  const gha = pipelines.githubActions;
  const latest = xc.latestBuild;
  const latestNote = latest
    ? `build #${latest.number} ${String(latest.completionStatus ?? latest.state).toLowerCase()}`
    : null;
  const xcDot = xcActive ? 'ok' : xc.error ? 'warn' : xc.linked ? 'warn' : 'muted';
  return (
    <>
      <p className="aw-psol__h">Automated builds</p>
      {error ? <ErrorNote error={error} onRetry={onRefresh} /> : null}
      <ul className="aw-psol__rows">
        {showIos ? (
          <li className="aw-psol__row">
            <Dot state={xcDot} />
            <div className="aw-psol__rowmain">
              <strong>Xcode Cloud</strong>
              <Tag tone={xcActive ? undefined : 'dash'}>
                {xcActive ? 'active' : xc.linked ? 'ready' : pipelines.recommended === 'xcode-cloud' ? 'recommended' : 'optional'}
              </Tag>
              {xcActive ? (
                <span className="aw-muted">
                  {xc.workflows.map((w) => w.name).join(', ')}{latestNote ? ` · ${latestNote}` : ''}
                </span>
              ) : xc.linked ? (
                <span className="aw-muted">GitHub linked — ready to create a TestFlight workflow</span>
              ) : xc.ascConnected ? (
                <span className="aw-muted">25 free hrs/mo + automatic signing — link GitHub once in App Store Connect</span>
              ) : (
                <span className="aw-muted">Connect App Store Connect above to detect or create Xcode Cloud workflows</span>
              )}
              {xc.error ? <span className="aw-psol__err">{xc.error}</span> : null}
            </div>
            <div className="aw-psol__rowact">
              {xc.linked ? (
                <Button size="sm" kind={xcActive ? 'default' : 'primary'} onClick={onCreateXcodeCloud}>
                  {xcActive ? 'Add workflow' : 'Create TestFlight workflow'}
                </Button>
              ) : xc.ascConnected ? (
                <a className="aw-link aw-psol__copy" href={pipelines.xcodeCloudSetupUrl} target="_blank" rel="noreferrer">
                  Open App Store Connect
                </a>
              ) : null}
              <Button size="sm" onClick={onRefresh}>Refresh</Button>
            </div>
          </li>
        ) : null}
        <li className="aw-psol__row">
          <Dot state={gha.detected ? 'ok' : gha.error ? 'warn' : 'muted'} />
          <div className="aw-psol__rowmain">
            <strong>GitHub Actions</strong>
            <Tag tone={gha.detected ? undefined : 'dash'}>
              {gha.detected ? 'active' : pipelines.recommended === 'github-actions' ? 'recommended' : 'optional'}
            </Tag>
            {gha.detected ? (
              <span className="aw-muted">{gha.workflows.join(', ')}</span>
            ) : pipelines.githubConnected ? (
              <span className="aw-muted">No workflow files in .github/workflows — PTech can draft a CI/CD PR</span>
            ) : (
              <span className="aw-muted">Connect GitHub on {project.name} to detect or add CI workflows</span>
            )}
            {gha.error ? <span className="aw-psol__err">{gha.error}</span> : null}
          </div>
          <div className="aw-psol__rowact">
            {!gha.detected && pipelines.githubConnected ? (
              <Button size="sm" kind={!pipelines.hasCloudBuilds && !xc.linked ? 'primary' : 'default'} disabled={queueing === 'github-actions'} onClick={() => onQueueSetup('github-actions')}>
                {queueing === 'github-actions' ? 'Drafting…' : 'Set up GitHub Actions'}
              </Button>
            ) : null}
          </div>
        </li>
        {showEas ? (
          <li className="aw-psol__row">
            <Dot state={pipelines.eas.detected ? 'ok' : 'muted'} />
            <div className="aw-psol__rowmain">
              <strong>Expo EAS</strong>
              <Tag tone={pipelines.eas.detected ? undefined : 'dash'}>
                {pipelines.eas.detected ? 'active' : pipelines.recommended === 'eas' ? 'recommended' : 'optional'}
              </Tag>
              {pipelines.eas.detected ? (
                <span className="aw-muted">eas.json detected{pipelines.eas.tokenConnected ? ' · EXPO_TOKEN connected' : ' · connect Expo token to trigger cloud builds'}</span>
              ) : (
                <span className="aw-muted">Cloud builds &amp; submissions for Expo / React Native apps</span>
              )}
            </div>
            <div className="aw-psol__rowact">
              {!pipelines.eas.detected && pipelines.githubConnected ? (
                <Button size="sm" disabled={queueing === 'eas'} onClick={() => onQueueSetup('eas')}>
                  {queueing === 'eas' ? 'Drafting…' : 'Set up Expo EAS'}
                </Button>
              ) : null}
            </div>
          </li>
        ) : null}
      </ul>
    </>
  );
}

export function XcodeCloudWorkflowModal({ project, pipelines, onClose, onCreated }) {
  const { api, notify } = useAdmin();
  const matched = pipelines.xcodeCloud.products.find((p) => p.matched) ?? pipelines.xcodeCloud.products[0] ?? null;
  const [name, setName] = useState('PTech TestFlight (main)');
  const [branch, setBranch] = useState('main');
  const [containerFilePath, setContainerFilePath] = useState(pipelines.xcodeContainers?.[0] ?? '');
  const [scheme, setScheme] = useState(matched?.name ?? project.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const submit = () => {
    if (busy || !containerFilePath.trim()) return;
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
        <Button kind="primary" disabled={busy || !containerFilePath.trim()} onClick={submit}>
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
        <Field key={field.name} label={`${field.label}${field.optional ? ' (optional)' : ''}`} hint={field.secret ? 'Stored encrypted with the project; never displayed again.' : null}>
          {field.multiline ? (
            <div
              className={`aw-psol__drop${dragging === field.name ? ' aw-psol__drop--over' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setDragging(field.name); }}
              onDragLeave={() => setDragging((d) => (d === field.name ? null : d))}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(null);
                readCredentialFile(field, e.dataTransfer?.files?.[0]);
              }}
            >
              <textarea rows={4} placeholder={field.placeholder ?? ''} value={values[field.name] ?? ''} onChange={edit(field)} />
              <div className="aw-psol__filebar">
                <input
                  hidden
                  type="file"
                  accept={field.fileAccept}
                  ref={(el) => { fileRefs.current[field.name] = el; }}
                  onChange={(e) => {
                    readCredentialFile(field, e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <Button size="sm" onClick={() => fileRefs.current[field.name]?.click()}>
                  {field.fileAccept ? `Load ${field.fileAccept} file` : 'Load file'}
                </Button>
                <span className="aw-muted">{loadedNote[field.name] ?? `Or drop ${field.fileAccept || 'a file'} here`}</span>
              </div>
            </div>
          ) : (
            <input type={field.secret ? 'password' : 'text'} autoComplete="off" placeholder={field.placeholder ?? ''} value={values[field.name] ?? ''} onChange={edit(field)} />
          )}
        </Field>
      ))}
    </Modal>
  );
}

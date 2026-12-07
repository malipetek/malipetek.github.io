/* Project destination shared by the web workbench and the native host. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAdmin } from './store.js';
import { Button, DataTable, Empty, ErrorNote, Field, Icon, Modal, OverflowMenu, PageHeader, PageTabs, Segmented, Skeleton, StatusPill, Tag } from './ui/index.js';
import { RepoModal, ProjectEditModal, useProducts } from './fleet.jsx';
import { LOCALES } from '../../../src/lib/locales.js';
import { ProjectSolutions, SolutionTags } from './project-solutions.jsx';
import { ProjectOnboarding } from './project-onboarding.jsx';
import { SitePanel } from './ticket.jsx';
import { AskSuperagentButton } from './superagent-ask.jsx';
import { ago, errorText as apiErrorText, money } from './format.js';
import { briefPayload, createProjectResource, projectTickets, projectWork, projectTopology, repoRef, resourceUrl, singleFlight } from './project-model.js';
import { operatorTicketCounts, stationsFor, unshippedPreview } from './project-world-model.mjs';
import { canSwitchFactory, normalizeProduct, productForProject } from './products-model.mjs';
import { PipelineStrip, ProjectMap } from './project-world.jsx';
import projectStyles from './project-styles.js';
import { InjectedStyles } from './ui/injected-styles.js';

const errorText = error => apiErrorText(error);
const pathFor = project => `/admin/projects/${encodeURIComponent(project.id)}`;

/* Three tabs. Old stored tab keys (Solutions, Resources, People, Activity & review) still resolve. */
const TABS = ['Overview', 'Work', 'Setup'];
const TAB_ALIASES = { Solutions: 'Setup', Resources: 'Setup', People: 'Setup', 'Activity & review': 'Work' };
const TABS_KEY = 'aw-project-tab-v1';
const MAP_KEY = 'aw-project-map';
const normalizeTab = value => TABS.includes(value) ? value : (TAB_ALIASES[value] ?? 'Overview');
const readTabs = () => { try { return JSON.parse(localStorage.getItem(TABS_KEY) ?? '{}') ?? {}; } catch { return {}; } };
const storedTab = id => normalizeTab(readTabs()[String(id)]);
const writeTab = (id, tab) => { try { const all = readTabs(); all[String(id)] = tab; localStorage.setItem(TABS_KEY, JSON.stringify(all)); } catch { /* storage unavailable here */ } };
const readMapOpen = () => { try { return localStorage.getItem(MAP_KEY) === '1'; } catch { return false; } };
const writeMapOpen = open => { try { localStorage.setItem(MAP_KEY, open ? '1' : '0'); } catch { /* storage unavailable here */ } };

function useProjectResource(load) {
  const [state, setState] = useState({ load: null, value: null, loading: true, error: null });
  const resource = useRef(null);
  useEffect(() => {
    const current = createProjectResource(load, next => setState({ ...next, load }));
    resource.current = current;
    void current.refresh();
    return () => current.dispose();
  }, [load]);
  const refresh = useCallback(() => resource.current?.refresh(), []);
  return [state.load === load ? state : { value: null, loading: true, error: null }, refresh];
}

/** All writes use the same synchronous guard for form and pointer submission. */
function useWrite() {
  const [state, setState] = useState({ busy: false, error: null, success: null });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const run = useMemo(() => singleFlight(async (operation, success) => {
    if (alive.current) setState({ busy: true, error: null, success: null });
    try {
      const result = await operation();
      if (alive.current) setState({ busy: false, error: null, success: success || null });
      return result;
    } catch (error) {
      if (alive.current) setState({ busy: false, error, success: null });
      return undefined;
    }
  }), []);
  return [state, run];
}

function Feedback({ state }) {
  return (
    <>
      {state.error ? <p className="aw-project__error" role="alert">{errorText(state.error)}</p> : null}
      {state.success ? <p className="aw-project__success" role="status">{state.success}</p> : null}
    </>
  );
}

function ResourceState({ state, refresh, rows = 3, children }) {
  if (state.loading) return <Skeleton variant="rows" rows={rows} />;
  return (
    <>
      {state.error ? (
        <div className="aw-project__error-bar" role="alert">
          <span>{state.value ? 'Showing the last successful response. ' : ''}{errorText(state.error)}</span>
          <Button size="sm" disabled={state.refreshing} onClick={refresh}>Retry</Button>
        </div>
      ) : null}
      {children}
    </>
  );
}

/* Every site this project has: the array when present, else the single legacy field. */
const sitesOf = (project) => (Array.isArray(project.sites) && project.sites.length ? project.sites : project.site ? [project.site] : []);

/** The site the header's live link points at: the marked primary, else the first, else the legacy field. */
const primarySiteOf = (project) => sitesOf(project).find((site) => site?.isPrimary) ?? project.sites?.[0] ?? project.site ?? null;

/** The live address of a site: its custom domain, its production URL, or wherever it answers. */
const siteHref = (site) => resourceUrl(site?.customDomain || site?.productionUrl || site?.url);

/** The header's one-line identity: kinds of work, GitHub, slug. */
function ProjectSubtitle({ project, catalog }) {
  return (
    <>
      {project.solutions?.length ? <SolutionTags solutions={project.solutions} catalog={catalog?.solutions} /> : 'Website'}
      {' · '}
      {project.githubAccount ? 'GitHub connected' : 'GitHub not connected'}
      {' · '}
      {project.slug}
    </>
  );
}

/** The three tab bodies; the stored tab key decides which one renders. */
const TAB_SECTIONS = {
  Overview: ({ project, refresh, setTab }) => <Overview project={project} refresh={refresh} setTab={setTab} />,
  Work: ({ project }) => <Work project={project} />,
  Setup: ({ project, refresh, host }) => <Setup project={project} refresh={refresh} host={host} />,
};

/** The project is gone from the authoritative list: say so, and offer the refresh. */
function ProjectUnavailable({ remote, refresh, refreshAll }) {
  return (
    <div className="aw-view aw-project">
      <InjectedStyles id="aw-project-styles" css={projectStyles} />
      <ResourceState state={remote} refresh={refresh}>
        {!remote.loading ? (
          <Empty
            title="Project unavailable"
            hint="This project no longer exists or is not available to your account. Refresh the project list or choose another project."
            action={<Button onClick={refreshAll}>Refresh projects</Button>}
          />
        ) : null}
      </ResourceState>
    </div>
  );
}

export function ProjectView({ id, initialTab = 'Overview' }) {
  const { api, data, host, setModal, reload } = useAdmin();
  const load = useCallback(async () => {
    const result = await api('GET', '/admin/projects');
    return { project: (result.projects ?? []).find(project => project.id === id) ?? null };
  }, [api, id]);
  const [remote, refresh] = useProjectResource(load);
  const lastInventory = useRef(data.projects);
  useEffect(() => {
    if (lastInventory.current !== data.projects) { lastInventory.current = data.projects; void refresh(); }
  }, [data.projects, refresh]);
  // A caller's tab wins; otherwise the last tab this project was left on (old keys mapped).
  const resolveTab = useCallback(() => initialTab && initialTab !== 'Overview' ? normalizeTab(initialTab) : storedTab(id), [id, initialTab]);
  const [tab, setTab] = useState(resolveTab);
  const [pendingAnchor, setPendingAnchor] = useState(null);
  useEffect(() => { setTab(resolveTab()); }, [id, resolveTab]);
  const switchTab = useCallback((next, anchor = null) => {
    setTab(next);
    writeTab(id, next);
    setPendingAnchor(anchor);
  }, [id]);

  useEffect(() => {
    if (!pendingAnchor || typeof document === 'undefined') return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(pendingAnchor)?.scrollIntoView({ block: 'start', behavior: 'auto' });
      setPendingAnchor(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [tab, pendingAnchor]);

  // Inventory supplies immediate context; an authoritative missing result never falls back.
  const project = remote.value ? remote.value.project : (data.projects ?? []).find(project => project.id === id);
  const refreshAll = useCallback(async () => { await refresh(); await reload?.(); }, [refresh, reload]);

  if (!project) return <ProjectUnavailable remote={remote} refresh={refresh} refreshAll={refreshAll} />;

  const liveHref = siteHref(primarySiteOf(project));
  const repoHref = resourceUrl(project.repo);

  const overflowItems = [
    {
      label: 'Edit project',
      run: () => setModal({
        kind: 'custom',
        render: close => <ProjectEditModal project={project} onClose={() => { close(); void refreshAll(); }} />,
      }),
    },
    liveHref ? { label: 'Open live site', href: liveHref } : null,
    repoHref ? { label: 'Open repository', href: repoHref } : null,
    { label: 'Refresh project', run: () => void refreshAll() },
  ];

  const TabSection = TAB_SECTIONS[tab];

  return (
    <div className="aw-view aw-project" key={id}>
      <InjectedStyles id="aw-project-styles" css={projectStyles} />
      <PageHeader
        title={project.name}
        subtitle={<ProjectSubtitle project={project} catalog={data.catalog} />}
        actions={
          <>
            <Button kind="primary" onClick={() => setModal({ kind: 'task', projectId: id })}>
              <Icon name="plus" /> Add work
            </Button>
            <AskSuperagentButton
              scope={`p:${project.id}`}
              label={project.name}
              ask="What is the state of this project, and what does it need next?"
              title="Start a conversation that can read this project, its work and its site"
            />
            <OverflowMenu items={overflowItems} label="Project actions" />
          </>
        }
      />
      {remote.error ? (
        <div role="alert" className="aw-project__error-bar">
          <span>Project refresh failed. {errorText(remote.error)}</span>
          <Button size="sm" onClick={refresh}>Retry</Button>
        </div>
      ) : null}
      <PageTabs ariaLabel="Project sections" value={tab} onChange={next => switchTab(next)} items={TABS.map(label => ({ value: label, label }))} />
      <div className="aw-project__body" key={`${id}:${tab}`}>
        <TabSection project={project} refresh={refreshAll} setTab={switchTab} host={host} />
      </div>
    </div>
  );
}

/** Setup checks that say something: any state except unknown. */
const setupChecks = (project) => (Array.isArray(project?.setup?.checks) ? project.setup.checks.filter(check => check && check.state && check.state !== 'unknown') : []);

/** The one honest hosting line: the address, or the station's own words. */
const hostingLine = (hosting) => hosting?.meta?.addressText || hosting?.stateText || 'Site state unknown';

/** How unshipped preview changes are phrased. */
const driftWords = (count) => (count === 1 ? '1 unshipped change' : `${count} unshipped changes`);

/** How stalled builds are phrased. */
const buildWords = (count) => (count === 1 ? 'build' : 'builds');

/** One honest line from the world model: live state, unshipped preview changes, setup checks. */
function healthSummary({ project, sites, tickets, deploys }) {
  const stations = stationsFor({ project, sites, tickets, deploys });
  const hosting = stations.find(station => station.key === 'hosting');
  const drift = unshippedPreview({ project, sites, deploys, tickets: tickets ?? [] });
  const counts = operatorTicketCounts(project, tickets, Date.now());
  const checks = setupChecks(project);
  const parts = [hostingLine(hosting)];
  if (drift) parts.push(`preview has ${driftWords(drift.count)}`);
  if (counts.stalled) parts.push(`${counts.stalled} stalled ${buildWords(counts.stalled)}`);
  if (checks.length) parts.push(`${checks.filter(check => check.state === 'ready').length}/${checks.length} checks ok`);
  return parts.join(' · ');
}

function Overview({ project, refresh, setTab }) {
  const { data, api, setModal } = useAdmin();
  const work = projectWork(data.tickets, project.id);
  // The map counts system work too (content, SEO, guide cycles); the lists never do.
  const mapTickets = useMemo(() => projectTickets(data.tickets, project.id, { includeSystem: true }), [data.tickets, project.id]);
  const sites = useMemo(() => sitesOf(project), [project.sites, project.site]);
  // The ready site's deploy history lets the map place preview vs live and list unshipped changes.
  const deploySiteId = sites.find(site => site?.state === 'ready' && site?.id)?.id ?? null;
  const loadDeploys = useCallback(
    () => (deploySiteId ? api('GET', `${pathFor(project)}/site/deploys?siteId=${encodeURIComponent(deploySiteId)}`) : Promise.resolve(null)),
    [api, project.id, deploySiteId],
  );
  const [deployState, refreshDeploys] = useProjectResource(loadDeploys);
  const deploys = Array.isArray(deployState.value?.deploys) ? deployState.value.deploys : null;
  const [mapOpen, setMapOpen] = useState(readMapOpen);
  const [focusStation, setFocusStation] = useState('hosting');
  const toggleMap = () => setMapOpen(open => { writeMapOpen(!open); return !open; });
  const openMapAt = useCallback((stationKey) => {
    setFocusStation(stationKey);
    writeMapOpen(true);
    setMapOpen(true);
  }, []);
  const health = useMemo(() => healthSummary({ project, sites, tickets: mapTickets, deploys }), [project, sites, mapTickets, deploys]);

  const handleMapAction = useCallback((action) => {
    if (action === 'work') setTab('Work');
    else if (action === 'activity') setTab('Work', 'project-activity');
    else if (action === 'add_work') setModal({ kind: 'task', projectId: project.id });
    else if (action === 'repo') setTab('Setup', 'project-repo');
    else if (action === 'link_repo') {
      setModal({
        kind: 'custom',
        render: close => <RepoModal project={project} onClose={() => { close(); void refresh(); }} />,
      });
    } else if (action === 'hosting') setTab('Setup', 'project-hosting');
  }, [project, refresh, setModal, setTab]);

  // Review rows first (they wait on a decision), then new ones, each newest first.
  const needs = work
    .filter(ticket => ['new', 'review'].includes(ticket.status))
    .sort((a, b) => (a.status === 'review' ? 0 : 1) - (b.status === 'review' ? 0 : 1) || (b.updated_at ?? 0) - (a.updated_at ?? 0));
  const moving = work.filter(ticket => ['approved', 'in_progress'].includes(ticket.status));
  const rulesCount = Array.isArray(project.houseRules) ? project.houseRules.length : 0;

  return (
    <>
      <section className="aw-project__section" aria-label="Needs attention">
        <CaptainDigest
          project={project}
          needs={needs}
          movingCount={moving.length}
          rulesCount={rulesCount}
          refresh={refresh}
          setTab={setTab}
        />
      </section>
      <section className="aw-project__section" aria-label="Project health">
        <div className="aw-row-h">
          <p className="aw-project__health">{health}</p>
          <span className="aw-toolbar__fill" />
          <Button size="sm" className="aw-world__toggle" aria-expanded={mapOpen} onClick={toggleMap}>{mapOpen ? 'Hide map' : 'Show map'}</Button>
        </div>
        {deploySiteId && deployState.error ? <ErrorNote error={deployState.error} onRetry={refreshDeploys} /> : null}
        {mapOpen ? (
          <div className="aw-project__world">
            <ProjectMap
              project={project}
              sites={sites}
              tickets={mapTickets}
              deploys={deploys}
              initialStation={focusStation}
              onAction={handleMapAction}
            />
          </div>
        ) : (
          <PipelineStrip
            project={project}
            sites={sites}
            tickets={mapTickets}
            deploys={deploys}
            onSelectStation={openMapAt}
          />
        )}
      </section>
      <section className="aw-project__section"><Brief project={project} refresh={refresh} setTab={setTab} /></section>
    </>
  );
}

/**
 * Capy-inspired "Only what needs you" Captain Digest + 1-line steer:
 * surfaces the exact decisions waiting on an operator, lets them steer in one
 * line ("approve #12", "remember: ...", "run watchmen", or a new change), and
 * keeps every tag unclipped inside its own bordered card.
 */
function CaptainDigest({ project, needs, movingCount, rulesCount, refresh, setTab }) {
  const { api, openTicket, setModal } = useAdmin();
  const [command, setCommand] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [err, setErr] = useState(null);

  const runSteer = async text => {
    const clean = text.trim();
    if (!clean || busy) return;
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const out = await api('POST', `${pathFor(project)}/steer`, { command: clean });
      setCommand('');
      setNotice(out?.summary || 'Done.');
      void refresh();
    } catch (error) {
      setErr(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const submit = event => {
    event.preventDefault();
    void runSteer(command);
  };

  return (
    <div className="aw-captain">
      <div className="aw-captain__head">
        <div className="aw-captain__title">
          <h3>Needs you</h3>
          <Tag tone={needs.length ? 'warn' : 'ok'}>
            {needs.length ? `${needs.length} waiting` : 'All clear'}
          </Tag>
          {movingCount ? <Tag tone="info">{movingCount} in progress</Tag> : null}
          {rulesCount ? <Tag>{rulesCount} house rule{rulesCount === 1 ? '' : 's'}</Tag> : null}
        </div>
        <div className="aw-captain__actions">
          <Button size="sm" onClick={() => setModal({ kind: 'task', projectId: project.id })}>Add work</Button>
          <Button size="sm" kind="ghost" onClick={() => setTab('Work')}>All work →</Button>
        </div>
      </div>

      {needs.length ? (
        <ul className="aw-captain__rows">
          {needs.slice(0, 5).map(ticket => (
            <li key={ticket.id} className="aw-captain__row">
              <button type="button" className="aw-captain__link" onClick={() => openTicket(ticket.id)}>
                <span className="aw-mono aw-muted">#{ticket.id}</span>
                <span className="aw-captain__rowtitle">{ticket.title}</span>
              </button>
              <div className="aw-captain__meta">
                <StatusPill status={ticket.status} />
                {ticket.proposed ? <Tag tone="warn">Proposed</Tag> : null}
                {ticket.proposalSource ? <Tag>{ticket.proposalSource}</Tag> : null}
                <span className="aw-muted aw-captain__age">{ago(ticket.updated_at ?? ticket.created_at)}</span>
                {ticket.status === 'new' || ticket.proposed ? (
                  <Button size="sm" disabled={busy} onClick={() => void runSteer(`approve #${ticket.id}`)}>
                    Approve
                  </Button>
                ) : (
                  <Button size="sm" onClick={() => openTicket(ticket.id)}>
                    Review
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="aw-captain__calm">
          Nothing waiting on a decision. Use the 1-line steer bar below to file work, save a permanent House Rule, or run Watchmen.
        </p>
      )}

      <form className="aw-captain__steer" onSubmit={submit}>
        <input
          type="text"
          aria-label="Steer project in one line"
          placeholder="Steer in one line: approve #12 · remember: never touch pricing · run watchmen · or describe a fix"
          value={command}
          disabled={busy}
          onChange={e => setCommand(e.target.value)}
        />
        {/* Not a primary: the page header's "Add work" is this view's one primary (P2/B1). */}
        <Button type="submit" busy={busy} disabled={!command.trim()}>
          Send
        </Button>
      </form>
      {notice ? <p className="aw-captain__notice" role="status">{notice}</p> : null}
      {err ? <p className="aw-captain__err" role="alert">{err}</p> : null}
    </div>
  );
}

/** Why the save button is dim: busy, or the two required fields not both filled. */
const briefSaveDisabledReason = (state, payload) => state.busy
  ? 'Saving brief…'
  : !payload
    ? 'Fill in both "What it is" and "What done looks like" to save.'
    : undefined;

/** The editing form: both required fields, plus the kind-specific context field. */
function BriefForm({ project, draft, setDraft, state, payload, saveDisabledReason, onSave, onCancel }) {
  return (
    <form onSubmit={onSave} className="aw-project__form">
      <Field label="What it is"><textarea aria-label="What it is" required rows={3} maxLength={1200} value={draft.what ?? ''} onChange={event => setDraft({ ...draft, what: event.target.value })} /></Field>
      <Field label="What done looks like"><textarea aria-label="What done looks like" required rows={3} maxLength={1200} value={draft.goal ?? ''} onChange={event => setDraft({ ...draft, goal: event.target.value })} /></Field>
      {project.kind === 'new'
        ? <Field label="Done by hand today" hint="Optional"><textarea rows={2} maxLength={1200} value={draft.manual ?? ''} onChange={event => setDraft({ ...draft, manual: event.target.value })} /></Field>
        : <Field label="Where the code lives" hint="Context only; connect the actual repository in Setup."><textarea rows={2} maxLength={1200} value={draft.where ?? ''} onChange={event => setDraft({ ...draft, where: event.target.value })} /></Field>}
      <div className="aw-project__actions">
        <Button disabled={state.busy} onClick={onCancel}>Cancel</Button>
        <Button type="submit" disabled={state.busy || !payload} title={saveDisabledReason}>
          {state.busy ? 'Saving…' : 'Save brief'}
        </Button>
      </div>
    </form>
  );
}

/** The saved brief, read-only. */
function BriefDisplay({ saved }) {
  const notWritten = <span className="aw-muted">Not written yet</span>;
  return (
    <dl className="aw-project__brief">
      <dt>What it is</dt><dd>{saved?.what || notWritten}</dd>
      <dt>What done looks like</dt><dd>{saved?.goal || notWritten}</dd>
      {saved?.where ? <><dt>Code context</dt><dd>{saved.where}</dd></> : null}
      {saved?.manual ? <><dt>Done by hand today</dt><dd>{saved.manual}</dd></> : null}
    </dl>
  );
}

function Brief({ project, refresh, setTab }) {
  const { api } = useAdmin();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(project.brief ?? { what: '', goal: '' });
  const [saved, setSaved] = useState(project.brief);
  const [state, write] = useWrite();
  useEffect(() => { setSaved(project.brief); if (!editing) setDraft(project.brief ?? { what: '', goal: '' }); }, [project.brief]);
  const payload = briefPayload(draft, project.kind);
  const save = event => {
    event.preventDefault();
    if (!payload) return;
    void write(async () => {
      const result = await api('PATCH', pathFor(project), { brief: payload });
      setSaved(result.project?.brief ?? payload);
      setEditing(false);
      // Persistence succeeded even if a later inventory refresh fails.
      void refresh();
    }, 'Brief saved.');
  };

  return (
    <>
      <div className="aw-row-h">
        <h3>Project brief</h3>
        <span className="aw-toolbar__fill" />
        {!editing && !project.solutions?.length ? <Button size="sm" onClick={() => setTab('Setup')}>Add kind of work</Button> : null}
        {!editing ? <Button size="sm" onClick={() => { setDraft(saved ?? { what: '', goal: '' }); setEditing(true); }}>Edit</Button> : null}
      </div>
      {editing ? (
        <BriefForm
          project={project} draft={draft} setDraft={setDraft} state={state} payload={payload}
          saveDisabledReason={briefSaveDisabledReason(state, payload)} onSave={save} onCancel={() => setEditing(false)}
        />
      ) : (
        <BriefDisplay saved={saved} />
      )}
      <Feedback state={state} />
    </>
  );
}

function Topology({ project, local, git }) {
  const topology = projectTopology(project, local, git);
  return (
    <ol className="aw-project__topology" aria-label="Development to deployment">
      <li>
        <Icon name="folder" />
        <div>
          <strong>Local checkout</strong>
          <span>{topology.local}</span>
        </div>
      </li>
      <li>
        <Icon name="branch" />
        <div>
          <strong>Repository & ref</strong>
          {topology.repoUrl
            ? <a href={topology.repoUrl} target="_blank" rel="noreferrer">{topology.repoUrl}</a>
            : <span>{project.repo ? 'Repository configured; open it with your Git client.' : 'No repository linked'}</span>}
          <span className="aw-mono">{topology.branch}</span>
          {git?.remotes?.length ? <span>Remotes: {git.remotes.map(remote => remote.name).join(', ')}</span> : null}
        </div>
      </li>
      <li>
        <Icon name="globe" />
        <div>
          <strong>Preview & production</strong>
          {topology.sites.length ? topology.sites.map(site => (
            <div className="aw-project__destination" key={site.id}>
              <span>{site.name || project.name} · {site.state || 'State unknown'}</span>
              <span>
                {site.previewUrl ? <a href={site.previewUrl} target="_blank" rel="noreferrer">Preview</a> : 'No preview address'}
                {' · '}
                {site.productionUrl ? <a href={site.productionUrl} target="_blank" rel="noreferrer">Production</a> : 'No production address'}
              </span>
              <span>{site.deployment}</span>
            </div>
          )) : <span>No hosted destinations yet</span>}
        </div>
      </li>
    </ol>
  );
}

/** The product the project already carries: its own default, or the viewer's product record. */
const embeddedProduct = (project, identityProject) => {
  const raw = project.product ?? identityProject?.product;
  if (!raw) return null;
  const product = normalizeProduct({ ...raw, projectIds: raw.projectIds ?? [project.id] });
  return product.projectIds.length ? product : { ...product, projectIds: [project.id] };
};

/** Who is looking: an admin's role is stated, and advanced follows identity or the user. */
const factoryViewer = (data, adminViewer) => ({
  ...(data.user ?? {}),
  role: adminViewer ? 'admin' : data.user?.role,
  advanced: Boolean(data.identity?.advanced ?? data.user?.advanced),
});

/** The workspace-level viewer: any super-admin or admin. */
const isAdminViewer = (data) => data.access?.superAdmin === true || data.user?.role === 'admin';

/** Products are listed only when the project carries none and the viewer could switch one in. */
const shouldListProducts = (embedded, adminViewer) => Boolean(!embedded && adminViewer);

/** The control exists only while the product is the project's own default and the viewer may switch it. */
const canShowFactoryControl = (product, project, viewer) => Boolean(product && product.isDefault !== false && canSwitchFactory(product, project, viewer));

/** Loading and error states for the factory control, before the product is known. */
function FactoryPending({ products, onRetry }) {
  if (products.loading) {
    return (
      <section className="aw-project__section" id="project-factory">
        <h3>Factory mode</h3>
        <Skeleton variant="rows" rows={1} />
      </section>
    );
  }
  return (
    <section className="aw-project__section" id="project-factory">
      <h3>Factory mode</h3>
      <ErrorNote error={products.error} onRetry={onRetry} />
    </section>
  );
}

/**
 * Factory mode for a project's default product. A named product is switched
 * from Clients → Products instead; here the control exists only when the
 * product is still the project's own default and the viewer may switch it
 * (admin, or its advanced owner).
 */
function ProductFactory({ project, refresh }) {
  const { api, data } = useAdmin();
  const identityProject = useMemo(
    () => (data.identity?.projects ?? []).find((item) => String(item.id) === String(project.id)) ?? null,
    [data.identity?.projects, project.id],
  );
  const embedded = useMemo(() => embeddedProduct(project, identityProject), [project, identityProject]);
  const adminViewer = isAdminViewer(data);
  const [products, refreshProducts] = useProducts(0, shouldListProducts(embedded, adminViewer));
  const [state, write] = useWrite();
  const product = embedded ?? productForProject(products.products, project.id);
  const viewer = useMemo(() => factoryViewer(data, adminViewer), [adminViewer, data.identity?.advanced, data.user]);
  if (!embedded && (products.loading || products.error)) return <FactoryPending products={products} onRetry={refreshProducts} />;
  if (!canShowFactoryControl(product, project, viewer)) return null;
  const save = (factoryEnabled) => {
    if (state.busy || factoryEnabled === Boolean(product.factoryEnabled)) return;
    void write(async () => {
      await api('PATCH', `/admin/products/${encodeURIComponent(product.id)}`, { factoryEnabled });
      await Promise.all([refreshProducts(), refresh()]);
    }, factoryEnabled ? 'Factory mode on for this project.' : 'Factory mode off for this project.');
  };
  return (
    <section className="aw-project__section" id="project-factory">
      <h3>Factory mode</h3>
      <p className="aw-muted">This project has its own default product. The switch applies to that product; named products are managed from Clients → Products.</p>
      <Field label="Software Factory" hint="On shows the Software Factory in the client portal for this project. Off returns it to the regular portal.">
        <label className="aw-check">
          <input type="checkbox" checked={Boolean(product.factoryEnabled)} disabled={state.busy} onChange={(event) => save(event.target.checked)} />
          <span>{product.factoryEnabled ? 'On — Software Factory visible in the portal' : 'Off — regular client portal'}</span>
        </label>
      </Field>
      <Feedback state={state} />
    </section>
  );
}

/** Everything that makes the project work: kinds of work, owner, code, hosting, secrets. */
function Setup({ project, refresh, host }) {
  return (
    <>
      <ProjectOnboarding project={project} refresh={refresh} />
      <section className="aw-project__section"><ProjectSolutions project={project} /></section>
      <ProductFactory project={project} refresh={refresh} />
      <Guardrails project={project} refresh={refresh} />
      <WatchmenDigest project={project} refresh={refresh} />
      <People project={project} refresh={refresh} />
      <Code project={project} refresh={refresh} />
      <Hosting project={project} refresh={refresh} />
      <Resources project={project} refresh={refresh} host={host} />
      <Secrets project={project} />
    </>
  );
}

/** One protected area as editable text: a plain path, or "path — note". */
const areaLine = (area) => (typeof area === 'string' ? area : [area?.path, area?.note].filter(Boolean).join(' — '));

/** Non-empty trimmed lines of a textarea. */
const nonEmptyLines = (text) => text.split('\n').map(line => line.trim()).filter(Boolean);

/** One textarea line back into a protected area: "path — note" or a bare path. */
const protectedAreaOf = (line) => {
  const [path, ...rest] = line.split(' — ');
  const note = rest.join(' — ').trim();
  return note ? { path: path.trim(), note } : path.trim();
};

/** The cap as cents: null when blank. */
const parseCapCents = (cap) => (cap.trim() === '' ? null : Math.round(Number(cap) * 100));

/** A usable cap: blank, or at least a dollar. */
const validCapCents = (capCents) => capCents === null || (Number.isFinite(capCents) && capCents >= 100);

/** The spend meter's tone bucket. */
const meterTone = (pct) => (pct >= 100 ? ' aw-guardrails-meter__fill--full' : pct >= 80 ? ' aw-guardrails-meter__fill--high' : pct >= 50 ? ' aw-guardrails-meter__fill--half' : '');

/** How much of the cap is used, when a valid cap exists. */
const spentPercent = (capValid, capCents, spent) => (capValid && capCents ? Math.min(100, Math.round((spent / capCents) * 100)) : null);

/** The cap field's hint: what is spent, out of what limit. */
const capHint = (spent, capCents) => `Spent this month: ${money(spent)}${capCents ? ` of ${money(capCents)}` : ''}. The fleet warns at 50% and 80% of the cap, and stops queueing new runs at 100%. Blank means no limit.`;

/** The spend meter, only when a cap is set. */
function GuardrailsMeter({ pct }) {
  if (pct == null) return null;
  return (
    <div className="aw-guardrails-meter" role="img" aria-label={`${pct}% of the monthly spend cap used`}>
      <span className={`aw-guardrails-meter__fill${meterTone(pct)}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

/**
 * Factory guardrails: the monthly spend cap, the house rules and the frozen
 * corners every run on this project obeys. One save writes all three.
 */
function Guardrails({ project, refresh }) {
  const { api } = useAdmin();
  const [state, write] = useWrite();
  const [cap, setCap] = useState(project.monthlyBudgetCents == null ? '' : String(project.monthlyBudgetCents / 100));
  const [rules, setRules] = useState((Array.isArray(project.houseRules) ? project.houseRules : []).join('\n'));
  const [areas, setAreas] = useState((Array.isArray(project.protectedAreas) ? project.protectedAreas : []).map(areaLine).join('\n'));
  const [slack, setSlack] = useState(project.slackChannelId ?? '');
  const spent = project.monthlySpentCents ?? 0;
  const capCents = parseCapCents(cap);
  const capValid = validCapCents(capCents);
  const pct = spentPercent(capValid, capCents, spent);
  const save = () => {
    if (!capValid) return;
    void write(async () => {
      await api('PATCH', pathFor(project), {
        houseRules: nonEmptyLines(rules),
        protectedAreas: nonEmptyLines(areas).map(protectedAreaOf),
        monthlyBudgetCents: capCents,
        slackChannelId: slack.trim() || null,
      });
      void refresh();
    }, 'Guardrails saved.');
  };
  return (
    <section className="aw-project__section" id="project-guardrails">
      <h3>Factory guardrails</h3>
      <div className="aw-project__form">
        <Field
          label="Monthly spend cap (USD)"
          hint={capHint(spent, capCents)}
          error={capValid ? null : 'Enter the cap in USD, 1.00 or more — or leave it blank.'}
        >
          <input inputMode="decimal" value={cap} placeholder="no limit" onChange={e => setCap(e.target.value)} />
        </Field>
        <GuardrailsMeter pct={pct} />
        <Field label="House rules" hint="One plain-English rule per line. Every run on this project reads them first.">
          <textarea rows={4} value={rules} placeholder="Never change wholesale discount tiers without Owner approval" onChange={e => setRules(e.target.value)} />
        </Field>
        <Field label="Protected areas (“Frozen Corners”)" hint="One per line: a path, optionally followed by “ — note”. Runs never touch these without the noted review.">
          <textarea rows={4} value={areas} placeholder="src/checkout — Requires senior review" onChange={e => setAreas(e.target.value)} />
        </Field>
        <Field label="Slack channel ID" hint="Optional. Extracted proposals and run notices post to this channel (e.g. C01234567). Blank means no Slack posting.">
          <input value={slack} maxLength={64} placeholder="C01234567" onChange={e => setSlack(e.target.value)} />
        </Field>
      </div>
      <div className="aw-project__actions">
        <Button size="sm" busy={state.busy} disabled={!capValid} disabledReason="Enter the cap in USD, 1.00 or more — or leave it blank." onClick={save}>
          Save guardrails
        </Button>
      </div>
      <Feedback state={state} />
    </section>
  );
}

const firstNumber = (obj, keys) => {
  for (const key of keys) {
    const value = obj?.[key];
    if (Number.isFinite(value)) return value;
  }
  return null;
};

/** One concise line out of a watchmen run result, whatever shape the worker returns. */
const watchmenRunText = result => {
  if (!result) return 'Watchmen ran — nothing to report yet.';
  const areas = firstNumber(result, ['areas', 'areasChecked', 'checkedAreas', 'checked']);
  const fixes = firstNumber(result, ['proposalsCreated', 'proposals_created', 'proposals', 'proposed', 'fixes']);
  const parts = [];
  if (areas != null) parts.push(`Checked ${areas} area${areas === 1 ? '' : 's'}`);
  if (fixes != null) parts.push(`${fixes} proposed fix${fixes === 1 ? '' : 'es'} created`);
  if (typeof result.summary === 'string' && result.summary.trim()) parts.push(result.summary.trim());
  return parts.length ? parts.join(' · ') : 'Watchmen run finished.';
};

/** The standing-check pill's text: areas covered, cap applied. */
const watchmenPillText = ({ enabled, activeAreas, capValid, capNumber }) => (enabled
  ? `Daily check · ${activeAreas.length ? activeAreas.join(', ') : 'No areas'} · Cap ${capValid ? capNumber : 3}/day`
  : 'Watchmen paused');

/** The digest's own words: whichever text field the worker filled. */
const digestTextOf = (digest) => [digest.summary, digest.text, digest.markdown].find(value => typeof value === 'string' && value.trim()) ?? null;

/** String highlight lines only. */
const digestLinesOf = (digest) => (Array.isArray(digest.highlights) ? digest.highlights.filter(line => typeof line === 'string') : []);

/** Which Watchmen areas are switched on. */
const activeAreasOf = ({ reliability, conversion, operations }) => [
  reliability ? 'Reliability' : null,
  conversion ? 'Conversion' : null,
  operations ? 'Operations' : null,
].filter(Boolean);

/** A valid daily proposal cap: a whole number from 1 to 10. */
const validProposalCap = (capNumber) => Number.isInteger(capNumber) && capNumber >= 1 && capNumber <= 10;

/** The state pills above the form: what is on, when it runs, where notices go. */
function CadencePills({ enabled, activeAreas, capValid, capNumber, runWhen, slackChannelId, digestEnabled }) {
  return (
    <div className="aw-cadence" aria-label="Automation cadence">
      <span className={`aw-cadence__pill${enabled ? ' is-on' : ''}`}>
        {watchmenPillText({ enabled, activeAreas, capValid, capNumber })}
      </span>
      {runWhen.trim() ? <span className="aw-cadence__pill">Only when: {runWhen.trim()}</span> : null}
      {slackChannelId ? <span className="aw-cadence__pill">Slack 5m burst grouping on</span> : null}
      <span className={`aw-cadence__pill${digestEnabled ? ' is-on' : ''}`}>
        {digestEnabled ? 'Friday digest active' : 'Friday digest off'}
      </span>
    </div>
  );
}

/** The whole Watchmen & digest settings form. */
function WatchmenForm({ enabled, reliability, conversion, operations, runWhen, cap, capValid, digestEnabled, lastDigestWeek, setEnabled, setReliability, setConversion, setOperations, setRunWhen, setCap, setDigestEnabled }) {
  return (
    <div className="aw-project__form">
      <Field label="Standing Watchmen" hint="Scheduled checks that spot broken links, drop-offs and errors, then propose small fixes for your approval.">
        <label className="aw-check">
          <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
          <span>Enable standing Watchmen</span>
        </label>
      </Field>
      <Field label="Watchmen areas" hint="Which checks run when the Watchmen are on.">
        <label className="aw-check">
          <input type="checkbox" checked={reliability} onChange={e => setReliability(e.target.checked)} />
          <span>Reliability — broken links and errors</span>
        </label>
        <label className="aw-check">
          <input type="checkbox" checked={conversion} onChange={e => setConversion(e.target.checked)} />
          <span>Conversion — journey drop-offs</span>
        </label>
        <label className="aw-check">
          <input type="checkbox" checked={operations} onChange={e => setOperations(e.target.checked)} />
          <span>Operations — deploy and spend health</span>
        </label>
      </Field>
      <Field
        label="Only act when… (optional)"
        hint="Plain-English filter for Watchmen and bound Slack channels. Leave blank to review every finding."
      >
        <input
          maxLength={300}
          value={runWhen}
          placeholder="e.g. only live outages, checkout bugs, or broken forms"
          onChange={e => setRunWhen(e.target.value)}
        />
      </Field>
      <Field
        label="Daily proposal cap"
        hint="At most this many proposed fixes a day, each capped with a Work Packet. 1–10."
        error={capValid ? null : 'Enter a whole number from 1 to 10.'}
      >
        <input inputMode="numeric" value={cap} onChange={e => setCap(e.target.value)} />
      </Field>
      <Field label="Friday executive digest" hint="A plain-English progress summary every Friday.">
        <label className="aw-check">
          <input type="checkbox" checked={digestEnabled} onChange={e => setDigestEnabled(e.target.checked)} />
          <span>Send the Friday executive digest</span>
        </label>
      </Field>
      {lastDigestWeek ? <p className="aw-muted"><Tag>Last digest: {lastDigestWeek}</Tag></p> : null}
    </div>
  );
}

/** The digest the worker produced, as a definition list. */
function DigestPreview({ digest }) {
  if (!digest) return null;
  const digestText = digestTextOf(digest);
  const digestLines = digestLinesOf(digest);
  return (
    <dl className="aw-project__brief" aria-label="This week's digest preview">
      {digest.week ? (<><dt>Week</dt><dd>{digest.week}</dd></>) : null}
      <dt>Digest</dt>
      <dd>{digestText ?? 'Digest ready for this week.'}</dd>
      {digestLines.length ? (<><dt>Highlights</dt><dd>{digestLines.join('\n')}</dd></>) : null}
    </dl>
  );
}

/**
 * Watchmen & the Friday digest: standing checks that propose small, capped
 * fixes for approval, plus the weekly plain-English summary. One save writes
 * both; run, preview and send act immediately — all inline, no dialogs.
 */
function WatchmenDigest({ project, refresh }) {
  const { api, ask } = useAdmin();
  const [state, write] = useWrite();
  const config = project.watchmen ?? {};
  const [enabled, setEnabled] = useState(Boolean(config.enabled));
  const [reliability, setReliability] = useState(config.reliability !== false);
  const [conversion, setConversion] = useState(config.conversion !== false);
  const [operations, setOperations] = useState(config.operations !== false);
  const [cap, setCap] = useState(String(config.dailyProposalCap ?? config.dailyCap ?? 3));
  const [runWhen, setRunWhen] = useState(String(config.runWhen ?? ''));
  const [digestEnabled, setDigestEnabled] = useState(Boolean(project.digestEnabled));
  const [runNote, setRunNote] = useState(null);
  const [digest, setDigest] = useState(null);
  const capNumber = cap.trim() === '' ? NaN : Number(cap);
  const capValid = validProposalCap(capNumber);
  const activeAreas = activeAreasOf({ reliability, conversion, operations });
  const save = () => {
    if (!capValid) return;
    void write(async () => {
      await api('PATCH', pathFor(project), {
        watchmen: { enabled, reliability, conversion, operations, dailyProposalCap: capNumber, runWhen: runWhen.trim() },
        digestEnabled,
      });
      void refresh();
    }, 'Watchmen & digest saved.');
  };
  const runNow = () => void write(async () => {
    const result = await api('POST', `${pathFor(project)}/watchmen/run`);
    setRunNote(watchmenRunText(result?.result ?? null));
    void refresh();
  });
  const previewDigest = () => void write(async () => {
    const result = await api('GET', `${pathFor(project)}/digest`);
    setDigest(result?.digest ?? null);
  });
  const sendDigest = () => ask({
    title: `Send this week's digest for ${project.name} now?`,
    text: 'The Friday executive digest goes to its recipients immediately, outside the usual Friday cadence.',
    confirm: 'Send digest',
    run: () => write(async () => {
      await api('POST', `${pathFor(project)}/digest/send`, {});
      void refresh();
    }, 'Digest sent.'),
  });
  return (
    <section className="aw-project__section" id="project-watchmen">
      <h3>Watchmen &amp; weekly digest</h3>
      <CadencePills
        enabled={enabled} activeAreas={activeAreas} capValid={capValid} capNumber={capNumber}
        runWhen={runWhen} slackChannelId={project.slackChannelId} digestEnabled={digestEnabled}
      />
      <WatchmenForm
        enabled={enabled} reliability={reliability} conversion={conversion} operations={operations}
        runWhen={runWhen} cap={cap} capValid={capValid} digestEnabled={digestEnabled} lastDigestWeek={project.lastDigestWeek}
        setEnabled={setEnabled} setReliability={setReliability} setConversion={setConversion} setOperations={setOperations}
        setRunWhen={setRunWhen} setCap={setCap} setDigestEnabled={setDigestEnabled}
      />
      <div className="aw-project__actions">
        <Button size="sm" busy={state.busy} disabled={!capValid} disabledReason="Enter a whole number from 1 to 10." onClick={save}>
          Save Watchmen &amp; digest
        </Button>
        <Button size="sm" busy={state.busy} onClick={runNow}>Run watchmen now</Button>
        <Button size="sm" busy={state.busy} onClick={previewDigest}>Preview weekly digest</Button>
        <Button size="sm" busy={state.busy} onClick={sendDigest}>Send digest now</Button>
      </div>
      {runNote ? <p className="aw-project__success" role="status">{runNote}</p> : null}
      <DigestPreview digest={digest} />
      <Feedback state={state} />
    </section>
  );
}

/** The repo line when linked: the address, and whose GitHub carries it. */
function ConnectedRepoLine({ project, repo, href }) {
  return (
    <p>
      {href ? <a href={href} target="_blank" rel="noreferrer">{repo.host}/{repo.slug}</a> : `${repo.host}/${repo.slug}`}
      {project.githubAccount
        ? <span className="aw-muted"> · through @{project.githubAccount}’s GitHub</span>
        : repo.host === 'github.com' ? <span className="aw-muted"> · the owner has not connected GitHub yet, so fleet runs reach it with a node’s own Git access</span> : null}
    </p>
  );
}

/** The repo line when nothing is linked yet, or only a URL is recorded. */
function UnlinkedRepoLine({ project, href }) {
  return (
    <p className="aw-muted">
      {href
        ? <a href={href} target="_blank" rel="noreferrer">{href}</a>
        : project.repo
          ? 'Repository configured for Git access.'
          : 'No repository yet — the project owner connects GitHub on the portal’s Connections page, and the repository shows here.'}
    </p>
  );
}

/** Repo status notes the server adds under the repo line. */
function RepoStatusNotes({ project }) {
  return (
    <>
      {project.repo_error ? <p role="alert" className="aw-project__error">{project.repo_error}</p> : null}
      {project.repoStatus?.label ? <p className="aw-muted">{project.repoStatus.label}</p> : null}
    </>
  );
}

/** Create the repository, through GitHub when that installation exists. */
function CreateRepoActions({ project, api, state, mutate }) {
  if (project.repo) return null;
  return (
    <div className="aw-project__actions">
      <Button size="sm" disabled={state.busy} onClick={() => mutate(() => api('POST', `${pathFor(project)}/repo/create`, {}), 'Repository creation requested.')}>Create repository</Button>
      {project.githubInstallationId ? (
        <Button size="sm" disabled={state.busy} onClick={() => mutate(() => api('POST', `${pathFor(project)}/repo/github`, {}), 'GitHub repository creation requested.')}>
          Create in @{project.githubAccount || 'connected GitHub'}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The code: the repository the work happens in, reached through the project
 * owner's own GitHub — the GitHub App installation, never a pasted token or a
 * typed repo name (rule 3). The repo-URL editor stays, folded behind More.
 */
function Code({ project, refresh }) {
  const { api, setModal } = useAdmin();
  const [state, write] = useWrite();
  const repo = repoRef(project.repo);
  const href = resourceUrl(project.repo);
  const mutate = (operation, message) => void write(async () => { await operation(); void refresh(); }, message);
  return (
    <section className="aw-project__section" id="project-repo">
      <h3>Code</h3>
      {repo ? <ConnectedRepoLine project={project} repo={repo} href={href} /> : <UnlinkedRepoLine project={project} href={href} />}
      <RepoStatusNotes project={project} />
      <CreateRepoActions project={project} api={api} state={state} mutate={mutate} />
      <details>
        <summary>More</summary>
        <p className="aw-muted">Link an existing repository by its URL, or change the one above.</p>
        <div className="aw-project__actions">
          <Button size="sm" onClick={() => setModal({ kind: 'custom', render: close => <RepoModal project={project} onClose={() => { close(); void refresh(); }} /> })}>
            {project.repo ? 'Change repository' : 'Link repository'}
          </Button>
        </div>
      </details>
      <Feedback state={state} />
    </section>
  );
}

/** Every hosted site for the history list: the array when present, else the legacy single site. */
const sitesListed = (project) => project.sites ?? (project.site ? [project.site] : []);

/** Local checkout through the native host: git status and the connect controls. */
function LocalCheckoutNative({ project, host, localState, refreshLocal }) {
  const topology = localState.value;
  return (
    <ResourceState state={localState} refresh={refreshLocal} rows={2}>
      {topology?.gitError ? (
        <div className="aw-project__error-bar" role="alert">
          <span>Git inspection failed: {errorText(topology.gitError)}</span>
          <Button size="sm" onClick={refreshLocal}>Retry</Button>
        </div>
      ) : null}
      <LocalDevelopment project={project} local={topology?.local} host={host} refresh={refreshLocal} />
    </ResourceState>
  );
}

/** The browser fallback: what this view can still do without local files. */
function LocalCheckoutHandoff({ project, refresh, setModal }) {
  return (
    <div className="aw-project__handoff">
      <p>This browser cannot access your local files. Open this project in PTech Admin to connect a checkout, edit files and continue a development conversation.</p>
      <p className="aw-muted">Repository links, work, recorded agent evidence and hosted deployments remain available here.</p>
      <div className="aw-project__actions">
        {resourceUrl(project.repo)
          ? <a className="aw-btn aw-btn--sm" href={resourceUrl(project.repo)} target="_blank" rel="noreferrer">Open repository ↗</a>
          : <Button size="sm" onClick={() => setModal({ kind: 'custom', render: close => <RepoModal project={project} onClose={() => { close(); void refresh(); }} /> })}>Link a repository</Button>}
      </div>
    </div>
  );
}

function Resources({ project, refresh, host }) {
  const { api, setModal } = useAdmin();
  const [state, write] = useWrite();
  const native = typeof host?.projectLocalInfo === 'function';
  const loadLocal = useCallback(async () => {
    if (!native) return null;
    const local = await host.projectLocalInfo({ projectId: project.id });
    let git = null, gitError = null;
    if (host.projectGitInfo && (local.found ?? local.exists)) {
      try { git = await host.projectGitInfo({ projectId: project.id }); } catch (error) { gitError = error; }
    }
    return { local, git, gitError };
  }, [host, native, project.id]);
  const [localState, refreshLocal] = useProjectResource(loadLocal);
  const topology = localState.value;
  const mutate = (operation, message) => void write(async () => { await operation(); void refresh(); }, message);
  return (
    <>
      <section className="aw-project__section">
        <h3>Development to deployment</h3>
        <Topology project={project} local={topology?.local} git={topology?.git} />
      </section>
      <section className="aw-project__section" id="project-local">
        <h3>Local checkout</h3>
        {native
          ? <LocalCheckoutNative project={project} host={host} localState={localState} refreshLocal={refreshLocal} />
          : <LocalCheckoutHandoff project={project} refresh={refresh} setModal={setModal} />}
      </section>
      <section className="aw-project__section" id="project-sites">
        <div className="aw-row-h">
          <h3>Hosted destinations</h3>
          <span className="aw-toolbar__fill" />
          <Button size="sm" disabled={state.busy} onClick={() => mutate(() => api('POST', `${pathFor(project)}/site`, {}), 'Hosting setup requested.')}>
            {project.sites?.length ? 'Add a site' : 'Set up hosting'}
          </Button>
        </div>
        <p className="aw-muted">Rebuild changes preview only. Publishing replaces the live site with preview; the publish action asks you to confirm the destination.</p>
        <SitePanel project={project} />
        {sitesListed(project).map(site => (
          <DeployHistory key={site.id} project={project} site={site} refresh={refresh} />
        ))}
      </section>
    </>
  );
}

/** A checkout this device already knows about. */
const hasLocalCheckout = (local) => Boolean(local?.found ?? local?.exists);

/** A clone is starting or still running. */
const isCloning = (operationId, operation) => Boolean(operationId && (!operation || operation.status === 'running'));

/** This host can clone the repository and watch the operation. */
const canCloneRepo = (project, host) => Boolean(project.repo && host.projectCloneLocal && host.projectLocalOperation);

/** The existing-folder form can submit. */
const canConfigureExisting = (path, host) => Boolean(path.trim() && host.projectConfigureLocal);

/** The clone form can submit. */
const canCloneInto = (parentPath, host, cloning) => Boolean(parentPath.trim() && host.projectCloneLocal && !cloning);

/** Poll a local operation (a clone) until it finishes or fails. */
function useLocalOperation({ operationId, host, refresh }) {
  const [operation, setOperation] = useState(null);
  useEffect(() => {
    if (!operationId || !host.projectLocalOperation) return;
    let alive = true, timer;
    const poll = async () => {
      try {
        const next = await host.projectLocalOperation({ operationId });
        if (!alive) return;
        setOperation(next);
        if (next.status === 'running') timer = setTimeout(poll, 1200);
        else if (next.status === 'succeeded') void refresh();
      } catch (error) { if (alive) setOperation({ status: 'failed', error: errorText(error) }); }
    };
    void poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [operationId, host, refresh]);
  return [operation, setOperation];
}

/** The native folder chooser button, when this host can open one. */
function DirectoryPickerButton({ host, onPicked }) {
  if (!host.canPickDirectory) return null;
  return (
    <Button onClick={async () => {
      try {
        const picked = await host.pickDirectory();
        if (typeof picked === 'string' && picked) onPicked(picked);
      } catch { /* cancelled or unavailable */ }
    }}>Choose folder…</Button>
  );
}

/** Point the project at a folder that already exists on this device. */
function ConnectExistingForm({ host, state, cloning, path, onPath, baseRef, onBaseRef, verify, onVerify, onSubmit }) {
  return (
    <form onSubmit={onSubmit} className="aw-project__form">
      <Field label="Local folder" hint="An existing folder on this device. Connecting does not clone or overwrite it.">
        <div className="aw-pick">
          <input required value={path} onChange={event => onPath(event.target.value)} placeholder="/Users/you/Projects/site" />
          <DirectoryPickerButton host={host} onPicked={onPath} />
        </div>
      </Field>
      <div className="aw-project__fields">
        <Field label="Base ref" hint="Optional Git ref for review"><input value={baseRef} onChange={event => onBaseRef(event.target.value)} placeholder="main" /></Field>
        <Field label="Verification command" hint="Saved for deliberate local execution"><input value={verify} onChange={event => onVerify(event.target.value)} placeholder="npm test" /></Field>
      </div>
      <div className="aw-project__actions">
        <Button type="submit" disabled={state.busy || !path.trim() || Boolean(cloning)} title={!path.trim() ? 'Enter a local folder path first.' : undefined}>
          {state.busy ? 'Connecting…' : 'Connect folder'}
        </Button>
      </div>
    </form>
  );
}

/** Clone the repository into a new folder; an existing destination is never overwritten. */
function ConnectCloneForm({ host, state, cloning, parentPath, onParentPath, directoryName, onDirectoryName, onSubmit }) {
  return (
    <form onSubmit={onSubmit} className="aw-project__form">
      <p className="aw-muted">Creates a new folder; an existing destination is never overwritten. Private repositories use the project’s authorized Git connection.</p>
      <Field label="Parent folder">
        <div className="aw-pick">
          <input required value={parentPath} onChange={event => onParentPath(event.target.value)} placeholder="/Users/you/Projects" />
          <DirectoryPickerButton host={host} onPicked={onParentPath} />
        </div>
      </Field>
      <Field label="New folder name"><input value={directoryName} onChange={event => onDirectoryName(event.target.value)} /></Field>
      <div className="aw-project__actions">
        <Button type="submit" disabled={state.busy || Boolean(cloning) || !parentPath.trim()} title={!parentPath.trim() ? 'Enter a parent folder path first.' : undefined}>
          {cloning ? 'Cloning…' : 'Clone repository'}
        </Button>
      </div>
    </form>
  );
}

/** The connect-mode control's two options, with their honest hints. */
const connectOptions = ({ connectExisting, connectClone, hasRepo }) => [
  { value: 'existing', label: 'Existing folder', disabled: !connectExisting, hint: !connectExisting ? 'Unavailable in this host' : undefined },
  { value: 'clone', label: 'Clone', disabled: !connectClone, hint: !hasRepo ? 'Link a repository before cloning' : !connectClone ? 'Cloning unavailable in this host' : undefined },
];

/** One line about the clone operation in flight. */
function OperationStatus({ operation }) {
  if (!operation) return null;
  const failed = operation.status === 'failed';
  return (
    <p className={failed ? 'aw-project__error' : 'aw-muted'} role={failed ? 'alert' : 'status'}>
      {failed
        ? `Clone failed: ${errorText(operation.error)}. Check the destination and Git connection, then retry.`
        : operation.status === 'succeeded'
          ? `Clone ready: ${operation.receipt?.path || 'checkout connected'}`
          : `Cloning: ${operation.phase || 'working'}`}
    </p>
  );
}

/** Continue or reveal the existing checkout, when this host can open it. */
function LocalSessionActions({ found, host, project, state, write }) {
  if (!found || !host.projectOpenLocal) return null;
  return (
    <div className="aw-project__actions aw-project__local-actions">
      <Button disabled={state.busy} onClick={() => void write(() => host.projectOpenLocal({ projectId: project.id, mode: 'session' }), 'Development conversation opened.')}>Continue locally</Button>
      <Button kind="ghost" disabled={state.busy} onClick={() => void write(() => host.projectOpenLocal({ projectId: project.id, mode: 'reveal' }))}>Show folder</Button>
    </div>
  );
}

/** File browsing and Git Graph, when this host provides them. */
function LocalTools({ found, host, project }) {
  return (
    <>
      {found && host.projectFiles ? <LocalFiles project={project} host={host} /> : null}
      {found && host.gitGraph ? <GitGraph project={project} host={host} /> : <p className="aw-muted">Git Graph is optional. Use your repository, local conversation or recorded work review without it.</p>}
    </>
  );
}

/** Once a checkout exists: offer changing it; otherwise offer connecting one. */
function ConnectSwitch({ found, changing, connectExisting, connectClone, onChangeStart, children }) {
  if (found && !changing) return <Button size="sm" kind="ghost" onClick={onChangeStart}>Change checkout</Button>;
  if (!connectExisting && !connectClone) return null;
  return children;
}

/**
 * One block, one choice: point at a folder that already exists, or clone the
 * repository. The parent owns the field values, so nothing typed is lost when
 * the mode switches.
 */
function ConnectCheckout({ project, host, refresh, write, state, changing, setChanging, connectExisting, connectClone, connectMode, setConnectMode, cloning, path, setPath, baseRef, setBaseRef, verify, setVerify, parentPath, setParentPath, directoryName, setDirectoryName, setOperation, setOperationId }) {
  const configure = event => {
    event.preventDefault();
    if (!canConfigureExisting(path, host)) return;
    void write(async () => {
      await host.projectConfigureLocal({ projectId: project.id, path: path.trim(), baseRef: baseRef.trim(), verify: verify.trim() });
      setChanging(false);
      void refresh();
    }, 'Local checkout connected.');
  };
  const clone = event => {
    event.preventDefault();
    if (!canCloneInto(parentPath, host, cloning)) return;
    void write(async () => {
      setOperation(null);
      const result = await host.projectCloneLocal({ projectId: project.id, parentPath: parentPath.trim(), directoryName: directoryName.trim() || undefined });
      setOperationId(result.operationId);
    });
  };
  return (
    <div className="aw-project__connect">
      <div className="aw-row-h">
        <h4>Connect a checkout</h4>
        <span className="aw-toolbar__fill" />
        <Segmented
          value={connectMode}
          onChange={setConnectMode}
          label="Connect a checkout"
          options={connectOptions({ connectExisting, connectClone, hasRepo: Boolean(project.repo) })}
        />
      </div>
      {connectMode === 'existing' ? (
        <ConnectExistingForm
          host={host} state={state} cloning={cloning}
          path={path} onPath={setPath} baseRef={baseRef} onBaseRef={setBaseRef} verify={verify} onVerify={setVerify}
          onSubmit={configure}
        />
      ) : (
        <ConnectCloneForm
          host={host} state={state} cloning={cloning}
          parentPath={parentPath} onParentPath={setParentPath} directoryName={directoryName} onDirectoryName={setDirectoryName}
          onSubmit={clone}
        />
      )}
    </div>
  );
}

function LocalDevelopment({ project, local, host, refresh }) {
  const [path, setPath] = useState(local?.path ?? '');
  const [baseRef, setBaseRef] = useState(local?.baseRef ?? '');
  const [verify, setVerify] = useState(local?.verify ?? '');
  const [parentPath, setParentPath] = useState('');
  const [directoryName, setDirectoryName] = useState(project.slug);
  const [operationId, setOperationId] = useState(null);
  const [state, write] = useWrite();
  const [changing, setChanging] = useState(false);
  const found = hasLocalCheckout(local);
  const [operation, setOperation] = useLocalOperation({ operationId, host, refresh });
  const cloning = isCloning(operationId, operation);
  const connectExisting = Boolean(host.projectConfigureLocal);
  const connectClone = canCloneRepo(project, host);
  const [connectMode, setConnectMode] = useState('existing');
  useEffect(() => { if (connectMode === 'clone' && !connectClone) setConnectMode('existing'); }, [connectMode, connectClone]);

  return (
    <>
      <LocalSessionActions found={found} host={host} project={project} state={state} write={write} />
      <ConnectSwitch found={found} changing={changing} connectExisting={connectExisting} connectClone={connectClone} onChangeStart={() => setChanging(true)}>
        <ConnectCheckout
          project={project} host={host} refresh={refresh} write={write} state={state}
          changing={changing} setChanging={setChanging}
          connectExisting={connectExisting} connectClone={connectClone} connectMode={connectMode} setConnectMode={setConnectMode}
          cloning={cloning}
          path={path} setPath={setPath} baseRef={baseRef} setBaseRef={setBaseRef} verify={verify} setVerify={setVerify}
          parentPath={parentPath} setParentPath={setParentPath} directoryName={directoryName} setDirectoryName={setDirectoryName}
          setOperation={setOperation} setOperationId={setOperationId}
        />
      </ConnectSwitch>
      <OperationStatus operation={operation} />
      <Feedback state={state} />
      <LocalTools found={found} host={host} project={project} />
    </>
  );
}

/** True when the folder listing has loaded and shows nothing. */
const folderIsEmpty = (state) => !state.loading && !state.value?.entries?.length;

/** The read file's contents, with its close control and truncation note. */
function FilePreview({ file, onClose }) {
  return (
    <div className="aw-project__file">
      <div className="aw-row-h">
        <strong className="aw-mono">{file.path}</strong>
        <span className="aw-toolbar__fill" />
        <Button size="sm" kind="ghost" onClick={onClose}>Close preview</Button>
      </div>
      <pre>{file.text}</pre>
      {file.truncated ? <p className="aw-muted">Showing lines {file.startLine}–{file.endLine}. Open locally to read the full file.</p> : null}
    </div>
  );
}

function LocalFiles({ project, host }) {
  const [path, setPath] = useState('');
  const [file, setFile] = useState(null);
  const readEpoch = useRef(0);
  useEffect(() => () => { readEpoch.current++; }, []);
  const navigate = nextPath => { readEpoch.current++; setPath(nextPath); setFile(null); };
  const load = useCallback(() => host.projectFiles({ projectId: project.id, action: 'list', path }), [host, project.id, path]);
  const [state, refresh] = useProjectResource(load);
  const [readState, write] = useWrite();
  return (
    <details>
      <summary>Browse checkout files</summary>
      <p className="aw-muted">Read-only file preview. Continue locally to edit with the project’s development conversation or your editor.</p>
      <div className="aw-project__actions">
        <Button size="sm" disabled={!path} title={!path ? 'Already at the checkout root.' : undefined} onClick={() => navigate(path.split('/').slice(0, -1).join('/'))}>Parent folder</Button>
        <code className="aw-mono">{path || '/'}</code>
        <Button size="sm" kind="ghost" onClick={refresh}>Refresh files</Button>
      </div>
      <ResourceState state={state} refresh={refresh} rows={3}>
        <ul className="aw-project__files">
          {(state.value?.entries ?? []).map(entry => (
            <li key={entry.path}>
              <button
                type="button"
                disabled={readState.busy}
                onClick={() => {
                  if (entry.type === 'directory') {
                    navigate(entry.path);
                  } else {
                    void write(async () => {
                      const epoch = ++readEpoch.current;
                      setFile(null);
                      const result = await host.projectFiles({ projectId: project.id, action: 'read', path: entry.path, range: { startLine: 1, endLine: 250 } });
                      if (readEpoch.current === epoch) setFile(result);
                    });
                  }
                }}
              >
                {entry.type === 'directory' ? <Icon name="folder" /> : <Icon name="file" />}
                {entry.name}{entry.type === 'directory' ? '/' : ''}
              </button>
            </li>
          ))}
        </ul>
        {folderIsEmpty(state) ? <p className="aw-muted">This folder is empty.</p> : null}
      </ResourceState>
      <Feedback state={readState} />
      {file ? <FilePreview file={file} onClose={() => { readEpoch.current++; setFile(null); }} /> : null}
    </details>
  );
}

function GitGraph({ project, host }) {
  const [open, setOpen] = useState(false);
  const load = useCallback(async () => ({ available: await host.gitGraph.available() }), [host]);
  const [state, refresh] = useProjectResource(load);
  const graph = host.gitGraph;
  const installed = state.value?.available && typeof graph.View === 'function' && typeof graph.focus === 'function' && typeof graph.sessionId === 'function';
  return (
    <ResourceState state={state} refresh={refresh} rows={1}>
      {installed ? (
        <>
          <div className="aw-project__actions"><Button size="sm" onClick={() => setOpen(true)}>Open Git Graph</Button></div>
          {open ? <ProjectGitGraph host={host} project={project} onClose={() => setOpen(false)} /> : null}
        </>
      ) : (
        <p className="aw-muted">Git Graph is not installed. Repository links, local development and work review remain available.</p>
      )}
    </ResourceState>
  );
}

function ProjectGitGraph({ host, project, onClose }) {
  const load = useCallback(async () => {
    const local = await host.projectLocalInfo({ projectId: project.id });
    if (!local?.found || !local.path) throw new Error('Connect a local checkout before opening Git Graph.');
    const sessionId = host.gitGraph.sessionId();
    if (!sessionId) throw new Error('Open a local session, then try Git Graph again.');
    await host.gitGraph.focus({ sessionId, repo: local.path });
    return { sessionId };
  }, [host, project.id]);
  const [state, refresh] = useProjectResource(load);
  const View = host.gitGraph.View;
  return (
    <Modal kind="confirm" title={`${project.name} · Git Graph`} onClose={onClose} full>
      <div className="aw-review">
        <ResourceState state={state} refresh={refresh}>
          {state.value ? <View sessionId={state.value.sessionId} /> : null}
        </ResourceState>
      </div>
    </Modal>
  );
}

function DeployHistory({ project, site, refresh }) {
  const { api, ask } = useAdmin();
  const load = useCallback(() => api('GET', `${pathFor(project)}/site/deploys?siteId=${encodeURIComponent(site.id)}`), [api, project.id, site.id]);
  const [state, refreshDeploys] = useProjectResource(load);
  const [writeState, write] = useWrite();
  return (
    <details>
      <summary>{site.name || project.name}: deployment history & rollback</summary>
      <ResourceState state={state} refresh={refreshDeploys} rows={2}>
        {(state.value?.deploys ?? []).length ? (
          <ul className="aw-project__work">
            {state.value.deploys.map(deploy => (
              <li key={deploy.id}>
                <div>
                  <strong className="aw-mono">{deploy.id}</strong>
                  <span className="aw-muted">{deploy.branch || deploy.kind || 'Recorded deploy'}{deploy.created_at ? ` · ${ago(deploy.created_at)}` : ''}</span>
                </div>
                <Button
                  disabled={writeState.busy}
                  size="sm"
                  onClick={() => ask({
                    title: 'Roll production back?',
                    text: `Replace ${site.productionUrl || site.name || project.name} with recorded deploy ${deploy.id}. This changes what visitors see.`,
                    confirm: 'Roll back',
                    run: () => write(async () => {
                      await api('POST', `${pathFor(project)}/site/rollback`, { deployId: deploy.id, siteId: site.id });
                      void refresh();
                      void refreshDeploys();
                    }, 'Production rolled back.'),
                  })}
                >
                  Roll back
                </Button>
              </li>
            ))}
          </ul>
        ) : <p className="aw-muted">No recorded deployments yet.</p>}
      </ResourceState>
      <Feedback state={writeState} />
    </details>
  );
}

const WORK_FILTERS = {
  open: ticket => !['done', 'declined'].includes(ticket.status),
  review: ticket => ticket.status === 'review',
  done: ticket => ['done', 'declined'].includes(ticket.status),
  all: () => true,
};
const WORK_FILTER_EMPTY = { open: 'Nothing open', review: 'Nothing waiting for review', done: 'Nothing finished yet', all: 'No work yet' };

/** The one ticket list, with the recorded agent activity under it. */
function Work({ project }) {
  const { data, setModal } = useAdmin();
  const tickets = projectWork(data.tickets, project.id);
  const [filter, setFilter] = useState('open');
  const shown = useMemo(() => tickets.filter(WORK_FILTERS[filter] ?? WORK_FILTERS.open), [tickets, filter]);
  const [dropNotes, setDropNotes] = useState(false);
  return (
    <>
      <section className="aw-project__section">
        <div className="aw-row-h">
          <h3>Project work</h3>
          <span className="aw-toolbar__fill" />
          <Button size="sm" kind="ghost" onClick={() => setDropNotes(true)}>Drop meeting notes</Button>
          <Segmented value={filter} onChange={setFilter} label="Work filter" options={[{ value: 'open', label: 'Open' }, { value: 'review', label: 'Review' }, { value: 'done', label: 'Done' }, { value: 'all', label: 'All' }]} />
        </div>
        <p className="aw-muted">Save a draft for later, queue an agent deliberately, or continue the same work locally. Open a request for its conversation and evidence.</p>
        {shown.length ? <WorkList tickets={shown} /> : (
          tickets.length
            ? <Empty title={WORK_FILTER_EMPTY[filter] ?? WORK_FILTER_EMPTY.open} hint="Switch the filter to see the rest of this project's work." action={filter !== 'all' ? <Button size="sm" onClick={() => setFilter('all')}>Show all work</Button> : null} />
            : <Empty title="No work yet" hint="Add the first outcome you want to deliver." action={<Button size="sm" onClick={() => setModal({ kind: 'task', projectId: project.id })}>Add work</Button>} />
        )}
      </section>
      <Activity project={project} />
      {dropNotes ? <TranscriptModal project={project} onClose={() => setDropNotes(false)} /> : null}
    </>
  );
}

/** Whatever count the transcript worker reports: created, extracted, or a count field. */
const extractedCountOf = (result) => result?.created ?? result?.extracted ?? (Array.isArray(result?.tickets) ? result.tickets.length : result?.count);

/**
 * Paste a meeting or call transcript: the project reads it and files what was
 * asked for as proposed requests — marked Proposed in the work list until a
 * person approves them on the ticket.
 */
function TranscriptModal({ project, onClose }) {
  const { api, reload } = useAdmin();
  const [title, setTitle] = useState('');
  const [transcript, setTranscript] = useState('');
  const [state, write] = useWrite();
  const [extracted, setExtracted] = useState(null);
  const extract = () => {
    if (!transcript.trim() || state.busy) return;
    void write(async () => {
      const result = await api('POST', `${pathFor(project)}/transcript`, { transcript, ...(title.trim() ? { title: title.trim() } : {}) });
      const count = extractedCountOf(result);
      setExtracted(typeof count === 'number' ? count : null);
      setTranscript('');
      void reload?.();
    });
  };
  return (
    <Modal
      kind="create"
      title={`Drop meeting notes · ${project.name}`}
      subtitle="Paste the meeting or call transcript. Whatever was asked for lands in this project's work list as proposed requests, marked Proposed until approved."
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>{extracted === null ? 'Cancel' : 'Close'}</Button>
          <Button kind="primary" disabled={state.busy || !transcript.trim()} title={!transcript.trim() ? 'Paste the transcript first.' : undefined} onClick={extract}>
            {state.busy ? 'Extracting…' : 'Extract proposals'}
          </Button>
        </>
      }
    >
      <Field label="Title" hint="Optional — names this batch of proposals.">
        <input value={title} maxLength={200} placeholder="Weekly call, 12 May" onChange={event => setTitle(event.target.value)} />
      </Field>
      <Field label="Transcript">
        <textarea rows={10} required value={transcript} placeholder="Paste the meeting or call transcript…" onChange={event => setTranscript(event.target.value)} />
      </Field>
      {state.error ? <ErrorNote error={state.error} /> : null}
      {extracted !== null ? (
        <p className="aw-project__success" role="status">
          {extracted === 0 ? 'No proposals were extracted.' : `${extracted} proposed request${extracted === 1 ? '' : 's'} extracted — they show in the work list marked Proposed.`}
        </p>
      ) : null}
    </Modal>
  );
}

function WorkList({ tickets }) {
  const { openTicket } = useAdmin();
  return (
    <ul className="aw-project__work">
      {tickets.map(ticket => (
        <li key={ticket.id}>
          <button type="button" className="aw-project__worklink" onClick={() => openTicket(ticket.id)}>
            <span className="aw-mono">#{ticket.id}</span>
            <strong>{ticket.title}</strong>
            {ticket.updated_at ? <span className="aw-muted">{ago(ticket.updated_at)}</span> : null}
          </button>
          {ticket.proposed ? <Tag tone="warn" title="Extracted from meeting notes; not real work until approved.">Proposed</Tag> : null}
          <StatusPill status={ticket.status} />
        </li>
      ))}
    </ul>
  );
}

function Activity({ project }) {
  const { data, openTicket } = useAdmin();
  const tickets = projectWork(data.tickets, project.id);
  const ids = new Set(tickets.map(ticket => String(ticket.id)));
  const runs = [...(data.running ?? []), ...(data.recent ?? [])]
    .filter((run, index, all) => ids.has(String(run.ticket_id)) && all.findIndex(other => other.id === run.id) === index)
    .sort((a, b) => (b.started_at ?? b.created_at ?? 0) - (a.started_at ?? a.created_at ?? 0));
  return (
    <section className="aw-project__section" id="project-activity">
      <h3>Activity & review</h3>
      <p className="aw-muted">Recent recorded attempts are listed below. Open a request to select any historical run and inspect its changes, checks and agent session. Missing checks mean unknown, not passing.</p>
      {runs.length ? (
        <ul className="aw-project__work">
          {runs.map(run => (
            <li key={run.id}>
              <div className="aw-project__run">
                <button type="button" className="aw-link" onClick={() => openTicket(run.ticket_id)}>
                  #{run.ticket_id} · {tickets.find(ticket => String(ticket.id) === String(run.ticket_id))?.title}
                </button>
                <span className="aw-muted">
                  <span className="aw-mono">Run {run.id}</span> · {run.executor || 'Agent'} · {run.started_at ? ago(run.started_at) : 'Start time unknown'} · checks in request review
                </span>
              </div>
              <StatusPill status={run.status} />
              <Button size="sm" onClick={() => openTicket(run.ticket_id)}>Inspect attempts</Button>
            </li>
          ))}
        </ul>
      ) : (
        <Empty title="No recent agent attempts" hint="Older evidence, when available, remains inside each request." />
      )}
    </section>
  );
}

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const emailsIn = text => [...new Set(text.split(/[\s,;]+/).map(part => part.trim().toLowerCase()).filter(Boolean))];

function ProjectInviteModal({ project, onClose }) {
  const { api, act, notify } = useAdmin();
  const [text, setText] = useState('');
  const [copy, setCopy] = useState(true);
  const [locale, setLocale] = useState('en-US');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const emails = emailsIn(text);
  const bad = emails.filter(email => !EMAIL_RE.test(email));
  const already = new Set((project.clients ?? []).map(client => client.email.toLowerCase()));
  const fresh = emails.filter(email => EMAIL_RE.test(email) && !already.has(email));
  const send = async () => {
    setBusy(true);
    const failed = [];
    let unsent = 0;
    try {
      await act(async () => {
        for (const email of fresh) {
          try {
            const out = await api('POST', '/admin/clients', { email, locale, projectIds: [project.id], copy, note: note.trim() || undefined });
            if (out?.invite?.sent === false) unsent += 1;
          } catch { failed.push(email); }
        }
      });
      const added = fresh.length - failed.length;
      if (failed.length) notify(`Added ${added} of ${fresh.length}. Not added: ${failed.join(', ')}`, 'error');
      else notify(`Added ${added} to ${project.name}.${unsent ? ` ${unsent} email${unsent === 1 ? '' : 's'} not sent; use Resend on their card.` : ''}`);
      if (!failed.length) onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal kind="create"
      title={`Add people to ${project.name}`}
      subtitle="Each address gets a link that signs them in (one use, 7 days). They see every request on this project; prices stay with whoever filed."
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={busy || !fresh.length || bad.length > 0} onClick={() => void send()}>
            {busy ? 'Adding…' : `Add ${fresh.length || ''}`.trim()}
          </Button>
        </>
      }
    >
      <Field label="Emails" hint={bad.length ? `Not an address: ${bad.join(', ')}` : emails.length > fresh.length ? `${emails.length - fresh.length} already on the project.` : 'One or more, separated by commas, spaces or new lines.'}>
        <textarea rows={3} value={text} placeholder="owner@example.com, office@example.com" onChange={event => setText(event.target.value)} />
      </Field>
      <Field label="Emails about requests">
        <label className="aw-check"><input type="checkbox" checked={copy} onChange={event => setCopy(event.target.checked)} />Send them a copy of every request on this project (new requests, replies, status changes)</label>
      </Field>
      <Field label="Language" hint="For new accounts: the invite email and the portal. Existing accounts keep theirs.">
        <select value={locale} onChange={event => setLocale(event.target.value)}>{LOCALES.map(locale => <option key={locale.code} value={locale.code}>{locale.english}</option>)}</select>
      </Field>
      <Field label="Note" hint="Optional. Added under the link. Not translated."><textarea rows={2} value={note} maxLength={1000} onChange={event => setNote(event.target.value)} /></Field>
    </Modal>
  );
}

/** A list value as an array, empty when the shape is wrong. */
const arrayOrEmpty = (value) => (Array.isArray(value) ? value : []);

/** A recipient's row label: trusted developers keep their label. */
const recipientRole = (person) => (person.memberType === 'trusted_developer' ? 'Trusted developer' : 'Client');

/** A fresh row for a trusted developer. */
const developerRow = (dev, key) => ({ key, userId: dev.userId ?? null, name: dev.name || null, email: dev.email, role: 'Trusted developer', client: null, developer: dev });

/** A fresh row for a recipient. */
const recipientRow = (person, key) => ({ key, userId: person.userId ?? null, name: person.name || null, email: person.email, role: recipientRole(person), client: null, developer: null });

/** A fresh row for a client. */
const clientRow = (client, key) => ({ key, userId: client.id ?? null, name: client.name || null, email: client.email, role: 'Client', client, developer: null });

/** Trusted developers, keyed by their user id or email. */
const mergeDeveloperRows = (byKey, memberships) => {
  for (const dev of arrayOrEmpty(memberships)) {
    if (!dev?.userId && !dev?.email) continue;
    const key = String(dev.userId ?? dev.email);
    byKey.set(key, developerRow(dev, key));
  }
};

/** A recipient that matches an existing row only fills in a missing name. */
const noteRecipientName = (existing, person) => { if (!existing.name && person.name) existing.name = person.name; };

/** Recipients keyed the same way; an earlier row keeps its own name. */
const mergeRecipientRows = (byKey, recipients) => {
  for (const person of arrayOrEmpty(recipients)) {
    if (!person?.email && !person?.userId) continue;
    const key = String(person.userId ?? person.email);
    const existing = byKey.get(key);
    if (existing) { noteRecipientName(existing, person); continue; }
    byKey.set(key, recipientRow(person, key));
  }
};

/** A client that matches an existing row fills its record and any missing name. */
const noteClientRow = (row, client) => {
  row.client = client;
  if (!row.name) row.name = client.name || null;
};

/** Clients keyed by their client id or email; a matching row gains its client record. */
const mergeClientRows = (byKey, clients) => {
  for (const client of arrayOrEmpty(clients)) {
    if (!client?.id && !client?.email) continue;
    const key = String(client.id ?? client.email);
    const row = byKey.get(key);
    if (row) { noteClientRow(row, client); continue; }
    byKey.set(key, clientRow(client, key));
  }
};

/** Everyone attached, one row each: trusted developers, then recipients, then clients. */
const peopleRows = ({ recipients, clients, memberships }) => {
  const byKey = new Map();
  mergeDeveloperRows(byKey, memberships);
  mergeRecipientRows(byKey, recipients);
  mergeClientRows(byKey, clients);
  return [...byKey.values()];
};

/** What removal means: the owner loses the project's credentials with it. */
const removeClientText = (row, ownerUserId) => (row.client.id === ownerUserId
  ? 'They stop seeing its requests and stop getting its emails. They are the project owner: ownership is cleared, and deploys lose their credentials until a new owner is set.'
  : 'They stop seeing its requests and stop getting its emails. Their account and their own requests stay.');

/** The person: a link when they have an account here, plain text otherwise. */
function PersonCell({ row, open }) {
  return (
    <span className="aw-project__peoplewho">
      {row.userId && row.role === 'Client'
        ? <button type="button" className="aw-link aw-people__who" title={row.email} onClick={() => open(`c:${row.userId}`)}>{row.name ? `${row.name} · ` : ''}{row.email}</button>
        : <span className="aw-people__who" title={row.email}>{row.name ? `${row.name} · ` : ''}{row.email}</span>}
    </span>
  );
}

/** The viewer may switch the factory role: not the owner, and the row is managed. */
const canManageRole = (row, ownerUserId, canManage) => Boolean(canManage && row.userId && row.userId !== ownerUserId && (row.client || row.developer));

/** The approver/reporter switch, only where the viewer may change it. */
function FactoryRoleSwitch({ row, ownerUserId, canManage, onSetRole }) {
  if (!canManageRole(row, ownerUserId, canManage)) return null;
  return (
    <Segmented
      value={(row.developer?.role ?? row.client?.role) === 'approver' ? 'approver' : 'reporter'}
      onChange={onSetRole}
      label={`${row.email}'s factory role`}
      options={[{ value: 'approver', label: 'Approver' }, { value: 'reporter', label: 'Reporter' }]}
    />
  );
}

/** The row's role tags and, when the viewer may manage it, the factory role switch. */
function RoleCell({ row, ownerUserId, canManage, onSetRole }) {
  return (
    <span className="aw-project__rolecell">
      {row.userId && row.userId === ownerUserId ? <Tag tone="ok">Owner</Tag> : null}
      <Tag tone={row.role === 'Trusted developer' ? undefined : 'dash'}>{row.role}</Tag>
      {row.client?.pending ? <Tag tone="warn">invited</Tag> : null}
      <FactoryRoleSwitch row={row} ownerUserId={ownerUserId} canManage={canManage} onSetRole={onSetRole} />
    </span>
  );
}

/** The manage cell: ownership, mail preference, removal — clients and developers differ. */
function ManageCell({ row, ownerUserId, canSetOwner, busy, onMakeOwner, onCopyChange, onRemoveClient, onRemoveDeveloper }) {
  if (row.client) {
    return (
      <span className="aw-project__peopleact">
        {row.client.id !== ownerUserId && canSetOwner ? (
          <Button
            size="sm"
            kind="ghost"
            title={`Make ${row.client.email} the project owner`}
            onClick={() => onMakeOwner(row)}
          >
            Make owner
          </Button>
        ) : null}
        <label className="aw-check" title="Mail them about every request on this project, not only the ones they filed">
          <input
            type="checkbox"
            checked={Boolean(row.client.copy)}
            onChange={event => onCopyChange(row, event.target.checked)}
          />
          all emails
        </label>
        <Button
          size="sm"
          kind="ghost"
          title="Take them off this project"
          onClick={() => onRemoveClient(row)}
        >
          ✕
        </Button>
      </span>
    );
  }
  if (row.developer) {
    return (
      <span className="aw-project__peopleact">
        <Button
          size="sm"
          kind="ghost"
          disabled={busy}
          onClick={() => onRemoveDeveloper(row.developer)}
        >
          Remove access
        </Button>
      </span>
    );
  }
  return null;
}

/**
 * One table for everyone attached to the project: clients and trusted developers,
 * told apart by role instead of repeating the same names across multiple blocks.
 * The owner is whoever `ownerUserId` names: their row is marked, and every
 * other attached client can be made the owner in place (rule 2 — the owner's
 * own connections then carry the project's deploys and repo access).
 */
function PeopleTable({ project, recipients, clients, memberships, ownerUserId, canManage, canSetOwner, onPeopleChanged, onRemoveDeveloper, busy }) {
  const { api, act, ask, open } = useAdmin();
  const setMemberRole = (row, role) => void act(
    () => api('PATCH', `${pathFor(project)}/memberships/${encodeURIComponent(row.userId)}`, { role }),
    `${row.email} is now ${role === 'approver' ? 'an approver' : 'a reporter'} on ${project.name}.`,
  ).then(onPeopleChanged).catch(() => undefined);
  const setClientCopy = (row, checked) => void act(
    () => api('PUT', `/admin/clients/${row.client.id}/projects/${encodeURIComponent(project.id)}`, { copy: checked }),
    checked ? `${row.client.email} gets every request on ${project.name}.` : `${row.client.email} gets only their own requests.`,
  ).then(onPeopleChanged);
  const rows = peopleRows({ recipients, clients, memberships });
  if (!rows.length) return <p className="aw-muted">Nobody yet. Only you see this project. An owner must first be added — invite a person, then make them the owner here.</p>;
  const makeOwner = row => ask({
    title: `Make ${row.client.email} the owner of ${project.name}?`,
    text: 'Their own Cloudflare and GitHub connections will be used for this project’s deploys and repo access. The previous owner stops providing them.',
    confirm: 'Make owner',
    run: () => act(() => api('PATCH', pathFor(project), { ownerUserId: row.client.id }), `${row.client.email} now owns ${project.name}; its deploys use their connections.`).then(onPeopleChanged).catch(() => undefined),
  });
  const removeClient = row => ask({
    title: `Remove ${row.client.email} from ${project.name}?`,
    text: removeClientText(row, ownerUserId),
    confirm: 'Remove',
    danger: true,
    run: () => act(() => api('DELETE', `/admin/clients/${row.client.id}/projects/${encodeURIComponent(project.id)}`), `Removed ${row.client.email}.`).then(onPeopleChanged).catch(() => undefined),
  });
  return (
    <DataTable
      className="aw-project__people"
      label="People on this project"
      rows={rows}
      rowKey={row => row.key}
      columns={[
        {
          key: 'who',
          header: 'Person',
          render: row => <PersonCell row={row} open={open} />,
        },
        {
          key: 'role',
          header: 'Role',
          fit: true,
          render: row => <RoleCell row={row} ownerUserId={ownerUserId} canManage={canManage} onSetRole={role => setMemberRole(row, role)} />,
        },
        canManage ? {
          key: 'manage',
          header: <span className="aw-sr">Manage</span>,
          label: 'Manage',
          fit: true,
          render: row => (
            <ManageCell
              row={row} ownerUserId={ownerUserId} canSetOwner={canSetOwner} busy={busy}
              onMakeOwner={makeOwner} onCopyChange={setClientCopy} onRemoveClient={removeClient} onRemoveDeveloper={onRemoveDeveloper}
            />
          ),
        } : null,
      ].filter(Boolean)}
    />
  );
}

/** The signed-in viewer, whatever the store shape calls them. */
const viewerOf = (data) => data.identity?.user ?? data.user;

/** The workspace-level viewer: any super-admin or admin. */
const isWorkspaceAdmin = (data, user) => data.access?.superAdmin === true || data.identity?.access?.superAdmin === true || user?.role === 'admin';

/** The clients this project shows: the membership listing, else the inventory. */
const attachedClients = (value, project) => value?.clients ?? project.clients ?? [];

/** This viewer is the project's owner. */
const isProjectOwner = (value, user) => Boolean(value?.ownerUserId && value.ownerUserId === user?.id);

/** The membership fields PeopleTable needs, normalized. */
const membershipFields = (value) => ({ memberships: value?.memberships ?? [], ownerUserId: value?.ownerUserId ?? null });

/** The ownership line: who owns it, what that means, and what to do when no one does. */
function PeopleOwnershipNote({ value, ownerPerson, attached }) {
  return (
    <p className="aw-project__ownership">
      <strong>{value?.ownerUserId ? `Owned by ${ownerPerson?.name || ownerPerson?.email || value.ownerUserId}.` : 'No owner set yet.'}</strong>{' '}
      <span className="aw-muted">
        {value?.ownerUserId
          ? 'Their own Cloudflare and GitHub connections carry this project’s deploys and repo access.'
          : attached.length
            ? 'Make one of the people below the owner: their connections then carry this project’s deploys and repo access.'
            : 'An owner must first be added to the project — invite a person below, then make them the owner.'}
        {' '}Select recipients in a work conversation to notify them — typed @names alone do not send notifications.
      </span>
    </p>
  );
}

/** Grant trusted developer access, or say who can. */
function GrantAccess({ admin, owner, project, email, setEmail, writeState, onGrant }) {
  if (!admin) {
    return <p className="aw-muted">A workspace administrator can grant trusted developer access.{owner ? ' As project owner, you can remove it.' : ''}</p>;
  }
  return (
    <form onSubmit={onGrant} className="aw-project__invite">
      <Field label="Existing account email">
        <input type="email" required maxLength={254} value={email} placeholder="dev@example.com" onChange={event => setEmail(event.target.value)} />
      </Field>
      <Button type="submit" disabled={writeState.busy || !email.trim()} title={!email.trim() ? 'Enter an existing account email first.' : undefined}>
        {writeState.busy ? 'Granting…' : 'Grant project access'}
      </Button>
    </form>
  );
}

function People({ project, refresh }) {
  const { api, data, ask, setModal } = useAdmin();
  const load = useCallback(() => api('GET', `${pathFor(project)}/memberships`), [api, project.id]);
  const [state, refreshPeople] = useProjectResource(load);
  const loadRecipients = useCallback(() => api('GET', `${pathFor(project)}/recipients`), [api, project.id]);
  const [recipients, refreshRecipients] = useProjectResource(loadRecipients);
  const [email, setEmail] = useState('');
  const [writeState, write] = useWrite();
  const user = viewerOf(data);
  const admin = isWorkspaceAdmin(data, user);
  const owner = isProjectOwner(state.value, user);
  const attached = attachedClients(state.value, project);
  const ownerPerson = attached.find(person => person.id === state.value?.ownerUserId);
  const { memberships, ownerUserId } = membershipFields(state.value);
  const peopleChanged = useCallback(() => { void refreshPeople(); void refreshRecipients(); void refresh(); }, [refreshPeople, refreshRecipients, refresh]);
  const grant = event => {
    event.preventDefault();
    if (!email.trim() || !admin) return;
    void write(async () => {
      await api('POST', `${pathFor(project)}/memberships`, { email: email.trim() });
      setEmail('');
      void peopleChanged();
    }, 'Trusted project access granted.');
  };
  const removeDeveloper = person => {
    ask({
      title: `Remove ${person.email} from this project?`,
      text: 'Their trusted access ends immediately. Their account and access to other projects stay unchanged.',
      confirm: 'Remove access',
      danger: true,
      run: () => write(async () => {
        await api('DELETE', `${pathFor(project)}/memberships/${encodeURIComponent(person.userId)}`);
        void peopleChanged();
      }, 'Trusted access removed.'),
    });
  };
  return (
    <section className="aw-project__section" id="project-people">
      <div className="aw-row-h">
        <h3>People & access</h3>
        <span className="aw-toolbar__fill" />
        {admin ? (
          <Button size="sm" onClick={() => setModal({ kind: 'custom', render: close => <ProjectInviteModal project={project} onClose={() => { close(); void peopleChanged(); }} /> })}>
            Add people
          </Button>
        ) : null}
      </div>
      <PeopleOwnershipNote value={state.value} ownerPerson={ownerPerson} attached={attached} />
      <ResourceState state={recipients} refresh={refreshRecipients} rows={3}>
        <PeopleTable
          project={project}
          recipients={recipients.value?.recipients}
          clients={attached}
          memberships={memberships}
          ownerUserId={ownerUserId}
          canManage={admin || owner}
          canSetOwner={admin}
          onPeopleChanged={peopleChanged}
          onRemoveDeveloper={removeDeveloper}
          busy={writeState.busy}
        />
      </ResourceState>
      <div className="aw-project__connect">
        <h4>Grant trusted developer access</h4>
        <p className="aw-muted">Trusted developers can work across this project’s context, integrations, configuration, code and deployments without global admin access.</p>
        <GrantAccess admin={admin} owner={owner} project={project} email={email} setEmail={setEmail} writeState={writeState} onGrant={grant} />
        <Feedback state={writeState} />
      </div>
    </section>
  );
}

/** The Cloudflare listing items, or nothing when the listing failed. */
const listingItems = (section) => (section?.ok ? section.items : []);

/** The hosts a Cloudflare resource already serves. */
const servedHostsOf = (servedBy, kind, name) => servedBy.filter((d) => d.kind === kind && d.name === name).map((d) => d.host);

/** Why a Pages project can be this project's home: the repo it builds from, the hosts it serves, its production branch. */
const pagesNote = (page, hosts, repoBuilt) => [
  repoBuilt ? `builds from ${page.source.repo}` : null,
  hosts.length ? `serves ${hosts.join(', ')}` : (page.domains ?? []).length ? `serves ${page.domains.join(', ')}` : null,
  page.productionBranch && !repoBuilt ? `production ${page.productionBranch}` : null,
].filter(Boolean).join(' · ');

/** Pages projects that serve a domain or build from this project's repo. */
const pagesCandidates = (info, projectRepo, servedBy) => {
  const out = [];
  for (const page of listingItems(info?.pages)) {
    const hosts = servedHostsOf(servedBy, 'pages', page.name);
    const repoBuilt = Boolean(projectRepo) && page.source?.repo === projectRepo;
    if (!hosts.length && !repoBuilt) continue;
    out.push({
      kind: 'pages',
      name: page.name,
      productionBranch: page.productionBranch || page.source?.productionBranch || 'main',
      note: pagesNote(page, hosts, repoBuilt),
    });
  }
  return out;
};

/** Workers that already serve one of the account's domains. */
const workersCandidates = (info, servedBy) => {
  const out = [];
  for (const worker of listingItems(info?.workers)) {
    const hosts = servedHostsOf(servedBy, 'workers', worker.name);
    if (!hosts.length) continue;
    out.push({
      kind: 'workers',
      name: worker.name,
      productionBranch: 'main',
      note: [`serves ${hosts.join(', ')}`, worker.modifiedOn ? `changed ${worker.modifiedOn.slice(0, 10)}` : null].filter(Boolean).join(' · '),
    });
  }
  return out;
};

/** A resource the listings could not read still names itself in served-by. */
const servedByCandidates = (servedBy) => servedBy.map((d) => ({
  kind: d.kind,
  name: d.name,
  productionBranch: 'main',
  note: `serves ${servedHostsOf(servedBy, d.kind, d.name).join(', ')}`,
}));

/** First mention wins: pages and workers before served-by extras. */
const uniqueCandidates = (candidates) => {
  const seen = new Set();
  return candidates.filter((item) => {
    const key = `${item.kind}:${item.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Resources that can plausibly be this project's home: whatever already
 * answers one of the account's domains, plus a Pages project built from the
 * project's repo. Anything else — another site's script, a mail worker —
 * never gets a deploy button, so a click cannot retarget deploys onto it.
 */
const relevantResources = (info, projectRepo) => {
  const servedBy = (info?.domains?.ok ? info.domains.items : []).filter((d) => d.kind === 'pages' || d.kind === 'workers');
  return uniqueCandidates([
    ...pagesCandidates(info, projectRepo, servedBy),
    ...workersCandidates(info, servedBy),
    ...servedByCandidates(servedBy),
  ]);
};

/** The OAuth-read connection is attached so the write goes through the owner. */
const withOwnerConnection = (target, info) => (target && info?.via === 'oauth'
  ? { ...target, connectionId: info.connectionId, accountId: info.accountId }
  : target);

/** Point fleet deploys at one of the account's own resources. */
const fleetTargetPayload = (item) => ({
  provider: 'cloudflare',
  kind: item.kind,
  name: item.name,
  productionBranch: item.productionBranch || 'main',
  builds: 'fleet',
});

/** Let Cloudflare's own builds handle this project's branches. */
const providerTargetPayload = (detected) => ({
  provider: detected.provider ?? 'cloudflare',
  kind: detected.kind,
  name: detected.name,
  productionBranch: detected.productionBranch || 'main',
  builds: 'provider',
});

/** Pages project or Worker, in the words the buttons use. */
const resourceLabel = (kind) => (kind === 'pages' ? 'Pages project' : 'Worker');

/** What "Fleet deploys here" means for one resource. */
const fleetPickText = (item) => `Previews go up from each ticket branch; production from ${item.productionBranch || 'main'} goes live to the ${resourceLabel(item.kind)} ${item.name}.`;

/** What using Cloudflare's detected build means. */
const useDetectedText = (detected, projectRepo) => `Cloudflare already builds it from ${projectRepo ?? 'this project’s repo'}: each ticket branch gets a preview, ${detected.productionBranch || 'main'} goes live.`;

/** What adopting the detected repo means for the one recorded here. */
const adoptDetectedText = (detected, projectRepo) => `Cloudflare builds ${detected.name} from ${detected.repo}. This project's repository becomes ${detected.repo}${projectRepo ? ` instead of ${projectRepo}` : ''}; each ticket branch gets a preview there, ${detected.productionBranch || 'main'} goes live. Nothing is deployed now.`;

/**
 * The site is live on a Pages project Cloudflare builds from another repo
 * than the one recorded here (an onboarding stub, a fork): adopting it
 * records that repo and lets Cloudflare build the ticket branches.
 */
const confirmAdoptDetected = (deps) => deps.ask({
  title: `Work on ${deps.detected.repo}?`,
  text: adoptDetectedText(deps.detected, deps.projectRepo),
  confirm: `Use ${deps.detected.repo}`,
  run: () => deps.run(async () => {
    await deps.api('PUT', `/admin/projects/${encodeURIComponent(deps.project.id)}/repo`, { repo: `https://github.com/${deps.detected.repo}` });
    await deps.api('PUT', `/admin/projects/${encodeURIComponent(deps.project.id)}/deploy-target`, {
      target: withOwnerConnection(providerTargetPayload(deps.detected), deps.info),
    });
    await deps.reload();
    await deps.refresh?.();
  }, `Works on ${deps.detected.repo} now; Cloudflare builds ${deps.detected.name}.`),
});

/** The account was connected once; its OAuth grant has since expired. */
const lapsedConnection = (info) => Boolean(info && !info.needsOwner && !info.connected && info.lapsed);

/** The owner has never connected Cloudflare (and it has not lapsed). */
const missingConnection = (info) => Boolean(info && !info.needsOwner && !info.connected && !info.lapsed);

/** The owner-first hint, worded for a project with or without people. */
const needsOwnerHint = (attached) => (attached.length
  ? "Hosting reads only the owner's Cloudflare connection, and this project has no owner yet. Make one of its people the owner in People & access; then their Cloudflare shows here."
  : "Hosting reads only the owner's Cloudflare connection, and this project has no one attached yet. An owner must first be added to the project in People & access above.");

/** The OAuth grant that reads this account, when there is one. */
const hostingGrant = (info) => (info?.connections ?? []).find((c) => c.id === info?.connectionId) ?? null;

/** The account's name, or its id when the grant does not name it. */
const hostingAccountName = (info, grant) => grant?.accounts.find((a) => a.id === info?.accountId)?.name ?? info?.accountId;

/** The repo this project records, or the one its URL names. */
const hostingRepo = (info, project) => info?.projectRepo ?? repoRef(project.repo)?.slug ?? null;

/** The chosen target and the detected build, normalized to null when absent. */
const hostingTargetInfo = (info) => ({ target: info?.target ?? null, detected: info?.detected ?? null });

/** True when this Cloudflare resource is where fleet deploys go today. */
const isDeployTarget = (target, kind, name) => target?.kind === kind && target?.name === name;

/** The owner is made in People & access, one section up on this tab. */
const scrollToPeople = () => {
  if (typeof document === 'undefined') return;
  document.getElementById('project-people')?.scrollIntoView({ block: 'start', behavior: 'auto' });
};

/** A Cloudflare listing the account could not read, and what would grant it. */
function ListingError({ section, info }) {
  if (!section || section.ok) return null;
  return (
    <p className="aw-warn">
      {section.error}
      {section.permission ? ` It needs ${section.permission}.` : ''}
      {section.permission && info?.via === 'oauth' ? " The client reconnects Cloudflare on the portal's Connections page to grant it." : ''}
    </p>
  );
}

/** Reading the owner's Cloudflare: the skeleton while it loads, the error when it fails. */
function HostingLoadState({ state, info }) {
  return (
    <>
      {state.loading && !info ? <Skeleton label="Reading the owner's Cloudflare…" /> : null}
      {state.error ? <ErrorNote error={state.error} /> : null}
    </>
  );
}

/** The project has no owner; hosting reads only the owner's connection. */
function HostingNeedsOwner({ attached }) {
  return (
    <Empty
      title="Set the project owner first"
      hint={needsOwnerHint(attached)}
      action={<Button size="sm" onClick={scrollToPeople}>Go to People & access</Button>}
      inline
    />
  );
}

/** The owner's Cloudflare connection has lapsed. */
function HostingLapsed({ grant }) {
  return <p className="aw-warn">{grant?.email ?? 'The owner'}'s Cloudflare connection has lapsed. They reconnect it on the portal's Connections page.</p>;
}

/** No Cloudflare connected at all. */
function HostingNotConnected({ info }) {
  return (
    <Empty
      title="No Cloudflare connected"
      hint={`${info.owner ?? 'The project owner'} connects their account on the portal's Connections page; then its Workers show here.`}
      inline
    />
  );
}

/** The connected account's one-line context: whose connection, which account. */
function HostingVia({ info, grant, accountName }) {
  return (
    <p className="aw-muted">
      {info.via === 'oauth'
        ? `Through the owner's Cloudflare connection (${grant?.email ?? info.owner ?? 'the owner'}), account ${accountName}.`
        : 'Through the Cloudflare credentials stored on this project.'}
    </p>
  );
}

/** The adopting card for a detected repo that differs from the recorded one. */
function DetectedRepoAdopt({ detected, projectRepo, write, onAdopt }) {
  return (
    <div className="aw-project__connect">
      <p><strong>Cloudflare builds {detected.name} from {detected.repo}.</strong></p>
      <p className="aw-muted">
        {projectRepo ? `This project records ${projectRepo}, so its work would not reach the live site.` : 'This project records no repository yet.'}
        {' '}Use {detected.repo}: each ticket branch gets a preview, {detected.productionBranch || 'main'} goes live.
      </p>
      <div className="aw-project__actions">
        <Button size="sm" kind="primary" busy={write.busy} onClick={onAdopt}>Use {detected.repo}</Button>
      </div>
    </div>
  );
}

/** Cloudflare itself builds the current deploy target. */
function ProviderTarget({ target, projectRepo }) {
  return (
    <div className="aw-project__hosting-list">
      <p>
        <strong>{target.name}</strong>{' '}
        <Tag tone="ok">Deploy target</Tag>
      </p>
      <p>Cloudflare builds {target.name} from {projectRepo ?? 'its repo'}: each ticket branch gets a preview, {target.productionBranch} goes live.</p>
    </div>
  );
}

/** Cloudflare already builds this project's repo; one button adopts that. */
function DetectedAvailable({ detected, target, write, onUse }) {
  return (
    <div className="aw-project__connect">
      <p><strong>Cloudflare already builds this project from its repo ({detected.name}).</strong></p>
      <p className="aw-muted">Each ticket branch gets a preview; {detected.productionBranch || 'main'} goes live.</p>
      {target ? <p className="aw-muted">Fleet currently deploys to {target.name} instead.</p> : null}
      <div className="aw-project__actions">
        <Button size="sm" busy={write.busy} onClick={onUse}>Use it</Button>
      </div>
    </div>
  );
}

/** The pick list: every resource that could take this project's deploys. */
function HostingTargets({ info, target, relevant, write, isTarget, onPick }) {
  return (
    <>
      <p className="aw-muted">
        {target
          ? `Fleet deploys previews from ticket branches and production from ${target.productionBranch} to the ${resourceLabel(target.kind)} ${target.name}.`
          : 'Pick where fleet runs deploy: previews from ticket branches, production from the production branch.'}
      </p>
      <ListingError section={info.pages} info={info} />
      <ListingError section={info.workers} info={info} />
      {relevant.length ? (
        <ul className="aw-project__hosting-items">
          {relevant.map((item) => (
            <li key={`${item.kind}:${item.name}`}>
              <span><strong>{item.name}</strong> <span className="ui-note">{resourceLabel(item.kind)}{item.note ? ` · ${item.note}` : ''}</span></span>
              {isTarget(item.kind, item.name)
                ? <Tag tone="ok">Deploy target</Tag>
                : <Button size="sm" busy={write.busy} onClick={() => onPick(item)}>Fleet deploys here</Button>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="aw-muted">No Pages project or Worker in this account serves one of its domains yet.</p>
      )}
    </>
  );
}

/** How a domain's serving resource is named in the list. */
const domainLabel = (d) => (d.kind === 'workers' ? `Worker ${d.name}` : d.kind === 'pages' ? `Pages project ${d.name}` : d.name);

/** Every domain the account answers, and which resource serves it. */
function HostingDomains({ info, isTarget }) {
  const domains = info.domains;
  return (
    <details className="aw-project__hosting-list">
      <summary>Domains</summary>
      {domains?.ok && domains.items.length ? (
        <ul className="aw-project__hosting-items">
          {domains.items.map((d) => (
            <li key={`${d.host} ${d.kind} ${d.name}`}>
              <span><strong>{d.host}</strong> <span className="ui-note">{domainLabel(d)} · {d.via}</span></span>
              {d.kind !== 'dns' && isTarget(d.kind, d.name) ? <Tag tone="ok">Deploy target</Tag> : null}
            </li>
          ))}
        </ul>
      ) : domains && !domains.ok ? (
        <p className="aw-muted">{domains.error}</p>
      ) : (
        <p className="aw-muted">No domains in this account.</p>
      )}
    </details>
  );
}

/** The connected account: how it is reached, what the target choice is, its domains. */
function HostingConnected({ info, grant, accountName, detected, projectRepo, target, relevant, write, isTarget, onFleetPick, onUseDetected, onAdopt }) {
  return (
    <>
      <HostingVia info={info} grant={grant} accountName={accountName} />
      {detected?.repoDiffers ? (
        <DetectedRepoAdopt detected={detected} projectRepo={projectRepo} write={write} onAdopt={onAdopt} />
      ) : target?.builds === 'provider' ? (
        <ProviderTarget target={target} projectRepo={projectRepo} />
      ) : detected ? (
        <DetectedAvailable detected={detected} target={target} write={write} onUse={onUseDetected} />
      ) : (
        <HostingTargets info={info} target={target} relevant={relevant} write={write} isTarget={isTarget} onPick={onFleetPick} />
      )}
      <HostingDomains info={info} isTarget={isTarget} />
    </>
  );
}

/** The last write's error or success note. */
function HostingWriteState({ write }) {
  return (
    <>
      {write.error ? <ErrorNote error={write.error} /> : null}
      {write.success ? <p className="ui-note" role="status">{write.success}</p> : null}
    </>
  );
}

/**
 * Where the work goes live on the client's own Cloudflare: the portal reads
 * the account through the project owner's OAuth connection (they connect it
 * on the portal's Connections page; no one else's is ever used), and the
 * chosen Pages project or Worker becomes the fleet's deploy target.
 */
function Hosting({ project, refresh }) {
  const { api, ask } = useAdmin();
  const load = useCallback(
    () => api('GET', `/admin/projects/${encodeURIComponent(project.id)}/cloudflare`),
    [api, project.id],
  );
  const [state, reload] = useProjectResource(load);
  const [write, run] = useWrite();
  const info = state.value;
  const { target, detected } = hostingTargetInfo(info);
  const grant = hostingGrant(info);
  const accountName = hostingAccountName(info, grant);
  // What the account already builds from this project's repo, and what the
  // repo is called there — newer reads only; both stay null on old servers.
  const projectRepo = hostingRepo(info, project);
  const relevant = relevantResources(info, projectRepo);
  const attachedClients = Array.isArray(project.clients) ? project.clients : [];
  const isTarget = (kind, name) => isDeployTarget(target, kind, name);
  const choose = (next, success) => run(async () => {
    await api('PUT', `/admin/projects/${encodeURIComponent(project.id)}/deploy-target`, {
      target: withOwnerConnection(next, info),
    });
    await reload();
  }, success);
  const fleetPick = (item) => ask({
    title: `Fleet deploys to ${item.name}?`,
    text: fleetPickText(item),
    confirm: 'Fleet deploys here',
    run: () => choose(fleetTargetPayload(item), `Deploys to ${item.name} now.`),
  });
  const useDetected = () => ask({
    title: `Use Cloudflare's builds for ${detected.name}?`,
    text: useDetectedText(detected, projectRepo),
    confirm: 'Use it',
    run: () => choose(providerTargetPayload(detected), `Cloudflare builds ${detected.name} now.`),
  });
  const adoptDetected = () => confirmAdoptDetected({ ask, api, project, info, detected, projectRepo, run, reload, refresh });
  const clearTarget = () => ask({
    title: `Clear the deploy target for ${project.name}?`,
    text: 'Nothing deploys anywhere until a target is chosen again.',
    confirm: 'Clear target',
    run: () => choose(null, 'Deploy target cleared.'),
  });
  return (
    <section className="aw-project__section" id="project-hosting">
      <div className="aw-row-h">
        <h3>Where it goes live</h3>
        <span className="aw-toolbar__fill" />
        {target ? <Button size="sm" kind="ghost" busy={write.busy} onClick={clearTarget}>Clear target</Button> : null}
      </div>
      <HostingLoadState state={state} info={info} />
      {info?.needsOwner ? <HostingNeedsOwner attached={attachedClients} /> : null}
      {lapsedConnection(info) ? <HostingLapsed grant={grant} /> : null}
      {missingConnection(info) ? <HostingNotConnected info={info} /> : null}
      {info?.connected ? (
        <HostingConnected
          info={info} grant={grant} accountName={accountName}
          detected={detected} projectRepo={projectRepo} target={target}
          relevant={relevant} write={write} isTarget={isTarget}
          onFleetPick={fleetPick} onUseDetected={useDetected} onAdopt={adoptDetected}
        />
      ) : null}
      <HostingWriteState write={write} />
    </section>
  );
}

function Secrets({ project }) {
  const { api, ask } = useAdmin();
  const [opened, setOpened] = useState(false);
  // Metadata loads only when this deliberate access surface is opened.
  return (
    <section className="aw-project__section" id="project-secrets">
      <div className="aw-row-h">
        <h3>Project secrets</h3>
        <span className="aw-toolbar__fill" />
        {opened ? <Button size="sm" kind="ghost" onClick={() => setOpened(false)}>Close secrets</Button> : null}
      </div>
      <p className="aw-muted">Values stay hidden until you deliberately reveal one. Never paste secrets into work briefs, agent conversations or screenshots.</p>
      {opened ? (
        <SecretManager key={project.id} project={project} api={api} ask={ask} />
      ) : (
        <div className="aw-project__actions"><Button size="sm" onClick={() => setOpened(true)}>Manage project secrets</Button></div>
      )}
    </section>
  );
}

function SecretManager({ project, api, ask }) {
  const load = useCallback(() => api('GET', `${pathFor(project)}/secrets`), [api, project.id]);
  const [state, refresh] = useProjectResource(load);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [revealed, setRevealed] = useState(null);
  const [writeState, write] = useWrite();
  const timer = useRef(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; clearTimeout(timer.current); }; }, []);
  const hide = () => { clearTimeout(timer.current); setRevealed(null); };
  const save = event => {
    event.preventDefault();
    if (!name.trim() || !value) return;
    void write(async () => {
      await api('PUT', `${pathFor(project)}/secrets/${encodeURIComponent(name.trim())}`, { value });
      setValue('');
      setName('');
      hide();
      void refresh();
    }, 'Secret saved.');
  };
  return (
    <>
      <ResourceState state={state} refresh={refresh} rows={2}>
        {(state.value?.secrets ?? []).length ? (
          <ul className="aw-project__work">
            {state.value.secrets.map(secret => (
              <li key={secret.name}>
                <code className="aw-mono">{secret.name}</code>
                <span className="aw-toolbar__fill" />
                <Button
                  size="sm"
                  disabled={writeState.busy}
                  onClick={() => void write(async () => {
                    hide();
                    const result = await api('POST', `${pathFor(project)}/secrets/${encodeURIComponent(secret.name)}/reveal`, {});
                    if (!alive.current) return;
                    setRevealed({ name: secret.name, value: result.value });
                    timer.current = setTimeout(() => setRevealed(null), 30_000);
                  })}
                >
                  Reveal
                </Button>
                <Button
                  size="sm"
                  kind="ghost"
                  disabled={writeState.busy}
                  onClick={() => ask({
                    title: `Delete ${secret.name}?`,
                    text: 'Project operations that depend on this secret may stop working. This cannot be undone.',
                    confirm: 'Delete secret',
                    danger: true,
                    run: () => write(async () => {
                      await api('DELETE', `${pathFor(project)}/secrets/${encodeURIComponent(secret.name)}`);
                      hide();
                      void refresh();
                    }, 'Secret deleted.'),
                  })}
                >
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        ) : <p className="aw-muted">No project secrets stored.</p>}
      </ResourceState>
      {revealed ? (
        <div className="aw-project__reveal">
          <div className="aw-row-h">
            <strong className="aw-mono">{revealed.name}</strong>
            <span className="aw-toolbar__fill" />
            <Button size="sm" onClick={hide}>Hide value</Button>
          </div>
          <p className="aw-muted">Visible for 30 seconds. Hide it before sharing this screen.</p>
          <pre>{revealed.value}</pre>
        </div>
      ) : null}
      <form onSubmit={save} className="aw-project__form">
        <div className="aw-project__fields">
          <Field label="Secret name"><input required autoComplete="off" maxLength={128} value={name} placeholder="API_TOKEN" onChange={event => setName(event.target.value)} /></Field>
          <Field label="New value" hint="An existing name replaces that secret’s value."><input type="password" required autoComplete="new-password" value={value} onChange={event => setValue(event.target.value)} /></Field>
        </div>
        <div className="aw-project__actions">
          <Button type="submit" disabled={writeState.busy || !name.trim() || !value} title={!name.trim() || !value ? 'Enter both secret name and value.' : undefined}>
            {writeState.busy ? 'Saving…' : 'Set secret'}
          </Button>
        </div>
      </form>
      <Feedback state={writeState} />
    </>
  );
}

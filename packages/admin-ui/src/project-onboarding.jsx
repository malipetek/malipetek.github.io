/*
 * Project Onboarding Studio (Admin Setup tab).
 *
 * Combines a deterministic, solution-aware step checklist + illustrated SVG
 * screen guides + inline actions (Connect values with .p8 drop, Verify, Create
 * Xcode Cloud workflow, GitHub Actions draft, Copy client onboarding link)
 * right beside the persistent Dedicated Onboarding Agent chat.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useAdmin } from './store.js';
import { INTEGRATION_CATALOG, SOLUTION_CATALOG } from './solutions.js';
import { errorText } from './format.js';
import { markdownBlocks } from './markdown.js';
import { Button, Chips, Dot, ErrorNote, Tag } from './ui.jsx';
import { IntegrationFieldsModal, XcodeCloudWorkflowModal, clientStepsText } from './project-solutions.jsx';
import { RepoModal } from './fleet.jsx';
import { OnboardingVisual } from './onboarding-visuals.jsx';

const pathFor = (project) => `/admin/projects/${encodeURIComponent(project.id)}`;

const IDLE = { loaded: false, snap: null, error: null };
const onboardingStore = {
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
  set(id, snap) {
    this.byProject.set(String(id), { loaded: true, snap, error: null });
    this.emit();
  },
  async load(api, id) {
    const key = String(id);
    if (this.inflight.has(key)) return;
    this.inflight.add(key);
    try {
      const snap = await api('GET', `/admin/projects/${encodeURIComponent(key)}/onboarding`);
      this.byProject.set(key, { loaded: true, snap: snap ?? null, error: null });
    } catch (error) {
      const previous = this.byProject.get(key) ?? IDLE;
      this.byProject.set(key, { ...previous, loaded: true, error });
    } finally {
      this.inflight.delete(key);
    }
    this.emit();
  },
};

export const __onboardingStore = onboardingStore;

export const isOnboardingSnapshot = (snap) =>
  Boolean(snap && Array.isArray(snap.steps) && snap.steps.length && snap.progress && snap.state);

function OnboardingMarkdown({ text }) {
  return markdownBlocks(text).map((block, index) => {
    if (block.type === 'code') return <pre key={index} className="aw-onb__code">{block.text}</pre>;
    if (block.type === 'list') {
      const items = block.items.map((item, at) => <li key={at}><OnboardingInline spans={item.spans} /></li>);
      return block.ordered
        ? <ol key={index} className="aw-onb__mdlist">{items}</ol>
        : <ul key={index} className="aw-onb__mdlist">{items}</ul>;
    }
    if (block.type === 'heading') return <p key={index} className="aw-onb__mdhead"><strong><OnboardingInline spans={block.spans} /></strong></p>;
    return <p key={index}><OnboardingInline spans={block.spans} /></p>;
  });
}

function OnboardingInline({ spans }) {
  return spans.map((span, index) => {
    if (span.type === 'strong') return <strong key={index}><OnboardingInline spans={span.spans} /></strong>;
    if (span.type === 'em') return <em key={index}><OnboardingInline spans={span.spans} /></em>;
    if (span.type === 'code') return <code key={index}>{span.text}</code>;
    if (span.type === 'link') {
      if (/^https?:\/\//i.test(span.href ?? '')) {
        return <a key={index} href={span.href} target="_blank" rel="noreferrer"><OnboardingInline spans={span.spans} /></a>;
      }
      return <span key={index} title={span.href}><OnboardingInline spans={span.spans} /></span>;
    }
    return span.text;
  });
}

const stepStateLabel = (state, required) =>
  state === 'done' ? 'done'
    : state === 'skipped' ? 'skipped'
      : state === 'error' ? 'needs fix'
        : state === 'warning' ? 'almost there'
          : required ? 'required' : 'optional';

const ACTIVE_TONE = { done: 'ok', error: 'bad', warning: 'warn' };

/** The live catalog when it has content, the bundled mirror otherwise. */
const catalogsFor = (data) => {
  const catalog = data?.catalog ?? {};
  return {
    solutionsCatalog: catalog.solutions?.length ? catalog.solutions : SOLUTION_CATALOG,
    integrationsCatalog: catalog.integrations?.length ? catalog.integrations : INTEGRATION_CATALOG,
  };
};

/** The loading placeholder while the guide snapshot is in flight. */
function OnboardingLoading() {
  return (
    <section className="aw-project__section" aria-busy="true">
      <div className="aw-onb aw-onb--loading">
        <span className="aw-sr-only" role="status">Loading onboarding guide…</span>
        <div className="aw-onb__skel" aria-hidden="true">
          <span className="aw-onb__skelbar aw-onb__skelbar--title" />
          <span className="aw-onb__skelbar aw-onb__skelbar--meter" />
          <div className="aw-onb__skelrail">
            <span className="aw-onb__skelbar aw-onb__skelbar--pill" />
            <span className="aw-onb__skelbar aw-onb__skelbar--pill" />
            <span className="aw-onb__skelbar aw-onb__skelbar--pill" />
            <span className="aw-onb__skelbar aw-onb__skelbar--pill" />
          </div>
          <div className="aw-onb__skelgrid">
            <div className="aw-onb__skelpane">
              <span className="aw-onb__skelbar aw-onb__skelbar--short" />
              <span className="aw-onb__skelbar aw-onb__skelbar--line" />
              <span className="aw-onb__skelbar aw-onb__skelbar--line" />
              <span className="aw-onb__skelbar aw-onb__skelbar--short" />
            </div>
            <div className="aw-onb__skelpane">
              <span className="aw-onb__skelbar aw-onb__skelbar--short" />
              <span className="aw-onb__skelbar aw-onb__skelbar--line" />
              <span className="aw-onb__skelbar aw-onb__skelbar--line" />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/** What shows when there is no usable snapshot: the error, the skeleton, or nothing. */
function OnboardingFallback({ storeState, onRetry }) {
  if (storeState.error) {
    return (
      <section className="aw-project__section">
        <div className="aw-onb aw-onb--error">
          <ErrorNote error={storeState.error} onRetry={onRetry} />
        </div>
      </section>
    );
  }
  if (!storeState.loaded) return <OnboardingLoading />;
  return null;
}

/** The collapsed one-line summary that reopens the guide. */
function CollapsedOnboarding({ snap, onOpen, onCopy }) {
  return (
    <section className="aw-project__section">
      <div className="aw-onb aw-onb--bar">
        <div className="aw-onb__bar">
          <Dot state={snap.progress.ready ? 'ok' : 'warn'} />
          <strong>Onboarding guide</strong>
          <span className="aw-muted">
            {snap.progress.ready
              ? `Ready · ${snap.progress.done}/${snap.progress.total} steps complete (${snap.progress.percent}%)`
              : `${snap.progress.done}/${snap.progress.total} steps complete (${snap.progress.percent}%)`}
          </span>
          <div className="aw-onb__baract">
            <Button size="sm" onClick={onOpen}>Open guide</Button>
            <Button size="sm" onClick={onCopy}>Copy client link</Button>
          </div>
        </div>
      </div>
    </section>
  );
}

/** Title, progress tag, and the meter bar at the top of the guide. */
function OnboardingHead({ snap, onCopy, onRefresh, onCollapse }) {
  return (
    <>
      <div className="aw-onb__head">
        <div className="aw-onb__title">
          <Dot state={snap.progress.ready ? 'ok' : 'warn'} />
          <h3>Onboarding guide</h3>
          <Tag tone={snap.progress.ready ? 'ok' : 'dash'}>
            {snap.progress.ready ? 'ready' : `${snap.progress.percent}% complete`}
          </Tag>
          <span className="aw-muted">
            {snap.progress.done} of {snap.progress.total} steps · saves automatically
          </span>
        </div>
        <div className="aw-onb__headact">
          <Button size="sm" onClick={onCopy}>Copy client onboarding link</Button>
          <Button size="sm" onClick={onRefresh}>Refresh</Button>
          <Button size="sm" onClick={onCollapse}>Collapse</Button>
        </div>
      </div>

      <div
        className={`aw-onb__meter${snap.progress.ready ? ' is-ready' : ''}`}
        role="progressbar"
        aria-valuenow={snap.progress.percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={`${snap.progress.done} of ${snap.progress.total} steps complete`}
        aria-label="Onboarding progress"
      >
        <span className="aw-onb__meterfill" style={{ width: `${snap.progress.percent}%` }} />
      </div>
    </>
  );
}

const STEP_STATE_CLASS = { done: 'is-done', error: 'is-error', warning: 'is-warn' };

function StepButton({ step, index, current, buttonRefs, onSelect, onKeyDown }) {
  const classes = ['aw-onb__stepbtn'];
  if (current) classes.push('is-current');
  const stateClass = STEP_STATE_CLASS[step.state];
  if (stateClass) classes.push(stateClass);
  const numeral = step.state === 'done' ? '✓' : step.state === 'error' ? '!' : index + 1;
  return (
    <li>
      <button
        type="button"
        ref={(el) => { buttonRefs.current[index] = el; }}
        className={classes.join(' ')}
        aria-current={current ? 'step' : undefined}
        aria-label={`${index + 1}. ${step.title} — ${stepStateLabel(step.state, step.required)}`}
        title={step.title}
        onClick={() => onSelect(step.id)}
        onKeyDown={(event) => onKeyDown(event, index)}
      >
        <span className="aw-onb__stepnum" aria-hidden="true">
          {numeral}
        </span>
        <span className="aw-onb__steplabel">{step.title}</span>
      </button>
    </li>
  );
}

/** The clickable rail of steps on the left edge of the guide. */
function StepRail({ steps, activeId, buttonRefs, onSelect, onKeyDown }) {
  return (
    <ol className="aw-onb__rail">
      {steps.map((step, idx) => (
        <StepButton
          key={step.id}
          step={step}
          index={idx}
          current={step.id === activeId}
          buttonRefs={buttonRefs}
          onSelect={onSelect}
          onKeyDown={onKeyDown}
        />
      ))}
    </ol>
  );
}

const nextStepIndex = (key, index, last) => {
  if (key === 'Home') return 0;
  if (key === 'End') return last;
  const delta = key === 'ArrowRight' ? 1 : -1;
  return (index + delta + last + 1) % (last + 1);
};

/** Connect + verify + copy for a GitHub step. */
function GithubStepActions({ step, sending, onConnect, onVerify }) {
  return (
    <>
      <Button size="sm" kind={step.state === 'done' ? 'default' : 'primary'} onClick={onConnect}>
        {step.state === 'done' ? 'Manage repository' : 'Connect GitHub repository'}
      </Button>
      <Button size="sm" disabled={sending} onClick={onVerify}>
        {sending ? 'Checking…' : 'Verify GitHub'}
      </Button>
    </>
  );
}

/** Connect + verify + copy for a credential-integration step. */
function IntegrationStepActions({ step, entry, busyAction, onEnter, onVerify, onCopy }) {
  const verifying = busyAction === `verify:${entry.id}`;
  return (
    <>
      <Button size="sm" kind={step.state === 'done' ? 'default' : 'primary'} onClick={() => onEnter(entry)}>
        {step.state === 'done' ? 'Update values' : 'Connect values (.p8 / key)'}
      </Button>
      <Button size="sm" disabled={verifying} onClick={() => onVerify(entry.id)}>
        {verifying ? 'Verifying…' : 'Verify now'}
      </Button>
      <button type="button" className="aw-link aw-psol__copy" onClick={onCopy}>
        Copy client steps
      </button>
    </>
  );
}

/** The pipeline shortcuts a pipelines step offers, gated on what is linked. */
function PipelineStepActions({ snap, busyAction, onCreateXc, onQueueCi }) {
  const pipelines = snap.pipelines ?? {};
  const linked = Boolean(pipelines.xcodeCloud?.linked);
  const githubConnected = Boolean(pipelines.githubConnected);
  const offerEas = snap.solutions.includes('mobile-cross') && githubConnected;
  const ghaBusy = busyAction === 'ci:github-actions';
  const easBusy = busyAction === 'ci:eas';
  return (
    <>
      {linked ? (
        <Button size="sm" kind="primary" onClick={onCreateXc}>
          Create TestFlight workflow
        </Button>
      ) : null}
      {githubConnected ? (
        <Button size="sm" kind={linked ? 'default' : 'primary'} disabled={ghaBusy} onClick={() => onQueueCi('github-actions')}>
          {ghaBusy ? 'Drafting…' : 'Set up GitHub Actions'}
        </Button>
      ) : null}
      {offerEas ? (
        <Button size="sm" disabled={easBusy} onClick={() => onQueueCi('eas')}>
          {easBusy ? 'Drafting…' : 'Set up Expo EAS'}
        </Button>
      ) : null}
    </>
  );
}

/** The inline actions a step offers beside its instructions. */
function StepActions({ step, snap, entry, sending, busyAction, actions }) {
  return (
    <div className="aw-onb__actions">
      {step.kind === 'github' ? (
        <GithubStepActions step={step} sending={sending} onConnect={actions.openRepo} onVerify={actions.verifyGithub} />
      ) : null}

      {step.kind === 'integration' && entry ? (
        <IntegrationStepActions step={step} entry={entry} busyAction={busyAction} onEnter={actions.enterValues} onVerify={actions.verify} onCopy={actions.copySteps} />
      ) : null}

      {step.kind === 'pipelines' ? (
        <PipelineStepActions snap={snap} busyAction={busyAction} onCreateXc={actions.createXc} onQueueCi={actions.queueCi} />
      ) : null}

      {step.deepLink ? (
        <a className="aw-link aw-psol__copy" href={step.deepLink} target="_blank" rel="noreferrer">
          {step.deepLinkLabel ?? 'Open external page'} ↗
        </a>
      ) : null}

      {step.canSkip && step.state !== 'done' ? (
        step.state === 'skipped' ? (
          <Button size="sm" onClick={actions.unskip}>Unskip step</Button>
        ) : (
          <Button size="sm" onClick={actions.skip}>Skip for now</Button>
        )
      ) : null}
    </div>
  );
}

/** Left pane: the step's diagram, instructions, solution chips, inline actions, and pager. */
function StepSpotlight({ project, snap, step, index, entry, busyAction, sending, solutionsCatalog, actions }) {
  return (
    <div className="aw-onb__spotlight">
      <div className="aw-onb__stephead">
        <div>
          <h4>{step.title}</h4>
          <p className="aw-muted">{step.summary}</p>
        </div>
        <Tag tone={ACTIVE_TONE[step.state] ?? 'dash'}>{stepStateLabel(step.state, step.required)}</Tag>
      </div>

      <div className="aw-onb__visual">
        <OnboardingVisual visual={step.visual} projectName={project.name} />
      </div>

      <p className={step.state === 'error' ? 'aw-psol__err' : 'aw-onb__detail'}>
        {step.detail}
      </p>

      {step.steps?.length ? (
        <ol className="aw-onb__howto">
          {step.steps.map((line, i) => <li key={i}>{line}</li>)}
        </ol>
      ) : null}

      {step.kind === 'solutions' ? (
        <div className="aw-onb__inline">
          <Chips
            value={snap.solutions}
            options={solutionsCatalog.map((s) => ({ value: s.id, label: s.label, hint: s.summary }))}
            onChange={actions.saveSolutions}
            disabled={busyAction === 'solutions'}
          />
        </div>
      ) : null}

      <StepActions step={step} snap={snap} entry={entry} sending={sending} busyAction={busyAction} actions={actions} />

      <div className="aw-onb__pager">
        <Button size="sm" disabled={index <= 0} onClick={actions.prevStep}>
          ← Previous
        </Button>
        <span className="aw-muted">Step {index + 1} of {snap.steps.length}</span>
        <Button size="sm" disabled={index >= snap.steps.length - 1} onClick={actions.nextStep}>
          Next →
        </Button>
      </div>
    </div>
  );
}

const QuestionChip = ({ q, sending, onSend }) => (
  <button type="button" className="aw-onb__qchip" disabled={sending} onClick={() => onSend(q)}>
    {q}
  </button>
);

/** The empty-feed welcome with the step's suggested questions. */
function ChatWelcome({ project, step, sending, onSend }) {
  return (
    <div className="aw-onb__welcome">
      <p>
        I’m watching <strong>{project.name}</strong>’s setup live. Ask me where to click, what key type to pick, or tell me to verify your connections and create your build workflow.
      </p>
      {step.quickQuestions?.length ? (
        <div className="aw-onb__chips">
          {step.quickQuestions.map((q) => (
            <QuestionChip key={q} q={q} sending={sending} onSend={onSend} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** One chat message: body, tool-run tags, and the jump-to-step hint. */
function ChatMessage({ message: m, steps, activeId, onJump }) {
  const suggested = m.suggestedStep && m.suggestedStep !== activeId ? m.suggestedStep : null;
  return (
    <div className={`aw-onb__msg aw-onb__msg--${m.role}`}>
      <div className="aw-onb__msgmeta">
        <span>{m.role === 'user' ? (m.authorName || 'You') : 'Onboarding guide'}</span>
      </div>
      <div className="aw-onb__msgbody"><OnboardingMarkdown text={m.body} /></div>
      {m.actions?.length ? (
        <div className="aw-onb__msgactions">
          {m.actions.map((act, i) => (
            <Tag key={`${act.tool}-${i}`} tone={act.ok ? 'ok' : 'bad'}>
              {act.ok ? '✓ ' : '! '}{act.label}
            </Tag>
          ))}
        </div>
      ) : null}
      {suggested ? (
        <button type="button" className="aw-link aw-psol__copy" onClick={() => onJump(suggested)}>
          Jump to {steps.find((s) => s.id === suggested)?.title ?? suggested} →
        </button>
      ) : null}
    </div>
  );
}

const ThinkingBubble = () => (
  <div className="aw-onb__msg aw-onb__msg--assistant aw-onb__msg--thinking">
    <div className="aw-onb__msgmeta"><span>Onboarding guide</span></div>
    <p className="aw-onb__msgbody aw-onb__thinking">
      <span className="aw-onb__thinkingdots" aria-hidden="true">
        <span /><span /><span />
      </span>
      Thinking…
    </p>
  </div>
);

/** The composer at the bottom of the chat pane. */
function ChatComposer({ draft, sending, stepTitle, onDraft, onSend }) {
  return (
    <form
      className="aw-onb__composer"
      onSubmit={(e) => {
        e.preventDefault();
        onSend(draft);
      }}
    >
      <input
        type="text"
        value={draft}
        disabled={sending}
        placeholder={`Ask about “${stepTitle}” or say “verify now”…`}
        onChange={(e) => onDraft(e.target.value)}
      />
      <Button size="sm" kind="primary" type="submit" disabled={sending || !draft.trim()}>
        {sending ? 'Thinking…' : 'Send'}
      </Button>
    </form>
  );
}

/** Right pane: the persistent Dedicated Onboarding Agent chat. */
function OnboardingChat({ snap, project, step, sending, draft, chatEndRef, onReset, onSend, onDraft, onJump }) {
  const hasQuestions = Boolean(step.quickQuestions?.length);
  return (
    <div className="aw-onb__chat">
      <div className="aw-onb__chathead">
        <div className="aw-onb__chattitle">
          <Dot state="ok" />
          <strong>Dedicated onboarding agent</strong>
        </div>
        {snap.messages.length > 0 ? (
          <button type="button" className="aw-link aw-psol__copy" onClick={onReset}>
            Reset chat
          </button>
        ) : null}
      </div>

      <div className="aw-onb__feed" role="log" aria-live="polite">
        {snap.messages.length === 0 ? (
          <ChatWelcome project={project} step={step} sending={sending} onSend={onSend} />
        ) : (
          snap.messages.map((m) => <ChatMessage key={m.id} message={m} steps={snap.steps} activeId={step.id} onJump={onJump} />)
        )}
        {sending ? <ThinkingBubble /> : null}
        <div ref={chatEndRef} />
      </div>

      {snap.messages.length > 0 && hasQuestions ? (
        <div className="aw-onb__chips aw-onb__chips--compact">
          {step.quickQuestions.slice(0, 2).map((q) => (
            <QuestionChip key={q} q={q} sending={sending} onSend={onSend} />
          ))}
        </div>
      ) : null}

      <ChatComposer draft={draft} sending={sending} stepTitle={step.title} onDraft={onDraft} onSend={onSend} />
    </div>
  );
}

/** The credential-entry and Xcode Cloud modals the guide can open. */
function OnboardingModals({ project, snap, enteringIntegration, creatingXc, onCloseEntry, onSavedEntry, onCloseXc, onCreatedXc }) {
  return (
    <>
      {enteringIntegration ? (
        <IntegrationFieldsModal
          project={project}
          entry={enteringIntegration}
          onClose={onCloseEntry}
          onSaved={onSavedEntry}
        />
      ) : null}
      {creatingXc && snap.pipelines ? (
        <XcodeCloudWorkflowModal
          project={project}
          pipelines={snap.pipelines}
          onClose={onCloseXc}
          onCreated={onCreatedXc}
        />
      ) : null}
    </>
  );
}

const verifyResultText = (out) =>
  out?.ok ? `Verified: ${out.detail ?? 'ok'}` : `Check failed: ${out?.error ?? 'verification failed'}`;

export function ProjectOnboarding({ project, refresh }) {
  const { api, data, notify, setModal, reload } = useAdmin();
  const id = String(project.id);
  const subscribe = useCallback((listener) => onboardingStore.subscribe(listener), []);
  const read = useCallback(() => onboardingStore.snapshot(id), [id]);
  const storeState = useSyncExternalStore(subscribe, read, read);
  const load = useCallback(() => void onboardingStore.load(api, id), [api, id]);

  useEffect(() => {
    load();
    if (typeof window === 'undefined') return undefined;
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  // Only a well-formed snapshot drives the guide. A reply without steps (an
  // older Worker, a generic mock, an error body) means "no guide", never a
  // crash that blanks the whole Setup tab.
  const snap = isOnboardingSnapshot(storeState.snap) ? storeState.snap : null;
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [busyAction, setBusyAction] = useState(null);
  const [enteringIntegration, setEnteringIntegration] = useState(null);
  const [creatingXc, setCreatingXc] = useState(false);
  const chatEndRef = useRef(null);
  const stepButtons = useRef([]);

  const { solutionsCatalog, integrationsCatalog } = catalogsFor(data);
  const integrationById = new Map(integrationsCatalog.map((i) => [i.id, i]));

  useEffect(() => {
    chatEndRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [snap?.messages?.length, sending]);

  if (!snap) {
    return <OnboardingFallback storeState={storeState} onRetry={load} />;
  }

  const activeStep = snap.steps.find((s) => s.id === snap.activeStepId) ?? snap.steps[0];
  const activeIndex = Math.max(0, snap.steps.findIndex((s) => s.id === activeStep?.id));
  const collapsed = snap.state.dismissed;

  const patchState = async (patch) => {
    try {
      const next = await api('PATCH', `${pathFor(project)}/onboarding`, patch);
      if (next) onboardingStore.set(id, next);
    } catch (error) {
      notify(errorText(error), 'error');
    }
  };

  const selectStep = (stepId) => {
    void patchState({ currentStep: stepId, dismissed: false });
  };

  const sendChat = async (text) => {
    const body = String(text ?? draft).trim();
    if (!body || sending) return;
    setSending(true);
    setDraft('');
    try {
      const out = await api('POST', `${pathFor(project)}/onboarding/chat`, {
        message: body,
        stepId: activeStep?.id,
      });
      if (out?.onboarding) onboardingStore.set(id, out.onboarding);
      else load();
      void refresh?.();
    } catch (error) {
      setDraft(body);
      notify(errorText(error), 'error');
    } finally {
      setSending(false);
    }
  };

  const verifyIntegration = async (integrationId) => {
    if (busyAction) return;
    setBusyAction(`verify:${integrationId}`);
    try {
      const out = await api('POST', `${pathFor(project)}/integrations/${encodeURIComponent(integrationId)}/verify`);
      notify(verifyResultText(out), out?.ok ? 'ok' : 'error');
      load();
      void refresh?.();
    } catch (error) {
      notify(errorText(error), 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const saveSolutions = async (nextSolutions) => {
    if (busyAction) return;
    setBusyAction('solutions');
    try {
      await api('PUT', `${pathFor(project)}/solutions`, { solutions: nextSolutions });
      notify('Project type updated.');
      load();
      void refresh?.();
      void reload?.();
    } catch (error) {
      notify(errorText(error), 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const draftCiTask = async (provider) => {
    if (busyAction) return;
    setBusyAction(`ci:${provider}`);
    const title = provider === 'eas'
      ? `Set up Expo EAS automated builds for ${project.name}`
      : `Set up GitHub Actions CI/CD for ${project.name}`;
    const brief = provider === 'eas'
      ? `Configure eas.json and a GitHub Actions workflow for automated Expo EAS builds on ${project.name}.`
      : `Inspect ${project.name} and add .github/workflows/ci-release.yml for automated build checks on PRs and release/TestFlight builds on main.`;
    try {
      const res = await api('POST', '/admin/work', { projectId: project.id, title, brief, approve: false, source: 'dsh' });
      notify(`Drafted task #${res?.id ?? ''} to set up ${provider === 'eas' ? 'Expo EAS' : 'GitHub Actions'}.`);
      void reload?.();
    } catch (error) {
      notify(errorText(error), 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const copyClientGuideLink = async () => {
    try {
      await navigator.clipboard.writeText(snap.links.onboarding);
      notify('Client onboarding guide link copied.');
    } catch {
      notify('Could not copy link.', 'error');
    }
  };

  if (collapsed) {
    return (
      <CollapsedOnboarding
        snap={snap}
        onOpen={() => void patchState({ dismissed: false })}
        onCopy={() => void copyClientGuideLink()}
      />
    );
  }

  const activeEntry = activeStep.integrationId ? integrationById.get(activeStep.integrationId) : null;

  const moveStepFocus = (event, index) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = nextStepIndex(event.key, index, snap.steps.length - 1);
    stepButtons.current[next]?.focus();
    selectStep(snap.steps[next].id);
  };

  const openRepo = () => setModal({
    kind: 'custom',
    render: (close) => <RepoModal project={project} onClose={() => { close(); load(); void refresh?.(); }} />,
  });

  const copySteps = () => {
    navigator.clipboard?.writeText(clientStepsText(project, activeEntry)).then(
      () => notify(`${activeEntry.label} client steps copied.`),
      () => notify('Could not copy steps.', 'error'),
    );
  };

  const actions = {
    openRepo,
    verifyGithub: () => void sendChat('Check if my GitHub repo is ready now'),
    enterValues: setEnteringIntegration,
    verify: (integrationId) => void verifyIntegration(integrationId),
    copySteps,
    createXc: () => setCreatingXc(true),
    queueCi: (provider) => void draftCiTask(provider),
    saveSolutions: (next) => void saveSolutions(next),
    skip: () => void patchState({ skipStep: activeStep.id }),
    unskip: () => void patchState({ unskipStep: activeStep.id }),
    prevStep: () => selectStep(snap.steps[activeIndex - 1].id),
    nextStep: () => selectStep(snap.steps[activeIndex + 1].id),
  };

  return (
    <section className="aw-project__section" aria-label="Project onboarding guide">
      <div className="aw-onb">
        <OnboardingHead
          snap={snap}
          onCopy={() => void copyClientGuideLink()}
          onRefresh={load}
          onCollapse={() => void patchState({ dismissed: true })}
        />

        <StepRail steps={snap.steps} activeId={activeStep.id} buttonRefs={stepButtons} onSelect={selectStep} onKeyDown={moveStepFocus} />

        <div className="aw-onb__grid">
          {/* Left pane: Visual diagram + click-by-click instructions + inline actions */}
          <StepSpotlight
            project={project}
            snap={snap}
            step={activeStep}
            index={activeIndex}
            entry={activeEntry}
            busyAction={busyAction}
            sending={sending}
            solutionsCatalog={solutionsCatalog}
            actions={actions}
          />

          {/* Right pane: Persistent Dedicated Onboarding Agent */}
          <OnboardingChat
            snap={snap}
            project={project}
            step={activeStep}
            sending={sending}
            draft={draft}
            chatEndRef={chatEndRef}
            onReset={() => void patchState({ resetChat: true })}
            onSend={sendChat}
            onDraft={setDraft}
            onJump={selectStep}
          />
        </div>

        <OnboardingModals
          project={project}
          snap={snap}
          enteringIntegration={enteringIntegration}
          creatingXc={creatingXc}
          onCloseEntry={() => setEnteringIntegration(null)}
          onSavedEntry={() => { load(); void refresh?.(); }}
          onCloseXc={() => setCreatingXc(false)}
          onCreatedXc={() => { setCreatingXc(false); load(); void refresh?.(); }}
        />
      </div>
    </section>
  );
}

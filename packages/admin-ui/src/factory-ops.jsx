/*
 * Factory tab — L1/L2 cross-tenant operations for the Software Factory Platform.
 * Everything comes through the admin host's `api(method, path, body)`; rendering
 * uses the shared admin primitives and the pure model in factory-ops-model.mjs.
 */
import { useCallback, useEffect, useState } from 'react';
import { useAdmin, usePoll } from './store.js';
import { money } from './format.js';
import {
  Button,
  Confirm,
  DataTable,
  ErrorNote,
  PageHeader,
  Panel,
  Skeleton,
  StatRow,
  Tag,
  UiStyles,
} from './ui/index.js';
import {
  humanizeIdentifier,
  plural,
  summarizeChassisCanary,
  summarizeFactoryOpsHealth,
  summarizeRunnerHealth,
} from './factory-ops-model.mjs';

const isoWhen = (value) => {
  if (!value) return '—';
  const date = typeof value === 'number' ? new Date(value < 1_000_000_000_000 ? value * 1000 : value) : new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
};
const pct = (value) => `${Math.round(value * 100)}%`;
const empty = (title, hint) => ({ title, hint });
const idKey = (prefix) => (row, index) => row.id || row.key || `${prefix}-${index}`;

function CellTitle({ title, detail }) {
  return (
    <span>
      <strong>{title}</strong>
      {detail ? <span className="aw-row__meta">{detail}</span> : null}
    </span>
  );
}

const statItem = (value, one, many = `${one}s`, tone) => ({ value, label: value === 1 ? one : many, tone });

function TokenFootnote({ runner }) {
  if (!runner.expiredTokens && !runner.revokedTokens) return null;
  const expired = runner.expiredTokens ? plural(runner.expiredTokens, 'expired token') : 'No expired tokens';
  const revoked = runner.revokedTokens ? plural(runner.revokedTokens, 'revoked token') : 'no revoked tokens';
  return <p className="aw-muted">{expired} · {revoked}</p>;
}

function RunnerHealthNote({ runner }) {
  if (!runner.issueCount) return <p className="aw-muted">Runner health is clear.</p>;
  return <p className="aw-muted">{plural(runner.issueCount, 'runner issue')} {runner.issueCount === 1 ? 'needs' : 'need'} attention.</p>;
}

function RunnerPanel({ runner }) {
  const nodeCount = runner.registeredNodes || runner.total;
  const activeNodes = runner.activeNodes || runner.healthy;
  const staleNodes = runner.staleNodes || runner.offline;
  const drainingNodes = runner.drainingNodes || runner.degraded;
  const activeTokens = runner.activeNtkTokens || runner.activeTokens;
  const items = [
    statItem(nodeCount, 'Node'),
    statItem(activeNodes, 'Active node', 'Active nodes', activeNodes ? 'ok' : undefined),
    statItem(staleNodes, 'Stale node', 'Stale nodes', staleNodes ? 'bad' : undefined),
    statItem(drainingNodes, 'Draining node', 'Draining nodes', drainingNodes ? 'warn' : undefined),
    statItem(activeTokens, 'Active ntk token'),
    statItem(runner.sandboxed, 'Sandboxed runner'),
  ];
  return (
    <Panel title="Runner nodes and token health" subtitle="Fleet availability, draining nodes, sandbox coverage, and active per-node ntk tokens.">
      <StatRow items={items} />
      <TokenFootnote runner={runner} />
      <RunnerHealthNote runner={runner} />
    </Panel>
  );
}

function CanaryPanel({ canary, busy, targetVersion, setTargetVersion, onRun }) {
  return (
    <Panel
      title="Staged chassis canary"
      subtitle={
        canary
          ? `Checked ${plural(canary.checkedCount, 'app')} against chassis ${canary.targetChassisVersion}. Runtime binding is ${canary.runtimeBoundActive ? 'active' : 'not active'}.`
          : 'Run the staged chassis against production-shaped apps before rollout.'
      }
      actions={
        <span className="aw-inline">
          <input
            type="text"
            value={targetVersion}
            onChange={(event) => setTargetVersion(event.target.value)}
            placeholder="Target chassis version"
            aria-label="Target chassis version"
          />
          <Button kind="primary" busy={busy} disabled={!targetVersion.trim()} disabledReason="Enter the chassis version to canary." onClick={onRun}>Run canary</Button>
        </span>
      }
    >
      {canary ? (
        <>
          <div className="aw-inline">
            <Tag tone={canary.pass ? 'ok' : 'bad'}>{canary.pass ? 'Passed' : 'Failed'}</Tag>
            <Tag tone="ok">{plural(canary.passedCount, 'app')} passed</Tag>
            {canary.failureCount ? <Tag tone="bad">{plural(canary.failureCount, 'failure')}</Tag> : null}
            <Tag tone={canary.runtimeBoundActive ? 'info' : 'warn'}>{canary.runtimeBoundActive ? 'Runtime bound' : 'Runtime not bound'}</Tag>
          </div>
          {canary.results.length ? (
            <DataTable
              label="Canary app results"
              rows={canary.results}
              rowKey={(row, index) => row.artifactId || `canary-${index}`}
              empty={empty('No app result was reported.', 'The canary response did not include per-app details.')}
              columns={[
                { key: 'slug', header: 'App', render: (row) => <CellTitle title={row.slug} detail={row.artifactId} /> },
                { key: 'tenantId', header: 'Tenant', mono: true, render: (row) => row.tenantId || '—' },
                { key: 'pass', header: 'Result', fit: true, render: (row) => <Tag tone={row.pass ? 'ok' : 'bad'}>{row.pass ? 'Passed' : 'Failed'}</Tag> },
                { key: 'runtime', header: 'Runtime', fit: true, render: (row) => (row.runtimeBound ? 'Bound' : 'Not bound') },
                { key: 'error', header: 'Failure', render: (row) => row.error || '—' },
              ]}
            />
          ) : (
            <p className="aw-muted">No per-app result was reported.</p>
          )}
        </>
      ) : (
        <p className="aw-muted">No canary has run in this session.</p>
      )}
    </Panel>
  );
}

function ReviewBacklog({ review }) {
  return (
    <Panel title="Review backlog" subtitle="Work waiting for a person across tenants.">
      <StatRow
        items={[
          { value: review.ticketsInReview, label: 'Tickets in review', tone: review.ticketsInReview ? 'warn' : 'ok' },
          { value: review.pendingWrites, label: 'Pending writes', tone: review.pendingWrites ? 'warn' : 'ok' },
          { value: review.pausedAutomations, label: 'Paused automations', tone: review.pausedAutomations ? 'warn' : 'ok' },
        ]}
      />
    </Panel>
  );
}

/** The page chrome the loading and error states share with the loaded view. */
function FactoryOpsFrame({ children }) {
  return (
    <div className="ui-workspace aw-factory">
      <UiStyles />
      <PageHeader title="Factory" subtitle="Cross-tenant operations, guardrails, and staged chassis rollout." />
      {children}
    </div>
  );
}

const EMPTY_REVIEW = { ticketsInReview: 0, pendingWrites: 0, pausedAutomations: 0 };

/** Runner health prefers the endpoint summary; fall back to the live node list. */
const runnerSummary = (health, nodes) => {
  const h = health ?? {};
  const endpoint = h.runnerHealth;
  const usable = Boolean(endpoint && (endpoint.available || endpoint.total || endpoint.totalTokens));
  const runner = usable ? endpoint : summarizeRunnerHealth(nodes ?? []);
  return { runner, totalAlerts: (h.totalAlerts ?? 0) + (usable ? 0 : runner.issueCount) };
};

/** The lists and stamps the sections render, with empty defaults when the health reply is thin. */
const healthRows = (health) => {
  const h = health ?? {};
  return {
    review: h.reviewQueue ?? EMPTY_REVIEW,
    breakers: h.openBreakers ?? [],
    automations: h.failingAutomations ?? [],
    connectors: h.unhealthyConnectors ?? [],
    deadLetters: h.deadLetterEvents ?? [],
    budgets: h.budgetAlerts ?? [],
    checkedAt: h.checkedAt,
  };
};

const alertTag = (health, totalAlerts) =>
  health ? <Tag tone={totalAlerts ? 'bad' : 'ok'}>{totalAlerts ? plural(totalAlerts, 'open alert') : 'All clear'}</Tag> : null;

function BreakersSection({ breakers, onReset }) {
  return (
    <section className="ui-section">
      <h3 className="ui-section__title">Open circuit breakers · {breakers.length}</h3>
      <DataTable
        label="Open circuit breakers"
        rows={breakers}
        rowKey={idKey('breaker')}
        empty={empty('No open circuit breakers.', 'Automatic safeguards are not currently stopping work.')}
        columns={[
          { key: 'scope', header: 'Scope', render: (row) => <CellTitle title={row.scopeLabel} detail={row.tenantId ? `tenant ${row.tenantId}` : ''} /> },
          { key: 'kind', header: 'Kind', fit: true, render: (row) => row.kindLabel },
          { key: 'reason', header: 'Reason', render: (row) => row.reason || '—' },
          { key: 'trippedAt', header: 'Tripped', fit: true, render: (row) => isoWhen(row.trippedAt) },
          {
            key: 'reset',
            header: 'Reset',
            fit: true,
            render: (row) => (
              <Button size="sm" kind="danger" disabled={!row.canReset} disabledReason="The health report did not identify the tenant for this scope." onClick={() => onReset(row)}>
                Reset
              </Button>
            ),
          },
        ]}
      />
    </section>
  );
}

function AutomationsSection({ rows }) {
  return (
    <section className="ui-section">
      <h3 className="ui-section__title">Failing automations · {rows.length}</h3>
      <DataTable
        label="Failing automations"
        rows={rows}
        rowKey={idKey('automation-run')}
        empty={empty('No automation failures.', 'Recent automation runs are completing or waiting normally.')}
        columns={[
          { key: 'id', header: 'Run', render: (row) => <CellTitle title={row.id || 'Automation run'} detail={row.automationId} /> },
          { key: 'tenantId', header: 'Tenant', mono: true, render: (row) => row.tenantId || '—' },
          { key: 'status', header: 'Status', fit: true, render: (row) => <Tag tone={row.status === 'waiting_approval' ? 'warn' : 'bad'}>{row.statusLabel}</Tag> },
          { key: 'error', header: 'Reason', render: (row) => row.error || '—' },
          { key: 'startedAt', header: 'Started', fit: true, render: (row) => isoWhen(row.startedAt) },
        ]}
      />
    </section>
  );
}

function ConnectorsSection({ rows }) {
  return (
    <section className="ui-section">
      <h3 className="ui-section__title">Connector health issues · {rows.length}</h3>
      <DataTable
        label="Connector health issues"
        rows={rows}
        rowKey={(row, index) => row.bindingId || `connector-${index}`}
        empty={empty('Connector health is clear.', 'No binding is degraded, unauthenticated, or over quota.')}
        columns={[
          { key: 'binding', header: 'Binding', mono: true, render: (row) => row.bindingId || '—' },
          { key: 'tenantId', header: 'Tenant', mono: true, render: (row) => row.tenantId || '—' },
          { key: 'status', header: 'Status', fit: true, render: (row) => <Tag tone={row.status === 'degraded' ? 'warn' : 'bad'}>{row.statusLabel}</Tag> },
          { key: 'errorRate', header: 'Errors', numeric: true, render: (row) => row.errorRate },
          { key: 'lastError', header: 'Last error', render: (row) => row.lastError || '—' },
          { key: 'lastCheckedAt', header: 'Checked', fit: true, render: (row) => isoWhen(row.lastCheckedAt) },
        ]}
      />
    </section>
  );
}

function DeadLettersSection({ rows }) {
  return (
    <section className="ui-section">
      <h3 className="ui-section__title">Dead-letter events · {rows.length}</h3>
      <DataTable
        label="Dead-letter events"
        rows={rows}
        rowKey={idKey('event')}
        empty={empty('No dead-letter events.', 'Inbound events are being delivered or retried normally.')}
        columns={[
          { key: 'event', header: 'Event', render: (row) => <CellTitle title={row.eventLabel} detail={row.id} /> },
          { key: 'tenantId', header: 'Tenant', mono: true, render: (row) => row.tenantId || '—' },
          { key: 'source', header: 'Source', fit: true, render: (row) => humanizeIdentifier(row.source) },
          { key: 'attempts', header: 'Attempts', numeric: true, render: (row) => row.attempts },
          { key: 'lastError', header: 'Last error', render: (row) => row.lastError || '—' },
          { key: 'createdAt', header: 'Created', fit: true, render: (row) => isoWhen(row.createdAt) },
        ]}
      />
    </section>
  );
}

function BudgetSection({ rows }) {
  return (
    <section className="ui-section">
      <h3 className="ui-section__title">Budget alerts · {rows.length}</h3>
      <DataTable
        label="Budget alerts"
        rows={rows}
        rowKey={idKey('budget')}
        empty={empty('No budget alerts.', 'No tenant, project, or run budget is near or over its limit.')}
        columns={[
          { key: 'scope', header: 'Scope', render: (row) => <CellTitle title={`${humanizeIdentifier(row.scopeType)} ${row.scopeId}`} detail={row.tenantId ? `tenant ${row.tenantId}` : ''} /> },
          { key: 'costClass', header: 'Cost class', fit: true, render: (row) => humanizeIdentifier(row.costClass) },
          { key: 'period', header: 'Period', fit: true, render: (row) => humanizeIdentifier(row.period) },
          {
            key: 'spend',
            header: 'Spend',
            numeric: true,
            render: (row) => `${money(row.spentCents)} of ${money(row.limitCents)}`,
          },
          { key: 'ratio', header: 'Used', numeric: true, render: (row) => pct(row.ratio) },
          { key: 'hit', header: 'State', fit: true, render: (row) => <Tag tone={row.hit ? 'bad' : 'warn'}>{row.hit ? 'Hit' : 'Approaching'}</Tag> },
          { key: 'action', header: 'Limit action', fit: true, render: (row) => humanizeIdentifier(row.onLimit) },
        ]}
      />
    </section>
  );
}

/** The health poll, the canary run, and the breaker-reset confirm behind the view. */
const useFactoryOps = (api) => {
  const [health, setHealth] = useState(null);
  const [error, setError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [canary, setCanary] = useState(null);
  const [canaryBusy, setCanaryBusy] = useState(false);
  const [ask, setAsk] = useState(null);

  const load = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true);
    try {
      const raw = await api('GET', '/factory/ops/health');
      setHealth(summarizeFactoryOpsHealth(raw));
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);
  usePoll(() => void load({ quiet: true }), 30000, [load]);

  const runCanary = async (targetVersion) => {
    setCanaryBusy(true);
    setActionError(null);
    try {
      const report = await api('POST', '/factory/ops/chassis-canary', { targetChassisVersion: targetVersion.trim() });
      setCanary(summarizeChassisCanary(report));
    } catch (err) {
      setActionError(err);
    } finally {
      setCanaryBusy(false);
    }
  };

  const askReset = (breaker) => {
    setAsk({
      title: 'Reset circuit breaker?',
      text: `Reset the ${breaker.kindLabel.toLowerCase()} breaker on ${breaker.scopeLabel}? Automations for this scope may run again immediately.`,
      confirm: 'Reset breaker',
      danger: true,
      run: async () => {
        await api(
          'POST',
          `/factory/tenants/${encodeURIComponent(breaker.tenantId)}/breakers/${encodeURIComponent(breaker.scopeType)}/${encodeURIComponent(breaker.scopeId)}/reset`,
        );
        await load({ quiet: true });
      },
    });
  };

  return { health, error, actionError, loading, canary, canaryBusy, ask, load, runCanary, askReset, setAsk };
};

export function FactoryOpsView() {
  const { api, data } = useAdmin();
  const { health, error, actionError, loading, canary, canaryBusy, ask, load, runCanary, askReset, setAsk } = useFactoryOps(api);
  const [targetVersion, setTargetVersion] = useState('latest');

  if (!health) {
    if (loading) {
      return (
        <FactoryOpsFrame>
          <Skeleton variant="rows" rows={8} />
        </FactoryOpsFrame>
      );
    }
    if (error) {
      return (
        <FactoryOpsFrame>
          <ErrorNote error={error} onRetry={() => void load()} />
        </FactoryOpsFrame>
      );
    }
  }

  const { review, breakers, automations, connectors, deadLetters, budgets, checkedAt } = healthRows(health);
  const { runner, totalAlerts } = runnerSummary(health, data?.nodes);

  return (
    <div className="ui-workspace aw-factory">
      <UiStyles />
      <PageHeader
        title="Factory"
        subtitle="Cross-tenant operations, guardrails, and staged chassis rollout."
        meta={alertTag(health, totalAlerts)}
        secondary={[{ label: 'Refresh', busy: loading, run: () => void load() }]}
      />
      {actionError ? <ErrorNote error={actionError} /> : null}

      <ReviewBacklog review={review} />
      <CanaryPanel canary={canary} busy={canaryBusy} targetVersion={targetVersion} setTargetVersion={setTargetVersion} onRun={() => void runCanary(targetVersion)} />

      <BreakersSection breakers={breakers} onReset={askReset} />
      <AutomationsSection rows={automations} />
      <ConnectorsSection rows={connectors} />
      <DeadLettersSection rows={deadLetters} />
      <BudgetSection rows={budgets} />

      <RunnerPanel runner={runner} />

      {checkedAt ? <p className="aw-muted aw-factory__foot">Health checked {isoWhen(checkedAt)}.</p> : null}
      {ask ? <Confirm ask={ask} onClose={() => setAsk(null)} /> : null}
    </div>
  );
}

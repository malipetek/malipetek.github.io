/*
 * Non-HTTP Worker handlers. Flue merges this default export into the
 * generated Worker entry next to app.ts's fetch.
 */
import { handleInbound } from './inbound.ts';
import { runAndNotifyHealth } from './portal.ts';
import { runMarketing, sweepDomains, syncTemplates } from './marketing.ts';
import { ensureContentCycle, releaseHeldPosts } from './content.ts';
import { ensureGuideCycle, ensureSeoCycle, runSeo, sweepGuidePrs } from './seo.ts';
import { observeContacts } from './observe.ts';
import { reapExpired } from './queue.ts';
import { sweepFirstPreviews } from './firstPreview.ts';
import { runI18nSync } from './i18nSync.ts';
import type { Env } from './shared.ts';
import { advanceSites, pruneDeploys } from './sites.ts';
import { runProjectWatchmen, sendWeeklyDigests } from './watchmen.ts';
import { pullAllFeedback } from './feedback.ts';
import { postMessage } from './portal.ts';
import {
  handleFactoryEmailIngress,
  handleFactoryEventQueue,
  runScheduledAutomations,
  type FactoryQueueMessage,
} from './factoryRuntime.ts';

import { DurableObject, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import {
  FactoryAutomationWorkflow as FactoryAutomationWorkflowCore,
  PortalAppStateDO as PortalAppStateDOCore,
  type FactoryAutomationWorkflowParams,
} from './factoryCloudflare.ts';

export class FactoryAutomationWorkflow extends WorkflowEntrypoint<Env, FactoryAutomationWorkflowParams> {
  async run(event: Readonly<WorkflowEvent<FactoryAutomationWorkflowParams>>, step: WorkflowStep): Promise<unknown> {
    return new FactoryAutomationWorkflowCore(this.ctx, this.env).run(event, step);
  }
}

export class PortalAppStateDO extends DurableObject<Env> {
  private readonly core: PortalAppStateDOCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new PortalAppStateDOCore(ctx, env);
  }

  getStateValue(key: string): Promise<unknown> {
    return this.core.getStateValue(key);
  }

  setStateValue(key: string, value: unknown): Promise<{ ok: true }> {
    return this.core.setStateValue(key, value);
  }

  deleteStateValue(key: string): Promise<{ deleted: boolean }> {
    return this.core.deleteStateValue(key);
  }

  exportState(): Promise<Uint8Array> {
    return this.core.exportState();
  }

  importState(bytes: Uint8Array | ArrayBuffer): Promise<{ ok: true; rows: number }> {
    return this.core.importState(bytes);
  }

  fetch(request: Request): Promise<Response> {
    return this.core.fetch(request);
  }
}

/**
 * The five-minute watchdog.
 *
 * Health owns every alert now: a node offline, work no node can take, a repo
 * that will not clone, a site setup that stopped and a deploy that is not
 * master. It mails once per failure and once on recovery, so the separate
 * per-item mails are gone — one page, one mail.
 */
async function watchSites(env: Env) {
  await advanceSites(env);
  await pruneDeploys(env);
}

async function watchQueue(env: Env) {
  await reapExpired(env);
  // A first preview whose run ended (or whose limit ran out) still gets told.
  await sweepFirstPreviews(env);
}

export default {
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext) {
    const dropped = await handleFactoryEmailIngress(message, env).catch((error) => {
      console.error('factory_email_ingress_failed', error);
      return { handled: false };
    });
    if (dropped.handled) return;
    await handleInbound(message, env);
  },
  async queue(batch: { messages: readonly FactoryQueueMessage[] }, env: Env, _ctx: ExecutionContext) {
    await handleFactoryEventQueue(batch, env);
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      Promise.all([
        watchQueue(env),
        watchSites(env),
        runAndNotifyHealth(env),
        runMarketing(env),
        // A SEQUENCES or footer edit re-renders the whole queue by itself.
        syncTemplates(env).catch((error) => console.error('template_sync_failed', error)),
        ensureContentCycle(env),
        // The SEO desk: the audit is daily, the probe and the citation check
        // weekly, the cycle files itself when there is something to fix, and
        // the guide cycle writes the pages the targets are owed.
        runSeo(env),
        ensureSeoCycle(env),
        ensureGuideCycle(env),
        // A guide PR whose checks were still running gets retried here.
        sweepGuidePrs(env).catch((error) => console.error('guide_sweep_failed', error)),
        // Drafted posts whose hold ran out schedule themselves.
        releaseHeldPosts(env),
        // Site observations for queued contacts, and the domain MX sweep —
        // both run whether or not outreach is live.
        observeContacts(env),
        sweepDomains(env),
        // The interface catalogs: translated and committed when English changes, or when Ali asks.
        runI18nSync(env).catch((error) => console.error('i18n_sync_failed', error)),
        // Watchmen file capped, deduplicated proposals once per UTC day per
        // project; the Friday digest mails owners once per ISO week. Neither
        // may ever affect the other cron jobs.
        (env as Env & { SF_V3_REPLACE_LEGACY_CRON?: string }).SF_V3_REPLACE_LEGACY_CRON === '1'
          ? Promise.resolve()
          : runProjectWatchmen(env).catch((error) => console.error('watchmen_failed', error)),
        (env as Env & { SF_V3_REPLACE_LEGACY_CRON?: string }).SF_V3_REPLACE_LEGACY_CRON === '1'
          ? Promise.resolve()
          : sendWeeklyDigests(env).catch((error) => console.error('digest_failed', error)),
        // Feedback from providers (TestFlight first) into each project's work, hourly per project.
        pullAllFeedback(env, (ticketId, text, uploads, t) => postMessage(env, ticketId, 'client', text, false, uploads, t))
          .catch((error) => console.error('feedback_failed', error)),
        // Software Factory v3: scheduled P5 automations and pending P6 event drain.
        runScheduledAutomations(env).catch((error) => console.error('factory_schedule_failed', error)),
      ]),
    );
  },
};

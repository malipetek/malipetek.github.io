import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { build } = await import(pathToFileURL(createRequire(require.resolve('astro/package.json')).resolve('esbuild')));
const dir = await mkdtemp(path.join(os.tmpdir(), 'ponb-render-'));
const entry = `
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AdminContext } from './store.js';
import { ProjectOnboarding, __onboardingStore } from './project-onboarding.jsx';
import { OnboardingVisual } from './onboarding-visuals.jsx';

const BASE = { api: async () => ({}), act: async (fn) => fn(), notify: () => {}, ask: () => {}, reload: async () => {}, openTicket: () => {}, setModal: () => {} };
function render() {
  return renderToStaticMarkup(
    React.createElement(
      AdminContext.Provider,
      { value: { ...BASE, data: { catalog: null } } },
      React.createElement(ProjectOnboarding, { project: { id: 'p1', name: 'ShipFit', slug: 'shipfit', solutions: ['mobile-ios'] }, refresh: () => {} }),
    ),
  );
}
export function renderGuide(snap) {
  __onboardingStore.set('p1', snap);
  return render();
}
export function renderGuideLoading() {
  __onboardingStore.byProject.delete('p1');
  return render();
}
export function renderGuideError(message) {
  __onboardingStore.byProject.set('p1', { loaded: true, snap: null, error: new Error(message) });
  return render();
}
export function renderVisual(visual) {
  return renderToStaticMarkup(React.createElement(OnboardingVisual, { visual, projectName: 'ShipFit' }));
}
`;
await build({
  stdin: { contents: entry, resolveDir: path.resolve('packages/admin-ui/src'), loader: 'jsx' },
  outfile: path.join(dir, 'render.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  jsx: 'automatic',
  external: ['react', 'react-dom/server'],
  write: true,
});
let source = await (await import('node:fs/promises')).readFile(path.join(dir, 'render.mjs'), 'utf8');
source = source
  .replaceAll('"react"', JSON.stringify(pathToFileURL(require.resolve('react')).href))
  .replaceAll('"react/jsx-runtime"', JSON.stringify(pathToFileURL(require.resolve('react/jsx-runtime')).href))
  .replaceAll('"react-dom/server"', JSON.stringify(pathToFileURL(require.resolve('react-dom/server')).href));
await writeFile(path.join(dir, 'render.mjs'), source);
const view = await import(pathToFileURL(path.join(dir, 'render.mjs')));

const SAMPLE_SNAP = {
  projectId: 'p1',
  projectName: 'ShipFit',
  projectSlug: 'shipfit',
  solutions: ['mobile-ios'],
  progress: { done: 2, total: 4, requiredDone: 2, requiredTotal: 3, percent: 50, ready: false },
  activeStepId: 'integration:app-store-connect',
  nextStepId: 'integration:app-store-connect',
  state: { currentStep: 'integration:app-store-connect', dismissed: false, skippedSteps: [], completedAt: null, updatedAt: 100 },
  steps: [
    { id: 'solutions', kind: 'solutions', title: 'Choose what we are building', summary: 'Pick type.', required: true, state: 'done', detail: 'Selected: iOS app', visual: 'solutions', steps: [], deepLink: null, deepLinkLabel: null, docsUrl: null, quickQuestions: [] },
    { id: 'github', kind: 'github', title: 'Connect your code on GitHub', summary: 'Install app.', required: true, state: 'done', detail: 'Connected', visual: 'github', steps: [], deepLink: null, deepLinkLabel: null, docsUrl: null, quickQuestions: [] },
    {
      id: 'integration:app-store-connect',
      kind: 'integration',
      title: 'Connect App Store Connect',
      summary: 'Individual keys inherit one user’s app access.',
      required: true,
      state: 'todo',
      detail: 'Still needed: ASC_KEY_ID, ASC_PRIVATE_KEY.',
      visual: 'app-store-connect',
      steps: ['Open App Store Connect API keys.', 'Create an Individual Key and drop .p8.'],
      deepLink: 'https://appstoreconnect.apple.com/access/integrations/api',
      deepLinkLabel: 'Open App Store Connect API keys',
      docsUrl: null,
      integrationId: 'app-store-connect',
      quickQuestions: ['Should I create an Individual Key or a Team Key?'],
    },
    { id: 'pipelines', kind: 'pipelines', title: 'Enable automated cloud builds', summary: 'Xcode Cloud.', required: false, state: 'todo', detail: 'No CI yet.', visual: 'xcode-cloud', steps: [], deepLink: null, deepLinkLabel: null, docsUrl: null, canSkip: true, quickQuestions: [] },
  ],
  messages: [
    { id: 1, role: 'user', actorRole: 'admin', authorName: 'Ali', body: 'Check my setup', actions: [], suggestedStep: null, createdAt: 100 },
    {
      id: 2,
      role: 'assistant',
      actorRole: 'assistant',
      authorName: 'PTech Onboarding Guide',
      body: 'GitHub is connected. Next, drop your .p8 file.',
      actions: [{ tool: 'inspect_pipelines', label: 'Checked Xcode Cloud & GitHub Actions', ok: true }],
      suggestedStep: 'pipelines',
      createdAt: 101,
    },
  ],
  pipelines: null,
  links: { connections: 'https://ptechsolutions.net/portal/#/connections', project: 'https://ptechsolutions.net/portal/#/project/p1', onboarding: 'https://ptechsolutions.net/portal/#/project/p1?onboarding=1', githubConnect: '', cloudflareConnect: '' },
};

test('ProjectOnboarding renders progress bar, illustrated SVG guide, inline actions, and persistent agent chat', () => {
  const html = view.renderGuide(SAMPLE_SNAP);
  assert.match(html, /Onboarding guide/);
  assert.match(html, /50% complete/);
  assert.match(html, /aria-valuenow="50"/);
  assert.match(html, /Individual Keys \(1 app\)/);
  assert.match(html, /Connect values \(\.p8 \/ key\)/);
  assert.match(html, /Verify now/);
  assert.match(html, /Copy client onboarding link/);
  assert.match(html, /Dedicated onboarding agent/);
  assert.match(html, /GitHub is connected\. Next, drop your \.p8 file\./);
  assert.match(html, /Checked Xcode Cloud &amp; GitHub Actions/);
  assert.match(html, /Jump to Enable automated cloud builds/);
});

test('the card is wrapped inside the section so the section padding cannot flatten it', () => {
  const html = view.renderGuide(SAMPLE_SNAP);
  assert.match(html, /<section class="aw-project__section" aria-label="Project onboarding guide"><div class="aw-onb">/);
  assert.doesNotMatch(html, /aw-project__section aw-onb/);
  const collapsed = view.renderGuide({ ...SAMPLE_SNAP, state: { ...SAMPLE_SNAP.state, dismissed: true } });
  assert.match(collapsed, /<section class="aw-project__section"><div class="aw-onb aw-onb--bar">/);
});

test('the onboarding stylesheet keeps the card padding and never clips a status tag', async () => {
  const css = await readFile(path.resolve('packages/admin-ui/src/styles.js'), 'utf8');
  assert.match(css, /\.aw-project \.aw-onb \{[^}]*padding: 20px 22px;/);
  assert.match(css, /\.aw-project \.aw-onb--bar \{ flex-direction: row;/);
  assert.match(css, /\.aw-onb__stephead \.aw-tag \{[^}]*flex: none;[^}]*white-space: nowrap;[^}]*max-width: none;[^}]*overflow: visible;/);
});

test('every step state paints its own pill, and the rail stays compact and keyboard-reachable', async () => {
  const css = await readFile(path.resolve('packages/admin-ui/src/styles.js'), 'utf8');
  for (const state of ['is-current', 'is-done', 'is-warn', 'is-error']) {
    assert.match(css, new RegExp(`\\.aw-onb__stepbtn\\.${state}[^}]*\\{`), `${state} styles its pill`);
  }
  assert.match(css, /\.aw-onb__stepbtn \{[^}]*padding: 6px 12px;/);
  assert.match(css, /\.aw-onb__stepbtn:focus-visible \{ outline: 2px solid/, 'pills expose a focus ring');
  assert.match(css, /\.aw-onb__rail \{[^}]*gap: 8px;/);
});

test('a message text action stays left-aligned instead of stretching across the bubble', async () => {
  const css = await readFile(path.resolve('packages/admin-ui/src/styles.js'), 'utf8');
  assert.match(css, /\.aw-onb__msg > \.aw-link \{ align-self: flex-start; text-align: left; \}/);
});

test('each step pill carries one state indicator: no trailing Dot duplicates the numbered badge', () => {
  const html = view.renderGuide(SAMPLE_SNAP);
  const pills = [...html.matchAll(/<button[^>]*class="aw-onb__stepbtn[^"]*"[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
  assert.equal(pills.length, SAMPLE_SNAP.steps.length);
  for (const pill of pills) {
    assert.doesNotMatch(pill, /aw-dot/);
    assert.match(pill, /aw-onb__stepnum/);
    assert.match(pill, /aw-onb__steplabel/);
  }
  // Done steps show a tick; the rest keep their number.
  assert.match(html, /<span class="aw-onb__stepnum" aria-hidden="true">✓<\/span>/);
  assert.match(html, /<span class="aw-onb__stepnum" aria-hidden="true">3<\/span>/);
});

test('step pills announce their state and use it for colour and badge', () => {
  const html = view.renderGuide(SAMPLE_SNAP);
  assert.match(html, /aria-label="1\. Choose what we are building — done"/);
  assert.match(html, /aria-label="3\. Connect App Store Connect — required"/);
  const warning = view.renderGuide({
    ...SAMPLE_SNAP,
    steps: SAMPLE_SNAP.steps.map((s) => (s.id === 'integration:app-store-connect' ? { ...s, state: 'warning' } : s)),
  });
  assert.match(warning, /aw-onb__stepbtn is-current is-warn/);
  assert.match(warning, /aw-tag--warn">almost there</);
  const broken = view.renderGuide({
    ...SAMPLE_SNAP,
    steps: SAMPLE_SNAP.steps.map((s) => (s.id === 'integration:app-store-connect' ? { ...s, state: 'error' } : s)),
  });
  assert.match(broken, /aw-onb__stepbtn is-current is-error/);
  assert.match(broken, /<span class="aw-onb__stepnum" aria-hidden="true">!<\/span>/);
});

test('progress meter turns success green only when the guide is ready', () => {
  const partial = view.renderGuide(SAMPLE_SNAP);
  assert.match(partial, /class="aw-onb__meter"/);
  const ready = view.renderGuide({ ...SAMPLE_SNAP, progress: { ...SAMPLE_SNAP.progress, done: 4, percent: 100, ready: true } });
  assert.match(ready, /class="aw-onb__meter is-ready"/);
  assert.match(ready, /aw-tag--ok">ready</);
});

test('loading shows a skeleton inside the card instead of popping in abruptly', () => {
  const html = view.renderGuideLoading();
  assert.match(html, /<div class="aw-onb aw-onb--loading">/);
  assert.match(html, /Loading onboarding guide…/);
  assert.match(html, /aw-onb__skelbar/);
  assert.doesNotMatch(html, /Dedicated onboarding agent/);
});

test('an error renders inside the same card wrapper with a retry', () => {
  const html = view.renderGuideError('onboarding unavailable');
  assert.match(html, /<div class="aw-onb aw-onb--error">/);
  assert.match(html, /onboarding unavailable/);
});

test('ProjectOnboarding collapses cleanly when dismissed', () => {
  const html = view.renderGuide({ ...SAMPLE_SNAP, state: { ...SAMPLE_SNAP.state, dismissed: true } });
  assert.match(html, /aw-onb--bar/);
  assert.match(html, /Open guide/);
  assert.doesNotMatch(html, /Dedicated onboarding agent/);
});

test('OnboardingVisual renders tailored SVG illustrations for every onboarding step kind', () => {
  for (const kind of ['solutions', 'owner', 'github', 'app-store-connect', 'xcode-cloud', 'github-actions', 'cloudflare', 'google-play', 'shopify', 'eas', 'ready']) {
    const svg = view.renderVisual(kind);
    assert.match(svg, /<svg[^>]*role="img"/, `${kind} renders accessible SVG`);
  }
});

test('a reply without steps renders no guide instead of crashing the Setup tab', () => {
  for (const reply of [{}, { ok: true }, { steps: [] }, { steps: 'x', progress: {}, state: {} }]) {
    assert.doesNotThrow(() => view.renderGuide(reply));
    assert.equal(view.renderGuide(reply), '');
  }
  assert.match(view.renderGuide(SAMPLE_SNAP), /aw-onb/);
});

test('onboarding chat messages render Markdown bold and inline code instead of raw asterisks and backticks, and GitHub step exposes Verify GitHub', () => {
  const html = view.renderGuide({
    ...SAMPLE_SNAP,
    activeStepId: 'github',
    state: { ...SAMPLE_SNAP.state, currentStep: 'github' },
    messages: [
      {
        id: 10,
        role: 'assistant',
        actorRole: 'assistant',
        authorName: 'PTech Onboarding Guide',
        body: 'Verified **GitHub access** for `malipetek/petekkoleji.com.tr`.\n\n1. Open **Connections**\n2. Click `Save`',
        actions: [],
        suggestedStep: null,
        createdAt: 200,
      },
    ],
  });
  assert.match(html, /<strong>GitHub access<\/strong>/);
  assert.match(html, /<code>malipetek\/petekkoleji\.com\.tr<\/code>/);
  assert.match(html, /<ol class="aw-onb__mdlist">/);
  assert.doesNotMatch(html, /\*\*GitHub access\*\*/);
  assert.match(html, /Verify GitHub/);
});

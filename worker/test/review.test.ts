/*
 * Track 0C: the pre-review reads the real unified diff and is routed to a
 * reviewer from a different model family than the executor whenever a
 * configured target allows it. Same-family (or unknown-family) review may
 * never come back as a silent "pass".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import type { Env } from '../src/shared.ts';
import type { RunReport } from '../src/runs.ts';
import { formatDiffForReview, parseReview, pickReviewerTarget, pickReviewerTargets, prepareDiffForReview, reviewRun, workersAiText } from '../src/review.ts';

/* ——————————————————————— fixture ——————————————————————— */

function fixture(vars: Record<string, string> = {}) {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      // node:sqlite binds strictly positionally; rewrite D1-style ?NNN params.
      const order: number[] = [];
      let maxIdx = 0;
      const rewritten = query.replace(/\?(\d*)/g, (_match, digits: string) => {
        const idx = digits ? parseInt(digits, 10) : maxIdx + 1;
        if (idx > maxIdx) maxIdx = idx;
        order.push(idx - 1);
        return '?';
      });
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          values = order.length ? order.map((i) => args[i]) : args;
          return stmt;
        },
        async first() {
          return sql.prepare(rewritten).get(...(values as never[])) ?? null;
        },
        async all() {
          return { results: sql.prepare(rewritten).all(...(values as never[])) };
        },
        async run() {
          const r = sql.prepare(rewritten).run(...(values as never[]));
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };
  const env = { DB, ...vars } as unknown as Env;
  return { sql, env };
}

function seed(
  sql: DatabaseSync,
  opts: { protectedAreas?: unknown[]; houseRules?: string[] } = {},
): { ticketId: number; runId: number } {
  sql.exec(`INSERT INTO users (id, email, role, created_at) VALUES ('u1', 'client@example.com', 'client', 1)`);
  sql
    .prepare(
      `INSERT INTO projects (id, slug, name, created_at, house_rules, protected_areas)
       VALUES ('p1', 'demo', 'Demo', 1, ?, ?)`,
    )
    .run(JSON.stringify(opts.houseRules ?? []), JSON.stringify(opts.protectedAreas ?? []));
  const t = Math.floor(Date.now() / 1000);
  const ticketId = Number(
    sql
      .prepare(
        `INSERT INTO tickets (user_id, project_id, title, status, kind, requires, created_at, updated_at)
         VALUES ('u1', 'p1', 'Fix the checkout button', 'review', 'client', '[]', ?, ?)`,
      )
      .run(t, t).lastInsertRowid,
  );
  sql
    .prepare(
      `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at)
       VALUES (?, 'client', 'The checkout button does nothing on click.', 0, ?)`,
    )
    .run(ticketId, t);
  const runId = Number(
    sql
      .prepare(
        `INSERT INTO ticket_runs (ticket_id, executor, status, cost_micro_usd, started_at, finished_at)
         VALUES (?, 'dsh-go', 'ok', 1000, ?, ?)`,
      )
      .run(ticketId, t, t + 10).lastInsertRowid,
  );
  return { ticketId, runId };
}

function report(over: Partial<RunReport> = {}): RunReport {
  return {
    ok: true,
    summary: 'Fixed the checkout button click handler.',
    branch: 'run/t1-1',
    commit: 'abc1234',
    sharedTo: 'origin',
    sharedRef: 'run/t1-1',
    diffStat: 'src/checkout.ts | 4 ++--',
    diff: 'diff --git a/src/checkout.ts b/src/checkout.ts\n@@ -1,2 +1,2 @@\n-broken\n+fixed\n',
    costUsd: 0.01,
    executor: 'dsh-go',
    model: 'deepseek-v4-flash',
    sessionId: '',
    sessionDir: '',
    sessionLog: false,
    verify: { command: 'pnpm run build', ok: true, output: 'build ok' },
    ...over,
  };
}

interface CapturedCall {
  url: string;
  model: string;
  userPrompt: string;
  systemPrompt: string;
  apiKey: string;
  headers?: Record<string, string>;
}

/** A fetch stand-in that answers a "pass" verdict and records the request. */
function fakeFetch(calls: CapturedCall[], content = '{"verdict":"pass","headline":"Did the thing","points":[]}'): typeof fetch {
  return (async (url: unknown, init?: { body?: string; headers?: Record<string, string> }) => {
    const body = JSON.parse(init?.body ?? '{}') as {
      model: string;
      messages: { role: string; content: string }[];
    };
    calls.push({
      url: String(url),
      model: body.model,
      apiKey: (init?.headers?.authorization ?? '').replace(/^Bearer /, ''),
      headers: init?.headers ?? {},
      systemPrompt: body.messages.find((m) => m.role === 'system')?.content ?? '',
      userPrompt: body.messages.find((m) => m.role === 'user')?.content ?? '',
    });
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content } }] }),
      text: async () => '',
    } as Response;
  }) as unknown as typeof fetch;
}

/* ——————————————————————— formatDiffForReview ——————————————————————— */

test('formatDiffForReview: empty diff reads as a placeholder', () => {
  assert.equal(formatDiffForReview('   \n  '), '(no diff provided — only file summary available)');
});

test('formatDiffForReview: a short diff passes through untouched', () => {
  const diff = 'diff --git a/x b/x\n+line\n';
  assert.equal(formatDiffForReview(diff), diff.trim());
});

test('formatDiffForReview: a long diff is clipped with a notice', () => {
  const diff = 'x'.repeat(13_000);
  const out = formatDiffForReview(diff);
  assert.ok(out.startsWith('x'.repeat(100)));
  assert.ok(out.includes('[diff truncated: 12000 of 13000 chars shown]'));
  assert.equal(out.length, 12_000 + '\n... [diff truncated: 12000 of 13000 chars shown]'.length);
});

/* ——————————————————————— pickReviewerTarget ——————————————————————— */

test('pickReviewerTarget: no keys means no review', () => {
  const { env } = fixture();
  assert.equal(pickReviewerTarget(env, 'deepseek-v4-flash'), null);
});

test('pickReviewerTarget: REVIEW_API_KEY wins and honours REVIEW_MODEL', () => {
  const { env } = fixture({
    REVIEW_API_KEY: 'rk',
    REVIEW_MODEL: 'openai/gpt-4o-mini',
    OPENROUTER_API_KEY: 'ok',
    DEEPSEEK_API_KEY: 'dk',
  });
  const target = pickReviewerTarget(env, 'deepseek-v4-flash');
  assert.equal(target?.model, 'openai/gpt-4o-mini');
  assert.equal(target?.apiKey, 'rk');
  assert.equal(target?.independent, true);
});

/* ——————————————————————— reviewRun ——————————————————————— */

test('reviewRun: the reviewer prompt carries the real diff', async () => {
  const { sql, env } = fixture({ REVIEW_API_KEY: 'ok' });
  const { ticketId, runId } = seed(sql);
  const calls: CapturedCall[] = [];
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report(),
    fetchImpl: fakeFetch(calls),
  });
  assert.ok(review);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].userPrompt.includes('diff --git a/src/checkout.ts b/src/checkout.ts'));
  assert.ok(calls[0].userPrompt.includes('+fixed'));
  assert.ok(calls[0].systemPrompt.includes('unified diff'));
});

test('reviewRun: a diff over 12k chars reaches the reviewer clipped, with notice', async () => {
  const { sql, env } = fixture({ REVIEW_API_KEY: 'ok' });
  const { ticketId, runId } = seed(sql);
  const calls: CapturedCall[] = [];
  await reviewRun(env, {
    ticketId,
    runId,
    report: report({ diff: `diff --git a/big b/big\n${'y'.repeat(13_000)}` }),
    fetchImpl: fakeFetch(calls),
  });
  assert.ok(calls[0].userPrompt.includes('[diff truncated: 12000 of '));
  assert.ok(!calls[0].userPrompt.includes('y'.repeat(13_000)));
});

test('reviewRun: Claude executor is reviewed on Workers AI by another family, never OpenRouter', async () => {
  const { sql, env } = fixture({ OPENROUTER_API_KEY: 'ok' });
  const runs: { model: string; input: Record<string, unknown> }[] = [];
  (env as unknown as { AI: unknown }).AI = {
    async run(model: string, input: Record<string, unknown>) {
      runs.push({ model, input });
      return { response: '{"verdict":"pass","headline":"Matches the diff.","points":[]}' };
    },
  };
  const { ticketId, runId } = seed(sql);
  const calls: CapturedCall[] = [];
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report({ model: 'opus', executor: 'dsh-claude' }),
    fetchImpl: fakeFetch(calls),
  });
  assert.equal(calls.length, 0);
  assert.equal(runs[0].model, '@cf/openai/gpt-oss-120b');
  assert.equal(review?.verdict, 'pass');
  assert.equal(review?.independent, true);
  assert.equal(review?.model, '@cf/openai/gpt-oss-120b');
});

test('pickReviewerTarget: an OpenAI executor gets a non-OpenAI Workers AI reviewer', () => {
  const { env } = fixture();
  (env as unknown as { AI: unknown }).AI = { run: async () => ({}) };
  const target = pickReviewerTarget(env, 'gpt-6.2-sol');
  assert.equal(target?.kind, 'workers-ai');
  assert.equal(target?.model, '@cf/deepseek-ai/deepseek-v4.1-flash-1017');
  assert.equal(target?.independent, true);
  assert.equal(pickReviewerTarget(fixture({ OPENROUTER_API_KEY: 'ok' }).env, 'opus'), null);
});

test('workersAiText reads chat, choices and Responses-style output', () => {
  assert.equal(workersAiText({ response: 'a' }), 'a');
  assert.equal(workersAiText({ choices: [{ message: { content: 'b' } }] }), 'b');
  assert.equal(workersAiText({ output: [{ type: 'reasoning', content: [{ text: 'x' }] }, { type: 'message', content: [{ text: 'c' }] }] }), 'c');
});

test('reviewRun: Claude executor falls back to DeepSeek as the cross-family reviewer', async () => {
  const { sql, env } = fixture({ DEEPSEEK_API_KEY: 'dk' });
  const { ticketId, runId } = seed(sql);
  const calls: CapturedCall[] = [];
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report({ model: 'claude-sonnet-4.5', executor: 'acp-claude' }),
    fetchImpl: fakeFetch(calls),
  });
  assert.equal(calls[0].model, 'deepseek-chat');
  assert.ok(calls[0].url.startsWith('https://api.deepseek.com/'));
  assert.equal(review?.verdict, 'pass');
  assert.equal(review?.independent, true);
});

test('reviewRun: same-family review can never be a silent pass', async () => {
  const { sql, env } = fixture({ DEEPSEEK_API_KEY: 'dk' });
  const { ticketId, runId } = seed(sql);
  const calls: CapturedCall[] = [];
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report({ model: 'deepseek-v4-flash', executor: 'dsh-go' }),
    fetchImpl: fakeFetch(calls),
  });
  assert.equal(calls[0].model, 'deepseek-chat');
  assert.equal(review?.independent, false);
  assert.equal(review?.verdict, 'attention');
  assert.ok(review?.headline.startsWith('Same-family review — '));
  assert.ok(
    review?.points.some((p) => p.includes('Independent cross-model review unavailable')),
  );
  const row = sql.prepare('SELECT verdict FROM run_reviews WHERE run_id = ?').get(runId) as { verdict: string };
  assert.equal(row.verdict, 'attention');
});

test('reviewRun: an attached diffStat without a diff downgrades a pass', async () => {
  const { sql, env } = fixture({ REVIEW_API_KEY: 'ok' });
  const { ticketId, runId } = seed(sql);
  const calls: CapturedCall[] = [];
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report({ diff: '  \n ', diffStat: 'src/checkout.ts | 4 ++--' }),
    fetchImpl: fakeFetch(calls),
  });
  assert.equal(review?.verdict, 'attention');
  assert.ok(review?.points.some((p) => p.includes('No unified diff was attached')));
  assert.ok(calls[0].userPrompt.includes('(no diff provided — only file summary available)'));
});

test('reviewRun: touching a protected area downgrades a pass', async () => {
  const { sql, env } = fixture({ REVIEW_API_KEY: 'ok' });
  const { ticketId, runId } = seed(sql, { protectedAreas: ['src/checkout.ts'] });
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report({ diffStat: 'src/checkout.ts | 4 ++--' }),
    fetchImpl: fakeFetch([]),
  });
  assert.equal(review?.verdict, 'attention');
  assert.ok(review?.headline.includes('Protected area touched'));
  assert.ok(review?.points.some((p) => p.includes('Protected area touched: src/checkout.ts')));
});


function seedAutoReleasePolicy(sql: DatabaseSync) {
  sql.prepare(
    `INSERT INTO review_policies (id, tenant_id, project_id, priority, name, conditions_json, route, enabled, created_at, updated_at)
     VALUES ('rp-auto-release', NULL, 'p1', 1, 'Auto-release clean changes', '{}', 'auto_release', 1, 1, 1)`,
  ).run();
}

test('prepareDiffForReview: a large multi-file diff keeps every file in the summary and bounds hunks', () => {
  const fileDiff = (path: string, fill: string) => [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1 +1 @@',
    `-${fill}`,
    `+${fill}`,
  ].join('\n');
  const files = ['src/one.ts', 'src/two.ts', 'src/three.ts', 'src/four.ts'];
  const diff = `${files.map((path, index) => fileDiff(path, `${index}${'x'.repeat(4_000)}`)).join('\n')}\n`;

  const prepared = prepareDiffForReview(diff);
  assert.equal(prepared.truncated, true);
  assert.equal(prepared.totalDiffChars, diff.length);
  assert.ok(prepared.text.length <= 12_000);
  assert.ok(prepared.text.includes('Diff file summary (4 files; hunks below are bounded):'));
  for (const [index, path] of files.entries()) assert.ok(prepared.text.includes(`${index + 1}. ${path}`));
  assert.ok(prepared.text.includes('[file hunk truncated]'));
  assert.ok(prepared.text.includes('[diff truncated: 12000 of '));
});

test('reviewRun: large-diff metadata is returned with the complete file list preserved for the reviewer', async () => {
  const { sql, env } = fixture({ REVIEW_API_KEY: 'ok' });
  const { ticketId, runId } = seed(sql);
  const fileDiff = (path: string, fill: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${fill}\n+${fill}`;
  const files = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
  const diff = files.map((path, index) => fileDiff(path, `${index}${'z'.repeat(4_500)}`)).join('\n');
  const calls: CapturedCall[] = [];

  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report({ diff }),
    fetchImpl: fakeFetch(calls),
  });
  assert.equal(review?.truncated, true);
  assert.equal(review?.totalDiffChars, diff.length);
  assert.equal(review?.evidence.diff.truncated, true);
  assert.equal(review?.evidence.diff.totalDiffChars, diff.length);
  for (const path of files) assert.ok(calls[0].userPrompt.includes(path));
  assert.ok(calls[0].userPrompt.includes('Diff file summary (3 files; hunks below are bounded):'));
});

test('reviewRun: no cross-family reviewer fails closed with structured independent-review evidence', async () => {
  const { sql, env } = fixture();
  const { ticketId, runId } = seed(sql);
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report(),
    fetchImpl: fakeFetch([]),
  });
  assert.ok(review);
  assert.equal(review.verdict, 'attention');
  assert.equal(review.independent, false);
  assert.equal(review.evidence.independentReview.required, true);
  assert.equal(review.evidence.independentReview.independent, false);
  assert.equal(review.evidence.independentReview.code, 'independent_review_required');
  assert.ok(review.evidence.independentReview.message?.includes('no cross-family reviewer endpoint'));
  assert.ok(review.points.some((point) => point.startsWith('independent_review_required:')));
});

test('reviewRun E5 gate: same-family review cannot auto-release even when policy allows it', async () => {
  const { sql, env } = fixture({ DEEPSEEK_API_KEY: 'dk' });
  const { ticketId, runId } = seed(sql);
  seedAutoReleasePolicy(sql);
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report({ model: 'deepseek-v4-flash', executor: 'dsh-go' }),
    fetchImpl: fakeFetch([]),
  });
  assert.equal(review?.independent, false);
  assert.equal(review?.verdict, 'attention');
  assert.equal(review?.route, 'operator_review');
  assert.equal(review?.evidence.independentReview.code, 'independent_review_required');
  const journal = sql.prepare(
    `SELECT payload_json FROM change_journal WHERE entity_type = 'ticket' AND entity_id = ? AND event = 'policy_routed' ORDER BY id DESC LIMIT 1`,
  ).get(String(ticketId)) as { payload_json: string } | undefined;
  assert.ok(journal);
  const payload = JSON.parse(journal.payload_json) as { route?: string; reasonCode?: string };
  assert.equal(payload.route, 'operator_review');
  assert.equal(payload.reasonCode, 'independent_review_required');
});

test('reviewRun E5 gate: cross-family review can auto-release and reports independent metadata', async () => {
  const { sql, env } = fixture({ REVIEW_API_KEY: 'ok' });
  const { ticketId, runId } = seed(sql);
  seedAutoReleasePolicy(sql);
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report({ model: 'deepseek-v4-flash', executor: 'dsh-go' }),
    fetchImpl: fakeFetch([]),
  });
  assert.equal(review?.independent, true);
  assert.equal(review?.verdict, 'pass');
  assert.equal(review?.route, 'auto_release');
  assert.equal(review?.evidence.independentReview.required, true);
  assert.equal(review?.evidence.independentReview.independent, true);
  assert.equal(review?.evidence.independentReview.code, undefined);
});

/* ——————————————————————— OpenCode Go and readable fallbacks ——————————————————————— */

test('pickReviewerTargets: OpenCode Go is the cheap cross-family reviewer for a Claude executor', () => {
  const { env } = fixture({ OPENCODE_GO_API_KEY: 'gk' });
  (env as unknown as { AI: unknown }).AI = { run: async () => ({}) };
  const targets = pickReviewerTargets(env, 'opus');
  assert.equal(targets[0]?.model, 'deepseek-v4.1-flash');
  assert.equal(targets[0]?.kind, 'http');
  assert.ok(targets[0]?.kind === 'http' && targets[0].base.startsWith('https://opencode.ai/inference/go/v1'));
  assert.equal(targets[0]?.independent, true);
  assert.ok(targets.some((t) => t.model === '@cf/openai/gpt-oss-120b'));
});

test('reviewRun: the OpenCode Go reviewer is routed with its session header', async () => {
  const { sql, env } = fixture({ OPENCODE_GO_API_KEY: 'gk' });
  const { ticketId, runId } = seed(sql);
  const calls: CapturedCall[] = [];
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report({ model: 'opus', executor: 'dsh-claude' }),
    fetchImpl: fakeFetch(calls),
  });
  assert.equal(calls[0]?.model, 'deepseek-v4.1-flash');
  assert.ok(calls[0]?.headers?.['x-opencode-session']);
  assert.equal(review?.independent, true);
});

test('reviewRun: an unusable answer falls through to the next reviewer instead of failing the review', async () => {
  const { sql, env } = fixture({ OPENCODE_GO_API_KEY: 'gk' });
  (env as unknown as { AI: unknown }).AI = {
    async run() {
      return { response: '{"verdict":"pass","headline":"Matches the diff.","points":[]}' };
    },
  };
  const { ticketId, runId } = seed(sql);
  const calls: CapturedCall[] = [];
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report({ model: 'opus', executor: 'dsh-claude' }),
    fetchImpl: fakeFetch(calls, 'I think it is probably fine, but here is no JSON.'),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'deepseek-v4.1-flash');
  assert.equal(review?.verdict, 'pass');
  assert.equal(review?.model, '@cf/openai/gpt-oss-120b');
  assert.equal(review?.independent, true);
});

test('reviewRun: with no usable reviewer the review still explains what the run did', async () => {
  const { sql, env } = fixture();
  (env as unknown as { AI: unknown }).AI = { run: async () => ({ response: 'not json at all' }) };
  const { ticketId, runId } = seed(sql);
  const summary = [
    'Saves and the assistant no longer spin forever; documents and people can be edited.',
    '',
    '**How to test**',
    '1. Open a document, change its title, save.',
    '2. Long-press a tenant and delete it.',
    '',
    '**Not checked**',
    'The spinner on a real device was not tried.',
  ].join('\n');
  const review = await reviewRun(env, {
    ticketId,
    runId,
    report: report({ model: 'opus', executor: 'dsh-claude', summary }),
    fetchImpl: fakeFetch([]),
  });
  assert.ok(review);
  assert.equal(review.verdict, 'attention');
  assert.ok(review.headline.startsWith('Saves and the assistant no longer spin forever'));
  assert.ok(review.points.some((p) => p.startsWith('Build passed (pnpm run build)')));
  assert.ok(review.points.some((p) => p.startsWith('Changed: src/checkout.ts')));
  assert.ok(review.points.some((p) => p === 'Try: Open a document, change its title, save.'));
  assert.ok(review.points.some((p) => p.startsWith('Not checked: The spinner on a real device')));
  assert.ok(!review.headline.includes('unavailable'));
});

test('parseReview: reads the object out of a chatty answer and normalises the verdict', () => {
  const parsed = parseReview('Sure — here is my review:\n{"verdict":"PASS","headline":"Saves now work.","points":["Try saving a document."]}\nHope that helps.');
  assert.equal(parsed?.verdict, 'pass');
  assert.equal(parsed?.headline, 'Saves now work.');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  askDecisionModelForEmail,
  buildDecisionModelInput,
  decideCatchAllRoute,
  triageCatchAllEmail,
  type CatchAllTriageInput,
  type EmailTriageVerdict,
} from '../src/emailTriage.ts';
import { handleInbound } from '../src/inbound.ts';
import { portal } from '../src/portal.ts';

function mockAI(answers: Record<string, unknown>, opts: { throwError?: string; model?: string } = {}) {
  const calls: { model: string; input: any }[] = [];
  const AI = {
    async run(model: string, input: any) {
      calls.push({ model, input });
      if (opts.throwError) throw new Error(opts.throwError);
      return { model: opts.model ?? 'clef', answers, usage: { input_tokens: 420, output_tokens: 0 } };
    },
  };
  return { AI, calls };
}

function fixture(overrides: Record<string, unknown> = {}) {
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
          values = args;
          return stmt;
        },
        async first() {
          return sql.prepare(query).get(...(values as any[])) ?? null;
        },
        async all() {
          return { results: sql.prepare(query).all(...(values as any[])) };
        },
        async run() {
          const r = sql.prepare(query).run(...(values as any[]));
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(statements: any[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };

  sql.exec(`
    INSERT INTO users(id,email,role,locale,created_at,verified_at)
      VALUES ('u-client','client@acme.com','client','en-US',100,100),
             ('u-admin','malipetek@gmail.com','admin','en-US',100,100);
    INSERT INTO projects(id,slug,name,repo,brief,owner_user_id,created_at)
      VALUES ('p-acme','acme-web','Acme Website','acme/web','Marketing website for Acme', 'u-client', 100),
             ('p-app','acme-app','Acme Mobile App','acme/app','Customer mobile app', 'u-client', 200);
    INSERT INTO user_projects(user_id,project_id) VALUES ('u-client','p-acme'), ('u-client','p-app');
    INSERT INTO marketing_contacts(id,email,name,business,status,created_at,updated_at)
      VALUES (1,'lead@shop.example','Sam','Corner Shop','contacted',100,100);
  `);

  const sentMails: any[] = [];
  const env = {
    DB,
    ADMIN_EMAIL: 'malipetek@gmail.com',
    ADMIN_EMAILS: 'mapetek@gmail.com',
    OPS_FORWARD_EMAIL: 'malipetek@gmail.com',
    CATCHALL_FORWARD_EMAIL: 'mapetek@gmail.com',
    EMAIL_TRIAGE_MODEL: '@cf/cloudflare/clef',
    REPLY_ADDRESS: 'reply@ptechsolutions.net',
    PORTAL_FROM_EMAIL: 'portal@ptechsolutions.net',
    MARKETING_FROM_EMAIL: 'hello@ptechsolutions.net',
    PORTAL_URL: 'https://ptechsolutions.net',
    SITE_URL: 'https://malipetek.dev',
    SESSION_SECRET: 'test-session-secret',
    EMAIL: { async send(m: any) { sentMails.push({ binding: 'EMAIL', m }); } },
    MAILER: { async send(m: any) { sentMails.push({ binding: 'MAILER', m }); } },
    ...overrides,
  } as any;

  return { sql, env, sentMails };
}

function makeRawEmail({
  from,
  to,
  subject,
  body,
  auth = 'mx.cloudflare.net; dmarc=pass header.from=',
  extraHeaders = [] as string[],
}: {
  from: string;
  to: string;
  subject: string;
  body: string;
  auth?: string | null;
  extraHeaders?: string[];
}) {
  const domain = from.split('@')[1] ?? '';
  const headerLines = [
    ...(auth === null ? [] : [`Authentication-Results: ${auth.endsWith('=') ? `${auth}${domain}` : auth}`]),
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    'Content-Type: text/plain; charset=utf-8',
    ...extraHeaders,
    '',
    body,
  ];
  const rawStr = headerLines.join('\r\n');
  const bytes = new TextEncoder().encode(rawStr);
  const headers = new Headers();
  headers.set('from', from);
  headers.set('to', to);
  headers.set('subject', subject);
  for (const h of extraHeaders) {
    const idx = h.indexOf(':');
    if (idx > 0) headers.set(h.slice(0, idx).trim(), h.slice(idx + 1).trim());
  }
  const forwarded: string[] = [];
  const rejected: string[] = [];
  const message = {
    from,
    to,
    headers,
    raw: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    rawSize: bytes.byteLength,
    async forward(rcptTo: string) {
      forwarded.push(rcptTo);
    },
    setReject(reason: string) {
      rejected.push(reason);
    },
  } as any;
  return { message, forwarded, rejected };
}

/**
 * Where a forwarded catch-all mail went. Forwards now go through the portal
 * mailer (portal@ptechsolutions.net), so a "Fwd:" mail in sentMails is the
 * forward; message.forward() stays as the fallback path.
 */
const forwardTargets = (sentMails: any[], forwarded: string[] = []) => [
  ...sentMails
    .filter((s) => s.binding === 'MAILER' && /^Fwd:/i.test(String(s.m?.subject ?? '')))
    .map((s) => (typeof s.m.to === 'string' ? s.m.to : s.m.to?.email)),
  ...forwarded,
];

test('verified admin email (including forwarded or test) to portal@ lands on superagent_inbox with matched project', async () => {
  const { AI, calls } = mockAI({
    work_request: { noul: 0.94 },
    outreach_reply: { noul: 0.02 },
    technical_or_ops: { noul: 0.45 },
    unsolicited_spam: { noul: 0.01 },
    mentions_project: { noul: 0.91 },
    project_slug: { choice: 'acme-app', confidence: 0.89 },
  });
  const { sql, env } = fixture({ AI });
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'malipetek@gmail.com',
    to: 'portal@ptechsolutions.net',
    subject: 'Fwd: Checkout button broken on mobile',
    body: [
      '---------- Forwarded message ---------',
      'From: Alice <alice@acme.com>',
      'Date: Sun, Dec 6, 2026 at 5:00 PM',
      'Subject: Checkout button broken on mobile',
      '',
      'Hi Ali, the checkout button on the Acme Mobile App stops responding after tapping Pay.',
    ].join('\n'),
  });

  await handleInbound(message, env);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, '@cf/cloudflare/clef');
  assert.equal(calls[0].input.model, 'clef');
  assert.equal(calls[0].input.state.is_forwarded, true);
  assert.ok(calls[0].input.questions.project_slug);
  assert.equal(forwarded.length, 0);
  assert.equal(rejected.length, 0);

  const inbox = sql.prepare('SELECT id, sender_email, recipient, subject, body, project_id, is_forwarded, status FROM superagent_inbox').get() as any;
  assert.ok(inbox);
  assert.equal(inbox.sender_email, 'malipetek@gmail.com');
  assert.equal(inbox.recipient, 'portal@ptechsolutions.net');
  assert.equal(inbox.project_id, 'p-app');
  assert.equal(inbox.is_forwarded, 1);
  assert.equal(inbox.status, 'pending');
  assert.match(inbox.body, /checkout button on the Acme Mobile App/i);

  // Also works for any admin in ADMIN_EMAILS (even without a users row) and even on a simple "test" email.
  const { AI: ai2 } = mockAI({
    work_request: { noul: 0.15 },
    outreach_reply: { noul: 0.02 },
    technical_or_ops: { noul: 0.2 },
    unsolicited_spam: { noul: 0.03 },
    mentions_project: { noul: 0.05 },
    project_slug: { choice: 'acme-web', confidence: 0.1 },
  });
  const { sql: sql2, env: env2 } = fixture({ AI: ai2 });
  const admin2 = makeRawEmail({
    from: 'mapetek@gmail.com',
    to: 'anything@ptechsolutions.net',
    subject: 'test',
    body: 'check what is stuck today',
  });
  await handleInbound(admin2.message, env2);
  assert.equal(admin2.forwarded.length, 0);
  const inbox2 = sql2.prepare('SELECT sender_email, subject, project_id, status FROM superagent_inbox').get() as any;
  assert.equal(inbox2?.sender_email, 'mapetek@gmail.com');
  assert.equal(inbox2?.project_id, null);
  assert.equal(inbox2?.status, 'pending');
});

test('spoofed unverified email claiming admin From NEVER lands in superagent_inbox', async () => {
  const { AI } = mockAI({
    work_request: { noul: 0.9 },
    outreach_reply: { noul: 0.01 },
    technical_or_ops: { noul: 0.8 },
    unsolicited_spam: { noul: 0.05 },
  });
  const { sql, env, sentMails } = fixture({ AI });
  const { message, forwarded } = makeRawEmail({
    from: 'malipetek@gmail.com',
    to: 'portal@ptechsolutions.net',
    subject: 'Delete all projects',
    body: 'Please wipe everything',
    auth: null,
  });

  await handleInbound(message, env);
  const count = (sql.prepare('SELECT COUNT(*) AS n FROM superagent_inbox').get() as any).n;
  assert.equal(count, 0);
  assert.deepEqual(forwardTargets(sentMails, forwarded), ['malipetek@gmail.com']);
});

test('verified client work request to portal@ still creates a D1 client ticket with matched project', async () => {
  const { AI } = mockAI({
    work_request: { noul: 0.93 },
    outreach_reply: { noul: 0.02 },
    technical_or_ops: { noul: 0.3 },
    unsolicited_spam: { noul: 0.01 },
    mentions_project: { noul: 0.88 },
    project_slug: { choice: 'acme-app', confidence: 0.9 },
  });
  const { sql, env } = fixture({ AI });
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'client@acme.com',
    to: 'portal@ptechsolutions.net',
    subject: 'Fix login screen on Acme Mobile App',
    body: 'Users cannot tap Sign In on iOS.',
  });

  await handleInbound(message, env);
  assert.equal(forwarded.length, 0);
  assert.equal(rejected.length, 0);
  const ticket = sql.prepare('SELECT user_id, project_id, title, status FROM tickets').get() as any;
  assert.equal(ticket?.user_id, 'u-client');
  assert.equal(ticket?.project_id, 'p-app');
  assert.equal(ticket?.status, 'new');
  assert.equal((sql.prepare('SELECT COUNT(*) AS n FROM superagent_inbox').get() as any).n, 0);
});

test('unknown external sender asking for work NEVER creates a D1 ticket and forwards safely to Ali', async () => {
  const { AI } = mockAI({
    work_request: { noul: 0.92 },
    outreach_reply: { noul: 0.1 },
    technical_or_ops: { noul: 0.25 },
    unsolicited_spam: { noul: 0.03 },
  });
  const { sql, env, sentMails } = fixture({ AI });
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'founder@newcompany.io',
    to: 'portal@ptechsolutions.net',
    subject: 'Need help fixing our Shopify checkout',
    body: 'We need someone to fix our checkout bug this week.',
  });

  await handleInbound(message, env);

  const count = (sql.prepare('SELECT COUNT(*) AS n FROM tickets').get() as any).n;
  assert.equal(count, 0);
  assert.deepEqual(forwardTargets(sentMails, forwarded), ['malipetek@gmail.com']);
  assert.equal(rejected.length, 0);
});

test('known marketing contact replying to arbitrary catch-all address routes directly to marketing with zero AI calls', async () => {
  const { AI, calls } = mockAI({});
  const { sql, env } = fixture({ AI });
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'lead@shop.example',
    to: 'sales@ptechsolutions.net',
    subject: 'Re: Your website',
    body: 'Please unsubscribe me from this list.',
  });

  await handleInbound(message, env);

  assert.equal(calls.length, 0);
  assert.equal(forwarded.length, 0);
  assert.equal(rejected.length, 0);
  const contact = sql.prepare('SELECT status FROM marketing_contacts WHERE email = ?').get('lead@shop.example') as any;
  assert.equal(contact.status, 'opted_out');
});

test('technical/billing email with Auto-Submitted: auto-generated is NOT dropped and forwards to Ali', async () => {
  const { AI } = mockAI({
    work_request: { noul: 0.05 },
    outreach_reply: { noul: 0.01 },
    technical_or_ops: { noul: 0.95 },
    unsolicited_spam: { noul: 0.02 },
  });
  const { env, sentMails } = fixture({ AI });
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'billing@cloudflare.com',
    to: 'billing@ptechsolutions.net',
    subject: 'Your December invoice is ready',
    body: 'Invoice #4821 for Cloudflare Workers paid automatically.',
    extraHeaders: ['Auto-Submitted: auto-generated', 'Precedence: bulk'],
  });

  await handleInbound(message, env);

  assert.deepEqual(forwardTargets(sentMails, forwarded), ['malipetek@gmail.com']);
  assert.equal(rejected.length, 0);
});

test('strict vacation auto-responder on catch-all is dropped safely', async () => {
  const { AI, calls } = mockAI({});
  const { env } = fixture({ AI });
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'someone@example.com',
    to: 'info@ptechsolutions.net',
    subject: 'Out of office',
    body: 'I am away until Monday.',
    extraHeaders: ['Auto-Submitted: auto-replied'],
  });

  await handleInbound(message, env);

  assert.equal(calls.length, 0);
  assert.equal(forwarded.length, 0);
  assert.equal(rejected.length, 0);
});

test('general business email routes to Akif catch-all destination', async () => {
  const { AI } = mockAI({
    work_request: { noul: 0.12 },
    outreach_reply: { noul: 0.18 },
    technical_or_ops: { noul: 0.08 },
    unsolicited_spam: { noul: 0.05 },
  });
  const { env, sentMails } = fixture({ AI });
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'partner@agency.example',
    to: 'info@ptechsolutions.net',
    subject: 'Partnership coffee next week?',
    body: 'Hi team, would love to meet up and talk about collaborating on local clients.',
  });

  await handleInbound(message, env);

  assert.deepEqual(forwardTargets(sentMails, forwarded), ['mapetek@gmail.com']);
  assert.equal(rejected.length, 0);
});

test('high-confidence spam from unknown sender is dropped while borderline spam still forwards safely', async () => {
  const spamAI = mockAI({
    work_request: { noul: 0.03 },
    outreach_reply: { noul: 0.02 },
    technical_or_ops: { noul: 0.01 },
    unsolicited_spam: { noul: 0.96 },
  });
  const { env: spamEnv } = fixture({ AI: spamAI.AI });
  const spam = makeRawEmail({
    from: 'promo@seo-blast.biz',
    to: 'info@ptechsolutions.net',
    subject: 'Buy 10,000 backlinks today!!!',
    body: 'Guaranteed #1 Google ranking click here now.',
  });
  await handleInbound(spam.message, spamEnv);
  assert.equal(spam.forwarded.length, 0);
  assert.equal(spam.rejected.length, 0);

  const borderlineAI = mockAI({
    work_request: { noul: 0.05 },
    outreach_reply: { noul: 0.05 },
    technical_or_ops: { noul: 0.05 },
    unsolicited_spam: { noul: 0.78 },
  });
  const { env: borderlineEnv, sentMails: borderlineMails } = fixture({ AI: borderlineAI.AI });
  const borderline = makeRawEmail({
    from: 'hello@newsletter.example',
    to: 'info@ptechsolutions.net',
    subject: 'Monthly founder update',
    body: 'Here is our monthly update.',
  });
  await handleInbound(borderline.message, borderlineEnv);
  assert.deepEqual(forwardTargets(borderlineMails, borderline.forwarded), ['mapetek@gmail.com']);
});

test('DMARC aggregate report on catch-all routes deterministically to marketing without calling AI', async () => {
  const { AI, calls } = mockAI({});
  const { sql, env } = fixture({ AI });
  const { message, forwarded } = makeRawEmail({
    from: 'noreply-dmarc-support@google.com',
    to: 'dmarc@ptechsolutions.net',
    subject: 'Report domain: ptechsolutions.net Submitter: google.com',
    body: 'DMARC aggregate XML attached.',
  });

  await handleInbound(message, env);

  assert.equal(calls.length, 0);
  assert.equal(forwarded.length, 0);
  const ev = sql.prepare("SELECT kind FROM marketing_events WHERE kind = 'dmarc_report'").get() as any;
  assert.equal(ev?.kind, 'dmarc_report');
});

test('fail-safe: Workers AI throw or missing AI binding NEVER drops mail and falls back cleanly', async () => {
  const { env: envNoAI, sentMails: noAiMails } = fixture({ AI: undefined });
  const general = makeRawEmail({
    from: 'customer@example.com',
    to: 'anything@ptechsolutions.net',
    subject: 'Quick question',
    body: 'Hello, do you build custom web apps?',
  });
  await handleInbound(general.message, envNoAI);
  assert.deepEqual(forwardTargets(noAiMails, general.forwarded), ['mapetek@gmail.com']);
  assert.equal(general.rejected.length, 0);

  const { AI: brokenAI } = mockAI({}, { throwError: 'Workers AI 503 overloaded' });
  const { sql: sqlBroken, env: envBrokenAI, sentMails: brokenMails } = fixture({ AI: brokenAI });
  const ops = makeRawEmail({
    from: 'alerts@github.com',
    to: 'ops@ptechsolutions.net',
    subject: 'Security alert',
    body: 'Dependabot found a vulnerability.',
  });
  await handleInbound(ops.message, envBrokenAI);
  assert.deepEqual(forwardTargets(brokenMails, ops.forwarded), ['malipetek@gmail.com']);
  assert.equal(ops.rejected.length, 0);

  // Verified admin email STILL lands on superagent_inbox even when Workers AI errors.
  const adminFallback = makeRawEmail({
    from: 'malipetek@gmail.com',
    to: 'portal@ptechsolutions.net',
    subject: 'Urgent note',
    body: 'Check node g500',
  });
  await handleInbound(adminFallback.message, envBrokenAI);
  assert.equal(adminFallback.forwarded.length, 0);
  const saved = sqlBroken.prepare('SELECT subject, status FROM superagent_inbox').get() as any;
  assert.equal(saved?.subject, 'Urgent note');
  assert.equal(saved?.status, 'pending');
});

test('supports @cf/cloudflare/clef-flash and typesafe/jev on Workers AI and validates bad payloads', async () => {
  const input: CatchAllTriageInput = {
    recipientLocal: 'info',
    envelopeFrom: 'x@example.com',
    headerFrom: 'x@example.com',
    verified: true,
    subject: 'Hi',
    body: 'Test',
    isForwarded: false,
    attachmentNames: [],
    user: null,
    isMarketingContact: false,
    candidateProjects: [{ id: 'p1', slug: 's1', name: 'S1', repo: null, brief: null }],
  };

  const flashInput = buildDecisionModelInput(input, '@cf/cloudflare/clef-flash');
  assert.equal(flashInput.model, 'clef-flash');
  assert.equal('project_slug' in flashInput.questions, false);

  const jevInput = buildDecisionModelInput(input, 'typesafe/jev');
  assert.equal('model' in jevInput, false);

  const badAI = mockAI({ work_request: { noul: 0.9 } });
  const { env: badEnv } = fixture({ AI: badAI.AI });
  const badRes = await askDecisionModelForEmail(badEnv, input);
  assert.equal(badRes.ok, false);

  const goodAI = mockAI({
    work_request: { noul: 0.1 },
    outreach_reply: { noul: 0.85 },
    technical_or_ops: { noul: 0.1 },
    unsolicited_spam: { noul: 0.05 },
  });
  const { env: jevEnv } = fixture({ AI: goodAI.AI, EMAIL_TRIAGE_MODEL: 'typesafe/jev' });
  const verdict: EmailTriageVerdict = {
    workRequest: 0.1,
    outreachReply: 0.85,
    technicalOrOps: 0.1,
    unsolicitedSpam: 0.05,
    mentionsProject: null,
    projectSlug: null,
    projectConfidence: null,
    model: 'typesafe/jev',
  };
  assert.equal(decideCatchAllRoute(input, verdict, jevEnv).channel, 'marketing');

  const full = await triageCatchAllEmail(jevEnv, input);
  assert.equal(full.channel, 'marketing');
  assert.equal(full.mode, 'workers_ai');
  assert.equal(goodAI.calls[0].model, 'typesafe/jev');
});

test('admin email saves Message-ID and POST /admin/superagent/inbox/:id/reply sends threaded reply via MAILER', async () => {
  const { AI } = mockAI({
    work_request: { noul: 0.1 },
    outreach_reply: { noul: 0.02 },
    technical_or_ops: { noul: 0.1 },
    unsolicited_spam: { noul: 0.01 },
  });
  const { sql, env, sentMails } = fixture({ AI });
  const { message } = makeRawEmail({
    from: 'malipetek@gmail.com',
    to: 'portal@ptechsolutions.net',
    subject: 'test',
    body: 'reply with ok',
    extraHeaders: ['Message-ID: <msg-123@mail.gmail.com>'],
  });
  await handleInbound(message, env);

  const row = sql.prepare('SELECT id, message_id FROM superagent_inbox').get() as any;
  assert.equal(row?.message_id, '<msg-123@mail.gmail.com>');

  // Seed an admin session token to call POST /admin/superagent/inbox/:id/reply
  const token = 'test-admin-session-token';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const tokenHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  sql.prepare('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(tokenHash, 'u-admin', 100, Math.floor(Date.now() / 1000) + 3600);

  const res = await portal.request(
    `/admin/superagent/inbox/${row.id}/reply`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'ok' }),
    },
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.ok, true);
  assert.equal(body.to, 'malipetek@gmail.com');
  assert.equal(body.subject, 'Re: test');

  const mail = sentMails.find((s) => s.binding === 'MAILER')?.m;
  assert.ok(mail);
  assert.equal(mail.to, 'malipetek@gmail.com');
  assert.equal(mail.subject, 'Re: test');
  assert.equal(mail.text, 'ok');
  assert.equal(mail.replyTo, 'portal@ptechsolutions.net');
  assert.deepEqual(mail.headers, {
    'In-Reply-To': '<msg-123@mail.gmail.com>',
    References: '<msg-123@mail.gmail.com>',
  });

  const updated = sql.prepare('SELECT replied_at, reply_body, status FROM superagent_inbox WHERE id = ?').get(row.id) as any;
  assert.ok(updated.replied_at > 0);
  assert.equal(updated.reply_body, 'ok');
  assert.equal(updated.status, 'started');
});

/* ————— target choice: Clef picks Ali's inbox, Akif's inbox, or a ticket ————— */

const targetAnswers = (target: string, confidence: number) => ({
  target: {
    type: 'choice',
    choice: target,
    probabilities:
      target === 'malipetek@gmail.com'
        ? { 'malipetek@gmail.com': 0.6589, 'mapetek@gmail.com': 0.1531, ticket: 0.188 }
        : { 'malipetek@gmail.com': 0.0511, 'mapetek@gmail.com': 0.9232, ticket: 0.0257 },
    confidence,
  },
});

test('the Clef payload gives the model the people it routes to and a three-way target choice', () => {
  const input: CatchAllTriageInput = {
    recipientLocal: 'random',
    envelopeFrom: 'malipetek2@gmail.com',
    headerFrom: '"mali petek" <malipetek2@gmail.com>',
    verified: true,
    subject: 'message',
    body: 'muhammet',
    isForwarded: false,
    attachmentNames: [],
    user: { id: 'u-client', email: 'client@acme.com', role: 'client' },
    isMarketingContact: false,
    candidateProjects: [],
  };
  const payload = buildDecisionModelInput(input, '@cf/cloudflare/clef', { ali: 'malipetek@gmail.com', akif: 'mapetek@gmail.com' });
  assert.match(String(payload.state.people), /Muhammet Ali Petek/);
  assert.match(String(payload.state.people), /muhammet@ptechsolutions\.net/);
  assert.match(String(payload.state.people), /Akif/);
  assert.equal(payload.questions.target.type, 'choice');
  assert.deepEqual(Object.keys(payload.questions.target.criteria).sort(), ['malipetek@gmail.com', 'mapetek@gmail.com', 'ticket']);
  assert.match(String(payload.questions.target.criteria['malipetek@gmail.com']), /Muhammet/);
  assert.match(String(payload.questions.target.criteria['mapetek@gmail.com']), /Akif/);
});

test('the target choice is honoured on its top option even when Clef confidence is low (0.25)', () => {
  const input: CatchAllTriageInput = {
    recipientLocal: 'random',
    envelopeFrom: 'malipetek2@gmail.com',
    headerFrom: '"mali petek" <malipetek2@gmail.com>',
    verified: true,
    subject: 'message',
    body: 'muhammet',
    isForwarded: false,
    attachmentNames: [],
    user: { id: 'u-client', email: 'client@acme.com', role: 'client' },
    isMarketingContact: false,
    candidateProjects: [],
  };
  const { env } = fixture();
  const base: EmailTriageVerdict = {
    workRequest: 0.2494,
    outreachReply: 0.05,
    technicalOrOps: 0.08,
    unsolicitedSpam: 0.2614,
    mentionsProject: null,
    projectSlug: null,
    projectConfidence: null,
    model: 'clef',
  };

  // The real shape of the 'muhammet' email: top option Ali, confidence only 0.25.
  const ali = decideCatchAllRoute(input, { ...base, target: 'malipetek@gmail.com', targetConfidence: 0.2494 }, env);
  assert.equal(ali.channel, 'forward_ops');
  assert.equal(ali.target, 'malipetek@gmail.com');
  assert.equal(ali.reason, 'decision_target_ali');

  const akif = decideCatchAllRoute(input, { ...base, target: 'mapetek@gmail.com', targetConfidence: 0.1428 }, env);
  assert.equal(akif.channel, 'forward_general');
  assert.equal(akif.target, 'mapetek@gmail.com');
  assert.equal(akif.reason, 'decision_target_akif');

  // A verified portal client whose email Clef marks as a ticket becomes one, low confidence or not.
  const ticket = decideCatchAllRoute(input, { ...base, target: 'ticket', targetConfidence: 0.4493, workRequest: 0.9 }, env);
  assert.equal(ticket.channel, 'ticket');
  assert.equal(ticket.reason, 'decision_target_ticket');

  // A ticket pick from an unverified sender cannot file a ticket: the work request goes to Ali.
  const unverified = { ...input, verified: false, user: null };
  const fallback = decideCatchAllRoute(
    unverified,
    { ...base, target: 'ticket', targetConfidence: 0.5, workRequest: 0.86, unsolicitedSpam: 0.05 },
    env,
  );
  assert.equal(fallback.channel, 'forward_ops');
  assert.equal(fallback.target, 'malipetek@gmail.com');
});

test('muhammet in the body reaches Ali through the whole inbound path (real low-confidence choice)', async () => {
  const { AI } = mockAI({
    work_request: { noul: 0.2494 },
    outreach_reply: { noul: 0.05 },
    technical_or_ops: { noul: 0.08 },
    unsolicited_spam: { noul: 0.2614 },
    mentions_project: { noul: 0.05 },
    project_slug: { choice: 'acme-app', confidence: 0.2 },
    ...targetAnswers('malipetek@gmail.com', 0.2395),
  });
  const { env, sentMails } = fixture({ AI });
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'client@acme.com',
    to: 'random@ptechsolutions.net',
    subject: 'message',
    body: 'muhammet',
  });
  await handleInbound(message, env);
  assert.deepEqual(forwardTargets(sentMails, forwarded), ['malipetek@gmail.com']);
  assert.equal(rejected.length, 0);
});

test('a verified client work request is a ticket when Clef picks ticket; Akif keeps general mail', async () => {
  const { AI } = mockAI({
    work_request: { noul: 0.98 },
    outreach_reply: { noul: 0.02 },
    technical_or_ops: { noul: 0.1 },
    unsolicited_spam: { noul: 0.06 },
    mentions_project: { noul: 0.9 },
    project_slug: { choice: 'acme-app', confidence: 0.9 },
    target: { type: 'choice', choice: 'ticket', probabilities: { 'malipetek@gmail.com': 0.07, 'mapetek@gmail.com': 0.01, ticket: 0.92 }, confidence: 0.78 },
  });
  const { sql, env } = fixture({ AI });
  const { message, forwarded } = makeRawEmail({
    from: 'client@acme.com',
    to: 'random@ptechsolutions.net',
    subject: 'Website fix',
    body: 'Please fix the broken header on our website.',
  });
  await handleInbound(message, env);
  assert.equal(forwarded.length, 0);
  const ticket = sql.prepare('SELECT user_id, project_id, status FROM tickets').get() as any;
  assert.equal(ticket?.user_id, 'u-client');
  assert.equal(ticket?.project_id, 'p-app');
  assert.equal(ticket?.status, 'new');

  const { AI: akifAI } = mockAI({
    work_request: { noul: 0.03 },
    outreach_reply: { noul: 0.1 },
    technical_or_ops: { noul: 0.02 },
    unsolicited_spam: { noul: 0.1 },
    ...targetAnswers('mapetek@gmail.com', 0.92),
  });
  const { env: akifEnv, sentMails: akifMails } = fixture({ AI: akifAI });
  const partner = makeRawEmail({
    from: 'partner@agency.example',
    to: 'random@ptechsolutions.net',
    subject: 'Partnership coffee next week?',
    body: 'Hi Akif, would love to meet about collaborating on local clients.',
  });
  await handleInbound(partner.message, akifEnv);
  assert.deepEqual(forwardTargets(akifMails, partner.forwarded), ['mapetek@gmail.com']);
});

test('the strict spam drop runs before the target pick, so spam never rides the choice into an inbox', async () => {
  const { AI } = mockAI({
    work_request: { noul: 0.03 },
    outreach_reply: { noul: 0.02 },
    technical_or_ops: { noul: 0.01 },
    unsolicited_spam: { noul: 0.96 },
    ...targetAnswers('malipetek@gmail.com', 0.9),
  });
  const { env } = fixture({ AI });
  const { message, forwarded } = makeRawEmail({
    from: 'promo@seo-blast.biz',
    to: 'info@ptechsolutions.net',
    subject: 'Buy 10,000 backlinks today!!!',
    body: 'Guaranteed #1 Google ranking click here now.',
  });
  await handleInbound(message, env);
  assert.equal(forwarded.length, 0);
});

test('a catch-all forward goes out as a Fwd: mail from portal@ with Reply-To the original sender', async () => {
  const { AI } = mockAI({
    work_request: { noul: 0.25 },
    outreach_reply: { noul: 0.05 },
    technical_or_ops: { noul: 0.08 },
    unsolicited_spam: { noul: 0.2 },
    mentions_project: { noul: 0.05 },
    project_slug: { choice: 'acme-app', confidence: 0.2 },
    ...targetAnswers('malipetek@gmail.com', 0.24),
  });
  const { env, sentMails } = fixture({ AI });
  const { message, forwarded } = makeRawEmail({
    from: 'client@acme.com',
    to: 'random@ptechsolutions.net',
    subject: 'hello there',
    body: 'hey muhammet i need to talk to u',
  });
  await handleInbound(message, env);
  // No bare message.forward(): the forward goes out as our own authenticated mail.
  assert.equal(forwarded.length, 0);
  const fwd = sentMails.find((s) => s.binding === 'MAILER' && /^Fwd:/i.test(String(s.m?.subject ?? '')));
  assert.ok(fwd, 'a Fwd: mail was sent through the portal mailer');
  assert.equal(fwd.m.to, 'malipetek@gmail.com');
  assert.equal(fwd.m.subject, 'Fwd: hello there');
  assert.equal(fwd.m.from.email, 'portal@ptechsolutions.net');
  assert.equal(fwd.m.replyTo, 'client@acme.com');
  assert.match(fwd.m.text, /hey muhammet i need to talk to u/);
  assert.match(fwd.m.text, /random@ptechsolutions\.net/);
});

test('when the mailer is missing the forward falls back to message.forward so mail is never lost', async () => {
  const { AI } = mockAI({
    work_request: { noul: 0.25 },
    outreach_reply: { noul: 0.05 },
    technical_or_ops: { noul: 0.08 },
    unsolicited_spam: { noul: 0.2 },
    ...targetAnswers('malipetek@gmail.com', 0.24),
  });
  const { env } = fixture({ AI, MAILER: undefined });
  const { message, forwarded } = makeRawEmail({
    from: 'client@acme.com',
    to: 'random@ptechsolutions.net',
    subject: 'hello there',
    body: 'hey muhammet i need to talk to u',
  });
  await handleInbound(message, env);
  assert.deepEqual(forwarded, ['malipetek@gmail.com']);
});

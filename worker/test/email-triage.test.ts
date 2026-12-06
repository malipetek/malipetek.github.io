import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  askJevForEmail,
  buildSystemOneRequest,
  decideCatchAllRoute,
  triageCatchAllEmail,
  type CatchAllTriageInput,
  type EmailTriageVerdict,
} from '../src/emailTriage.ts';
import { handleInbound } from '../src/inbound.ts';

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
    REPLY_ADDRESS: 'reply@ptechsolutions.net',
    PORTAL_FROM_EMAIL: 'portal@ptechsolutions.net',
    MARKETING_FROM_EMAIL: 'hello@ptechsolutions.net',
    PORTAL_URL: 'https://ptechsolutions.net',
    SITE_URL: 'https://malipetek.dev',
    SESSION_SECRET: 'test-session-secret',
    TYPESAFE_API_KEY: 'ts_test_key',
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

function mockJevFetch(answers: Record<string, unknown>, status = 200) {
  const calls: any[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null, auth: (init?.headers as any)?.authorization });
    if (status !== 200) return new Response('upstream error', { status });
    return new Response(JSON.stringify({ model: 'jev-latest', answers }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

test('forwarded email from verified admin to portal@ creates D1 ticket with full forwarded body and matched project', async () => {
  const { sql, env } = fixture();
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

  const { fetchImpl, calls } = mockJevFetch({
    work_request: { noul: 0.94 },
    outreach_reply: { noul: 0.02 },
    technical_or_ops: { noul: 0.45 },
    unsolicited_spam: { noul: 0.01 },
    mentions_project: { noul: 0.91 },
    project_slug: { choice: 'acme-app', confidence: 0.89 },
  });

  await handleInbound(message, env, { triageFetch: fetchImpl });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.state.is_forwarded, true);
  assert.ok(calls[0].body.questions.project_slug);
  assert.equal(forwarded.length, 0);
  assert.equal(rejected.length, 0);

  const ticket = sql.prepare('SELECT id, user_id, project_id, title, status FROM tickets').get() as any;
  assert.ok(ticket);
  assert.equal(ticket.user_id, 'u-admin');
  assert.equal(ticket.project_id, 'p-app');
  assert.equal(ticket.title, 'Checkout button broken on mobile');
  assert.equal(ticket.status, 'new');

  const msg = sql.prepare('SELECT body FROM ticket_messages WHERE ticket_id = ?').get(ticket.id) as any;
  assert.match(msg.body, /checkout button on the Acme Mobile App/i);
});

test('unknown external sender asking for work NEVER creates a D1 ticket and forwards safely to Ali', async () => {
  const { sql, env } = fixture();
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'founder@newcompany.io',
    to: 'portal@ptechsolutions.net',
    subject: 'Need help fixing our Shopify checkout',
    body: 'We need someone to fix our checkout bug this week.',
  });

  const { fetchImpl } = mockJevFetch({
    work_request: { noul: 0.92 },
    outreach_reply: { noul: 0.1 },
    technical_or_ops: { noul: 0.25 },
    unsolicited_spam: { noul: 0.03 },
  });

  await handleInbound(message, env, { triageFetch: fetchImpl });

  const count = (sql.prepare('SELECT COUNT(*) AS n FROM tickets').get() as any).n;
  assert.equal(count, 0);
  assert.deepEqual(forwarded, ['malipetek@gmail.com']);
  assert.equal(rejected.length, 0);
});

test('known marketing contact replying to arbitrary catch-all address routes directly to marketing with zero Jev calls', async () => {
  const { sql, env } = fixture();
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'lead@shop.example',
    to: 'sales@ptechsolutions.net',
    subject: 'Re: Your website',
    body: 'Please unsubscribe me from this list.',
  });

  const { fetchImpl, calls } = mockJevFetch({});
  await handleInbound(message, env, { triageFetch: fetchImpl });

  assert.equal(calls.length, 0);
  assert.equal(forwarded.length, 0);
  assert.equal(rejected.length, 0);
  const contact = sql.prepare('SELECT status FROM marketing_contacts WHERE email = ?').get('lead@shop.example') as any;
  assert.equal(contact.status, 'opted_out');
});

test('technical/billing email with Auto-Submitted: auto-generated is NOT dropped and forwards to Ali', async () => {
  const { env } = fixture();
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'billing@cloudflare.com',
    to: 'billing@ptechsolutions.net',
    subject: 'Your December invoice is ready',
    body: 'Invoice #4821 for Cloudflare Workers paid automatically.',
    extraHeaders: ['Auto-Submitted: auto-generated', 'Precedence: bulk'],
  });

  const { fetchImpl } = mockJevFetch({
    work_request: { noul: 0.05 },
    outreach_reply: { noul: 0.01 },
    technical_or_ops: { noul: 0.95 },
    unsolicited_spam: { noul: 0.02 },
  });

  await handleInbound(message, env, { triageFetch: fetchImpl });

  assert.deepEqual(forwarded, ['malipetek@gmail.com']);
  assert.equal(rejected.length, 0);
});

test('strict vacation auto-responder on catch-all is dropped safely', async () => {
  const { env } = fixture();
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'someone@example.com',
    to: 'info@ptechsolutions.net',
    subject: 'Out of office',
    body: 'I am away until Monday.',
    extraHeaders: ['Auto-Submitted: auto-replied'],
  });

  const { fetchImpl, calls } = mockJevFetch({});
  await handleInbound(message, env, { triageFetch: fetchImpl });

  assert.equal(calls.length, 0);
  assert.equal(forwarded.length, 0);
  assert.equal(rejected.length, 0);
});

test('general business email routes to Akif catch-all destination', async () => {
  const { env } = fixture();
  const { message, forwarded, rejected } = makeRawEmail({
    from: 'partner@agency.example',
    to: 'info@ptechsolutions.net',
    subject: 'Partnership coffee next week?',
    body: 'Hi team, would love to meet up and talk about collaborating on local clients.',
  });

  const { fetchImpl } = mockJevFetch({
    work_request: { noul: 0.12 },
    outreach_reply: { noul: 0.18 },
    technical_or_ops: { noul: 0.08 },
    unsolicited_spam: { noul: 0.05 },
  });

  await handleInbound(message, env, { triageFetch: fetchImpl });

  assert.deepEqual(forwarded, ['mapetek@gmail.com']);
  assert.equal(rejected.length, 0);
});

test('high-confidence spam from unknown sender is dropped while borderline spam still forwards safely', async () => {
  const { env } = fixture();

  const spam = makeRawEmail({
    from: 'promo@seo-blast.biz',
    to: 'info@ptechsolutions.net',
    subject: 'Buy 10,000 backlinks today!!!',
    body: 'Guaranteed #1 Google ranking click here now.',
  });
  const spamJev = mockJevFetch({
    work_request: { noul: 0.03 },
    outreach_reply: { noul: 0.02 },
    technical_or_ops: { noul: 0.01 },
    unsolicited_spam: { noul: 0.96 },
  });
  await handleInbound(spam.message, env, { triageFetch: spamJev.fetchImpl });
  assert.equal(spam.forwarded.length, 0);
  assert.equal(spam.rejected.length, 0);

  const borderline = makeRawEmail({
    from: 'hello@newsletter.example',
    to: 'info@ptechsolutions.net',
    subject: 'Monthly founder update',
    body: 'Here is our monthly update.',
  });
  const borderlineJev = mockJevFetch({
    work_request: { noul: 0.05 },
    outreach_reply: { noul: 0.05 },
    technical_or_ops: { noul: 0.05 },
    unsolicited_spam: { noul: 0.78 },
  });
  await handleInbound(borderline.message, env, { triageFetch: borderlineJev.fetchImpl });
  assert.deepEqual(borderline.forwarded, ['mapetek@gmail.com']);
});

test('DMARC aggregate report on catch-all routes deterministically to marketing without calling Jev', async () => {
  const { sql, env } = fixture();
  const { message, forwarded } = makeRawEmail({
    from: 'noreply-dmarc-support@google.com',
    to: 'dmarc@ptechsolutions.net',
    subject: 'Report domain: ptechsolutions.net Submitter: google.com',
    body: 'DMARC aggregate XML attached.',
  });

  const { fetchImpl, calls } = mockJevFetch({});
  await handleInbound(message, env, { triageFetch: fetchImpl });

  assert.equal(calls.length, 0);
  assert.equal(forwarded.length, 0);
  const ev = sql.prepare("SELECT kind FROM marketing_events WHERE kind = 'dmarc_report'").get() as any;
  assert.equal(ev?.kind, 'dmarc_report');
});

test('fail-safe: TypeSafe HTTP 500 or missing TYPESAFE_API_KEY NEVER drops mail and falls back cleanly', async () => {
  const { env: envNoKey } = fixture({ TYPESAFE_API_KEY: undefined });
  const general = makeRawEmail({
    from: 'customer@example.com',
    to: 'anything@ptechsolutions.net',
    subject: 'Quick question',
    body: 'Hello, do you build custom web apps?',
  });
  await handleInbound(general.message, envNoKey);
  assert.deepEqual(general.forwarded, ['mapetek@gmail.com']);
  assert.equal(general.rejected.length, 0);

  const { env: envWithKey } = fixture();
  const ops = makeRawEmail({
    from: 'alerts@github.com',
    to: 'ops@ptechsolutions.net',
    subject: 'Security alert',
    body: 'Dependabot found a vulnerability.',
  });
  const failing = mockJevFetch({}, 500);
  await handleInbound(ops.message, envWithKey, { triageFetch: failing.fetchImpl });
  assert.deepEqual(ops.forwarded, ['malipetek@gmail.com']);
  assert.equal(ops.rejected.length, 0);
});

test('askJevForEmail validates response payload and buildSystemOneRequest omits project_slug for unknown senders', async () => {
  const { env } = fixture();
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
  const req = buildSystemOneRequest(input);
  assert.equal('project_slug' in req.questions, false);

  const badFetch = mockJevFetch({ work_request: { noul: 0.9 } });
  const res = await askJevForEmail(env, input, { fetchImpl: badFetch.fetchImpl });
  assert.equal(res.ok, false);

  const verdict: EmailTriageVerdict = {
    workRequest: 0.1,
    outreachReply: 0.85,
    technicalOrOps: 0.1,
    unsolicitedSpam: 0.05,
    mentionsProject: null,
    projectSlug: null,
    projectConfidence: null,
    model: 'jev-latest',
  };
  const decision = decideCatchAllRoute(input, verdict, env);
  assert.equal(decision.channel, 'marketing');

  const full = await triageCatchAllEmail(env, input, {
    fetchImpl: mockJevFetch({
      work_request: { noul: 0.1 },
      outreach_reply: { noul: 0.85 },
      technical_or_ops: { noul: 0.1 },
      unsolicited_spam: { noul: 0.05 },
    }).fetchImpl,
  });
  assert.equal(full.channel, 'marketing');
  assert.equal(full.mode, 'jev');
});

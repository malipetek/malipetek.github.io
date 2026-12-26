# B1 — bots runtime spike

Spike code for `docs/bots/spike.md` (ptechsolutions-site). **Not deployed, no
routes, no production changes.** It answers the runtime questions in
`docs/bots/2026-12-26-bots.md`: Think streaming, service-binding routing,
BYO AI Gateway, Web Push, visitor isolation.

```
src/agent.ts            BotAgent extends Think (streaming, sessions) + push + getModel()
src/index.ts            the bots Worker: cookie → DO name, no routeAgentRequest
src/visitor.ts          signed HttpOnly visitor cookie (HMAC) + derived DO name
src/client.tsx          minimal useAgentChat client + notification opt-in (B0 replaces the UI)
public/sw.js            push → showNotification; notificationclick → focus / open chat
public/*                index.html, manifest, icon, built app.js (gitignored; build it)
fixtures/sites-worker/  malipetek-sites-shaped facade: bot host → BOTS service binding
test/*.test.ts          visitor, createAI gateway fixture, web-push crypto + sw.js handlers
test/e2e.mjs            two-config wrangler dev: host routing, WS chat, isolation, persistence
test/browser-e2e.mjs    real Chrome: useAgentChat, FCM push, notificationclick handler
```

## Run

```bash
cd spikes/bots-runtime
pnpm install --ignore-workspace
node scripts/build-client.mjs               # public/app.js (esbuild)
cp .dev.vars.example .dev.vars && edit      # generate VAPID keys; SESSION_SECRET
pnpm typecheck && pnpm test                 # 12 unit tests, no network
pnpm test:e2e                               # spawns wrangler dev (2 configs), localhost only
pnpm test:browser                           # Chrome + network to FCM (creates a throwaway profile)
```

`pnpm dev` runs the pair as `wrangler dev -c fixtures/sites-worker/wrangler.jsonc -c wrangler.jsonc`.
Send the host header as in the e2e test; for a browser use `http://spike.localhost:<port>/`
(a `.dev` host is HSTS-preloaded and a *.localhost origin is a secure context).

## Versions that matter

Node 22.19.0 · pnpm 9.4.0 · wrangler 4.132.0 (workerd's cap is compatibility_date
2026-09-22, so both configs use 2026-09-01 like the repo) · agents 0.38.1 ·
@cloudflare/think 0.26.1 · ai 7.1.20 · @ai-sdk/react 4.0.216 · @ai-sdk/provider
4.0.43 · zod 4.6.7 · react/react-dom 19.3.1 · @cloudflare/computer 0.10.0 ·
web-push 4.0.0 · @cloudflare/workers-types 5.20261223.1 · typescript 7.0.2.

`.dev.vars` and `node_modules` are gitignored. Never commit a CF token.

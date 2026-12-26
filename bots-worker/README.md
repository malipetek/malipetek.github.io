# ptechsolutions-bots — B2 walking skeleton + B3 reply notifications + B4 BYO gateway + workflow v1

The bot runtime for `<slug>.ptechsolutions.dev` and `<slug>--preview.ptechsolutions.dev`.
It has **no route and no workers.dev URL**: `malipetek-sites` owns the wildcard and
forwards every request on a bot host over the `BOTS` service binding, after
overwriting `x-ptech-bot` / `x-ptech-bot-channel` from the host itself.

```
browser ── *.ptechsolutions.dev ──▶ malipetek-sites ──BOTS──▶ ptechsolutions-bots
                                                              ├─ D1 bots row → channel pointer
                                                              ├─ R2 bots/<slug>/deploys/<id>/manifest.json + blobs/<sha>
                                                              ├─ BotAgent   (Think DO, one per conversation)
                                                              └─ BotDirectory (DO, per bot+channel+visitor)
```

## What is here

| Path | What |
| --- | --- |
| `src/index.ts` | Worker fetch: `/api/*`, static shell from R2, chat WebSocket handoff to a Think DO |
| `src/agent.ts` | `BotAgent extends Think<Env>` — one conversation; `setManifest`, `getModel` (demo or per-bot gateway), `getSystemPrompt`, `getTools`, `beforeTurn`, `wipe` |
| `src/directory.ts` | `BotDirectory` DO — conversation list, per-visitor push subscriptions, rate buckets |
| `src/push.ts` | B3 preview text, §3.4 payload, VAPID options, delivery + 404/410 pruning |
| `src/visitor.ts` | `__Host-pt_bot_vid` signed cookie, secret-independent DO names, rotation support |
| `src/csrf.ts` | same-origin/`Sec-Fetch-Site` + JSON content-type checks and bounded JSON reads |
| `src/limits.ts` | B2R abuse/daily limits, message/context caps and chat-frame validation |
| `../../shared/slugs.ts` | one slug rule set for sites + bots (min 3, no `--`, reserved labels) |
| `src/manifest.ts` | `BotManifest` shape incl. B4 gateway binding + workflow, validation, `publicConfig` (no prompt/model/workflow) |
| `src/gateway.ts` | B4 per-bot gateway credential store: AES-256-GCM encrypt/decrypt, status, set/rotate/delete helpers |
| `src/workflow.ts` | B4 bounded workflow v1: validate `workflow.tools`/`knowledge`, `knowledge_search` search + `workflowTools` |
| `src/client/tool-parts.ts` | pure UIMessage tool-part views for the truthful tool-step UI |
| `manifest/poppy.json` | the first bot; manifest v1 (demo, chat-only) |
| `manifest/waffle.json` | B4 test fixture: different output/seed, gateway binding + knowledge_search (never seeded in production) |
| `template/` | `index.html` (%%tokens%%), `app.css` (B0 mock styles), `sw.js` (app-shell cache), fonts |
| `src/client/` | React 19 chat UI: `useAgentChat`, safe GFM markdown, install sheet, theme, history |
| `src/client/notifications.tsx` | B3 bell panel: default / granted / paused / denied / unsupported / needs-install |
| `scripts/build.mjs` | manifest → `build/<slug>/site` + deploy manifest; icons via the B0 Sigil generator |
| `scripts/bots.mjs` | `seed`, `build`, `deploy`, `promote`, `rollback`, `status`; B4 `gateway set/rotate/status/clear` (token from env/stdin only) |
| `scripts/deploy-integrity.mjs` | deploy-id recompute/verify + blob-presence helpers |
| `scripts/sigil.cjs` | copy of the B0 Familiar icon generator (docs/bots/mock/sigil.js) |
| `worker/migrations/0071_bots.sql` | `bots`, `bot_deploys`, slug-collision triggers with `sites` |
| `worker/migrations/0072_bot_gateway_credentials.sql` | B4 encrypted per-bot gateway credential binding (keyed by bot slug) |
| `worker/test/bots-routing.test.ts` | sites-worker routing + site regression tests |
| `test/browser-e2e.mjs` | B2 deployed acceptance: chat, reload, installability, isolation, offline, 404 |
| `test/notifications-e2e.mjs` | B3 deployed acceptance (real FCM push, presence gate, click, cold link, states) |
| `test/notifications-closed-tab.mjs` | B3 closed-tab probe: reply push arrives after the last page is closed (6 checks) |
| `test/push.test.ts`, `sw-b3.test.ts`, `push-auth.test.ts` | preview/payload/gating/pruning, service-worker handlers, push API authz |
| `test/routes.test.ts` | full HTTP route tests: authz, CSRF, preview split, traversal, deploy gate, limits, quota |
| `test/slugs.test.ts`, `deploy-integrity.test.ts`, `sw-b2r.test.ts` | shared slug rules, deploy verification, SW install/fetch behavior |
| `test/gateway.test.ts` | B4 encryption/lifecycle, workflow validation + knowledge_search, two-bot gateway URLs/auth, no-leak checks |
| `test/tool-parts.test.ts` | Think tool-part wire shapes (`tool-<name>` + `dynamic-tool`) and truthful states |

## Data

- D1 `bots`: slug, name, manifest JSON, state `ready|paused|failed`, `preview_deploy`, `production_deploy`.
- D1 `bot_deploys`: immutable deploy ledger (`id` = first 32 hex of sha256(manifest.json); B2/B3 16-hex ids remain promotable).
- D1 `bot_gateway_credentials` (0072): one row per bot — binding fields + `token_ciphertext`/`token_iv` (AES-256-GCM, fresh IV, AAD binds slug), version, timestamps. Never a plaintext token.
- R2 (same bucket as sites, **only** `bots/`): `bots/<slug>/deploys/<id>/manifest.json` and `bots/<slug>/blobs/<sha256>`.
  We never read or write `sites/` keys.
- Slugs share one namespace with sites: four SQLite triggers reject a collision in either direction (`0071_bots.sql`).
- Durable Object names come from `doName(slug, channel, visitorId)` — a SHA-256-derived suffix
  independent of `SESSION_SECRET`, so rotating the cookie secret does not move objects. The
  visitor id is the signed `__Host-pt_bot_vid` cookie (host-only, Secure, Path=/, HttpOnly,
  SameSite=Lax) and the client never names an object. Each conversation is
  `v2:channel:slug:<32-char hash>:c:<uuid>`; the directory is `…:dir`. Preview and production
  never share a DO. (B2R reset older `pt_bot_vid`/`v1:` demo visitors once — called out in
  docs/bots/b2r-fixes.md.)

## APIs

- `GET /api/config` — public manifest subset (no system prompt, no model binding).
- `GET|POST /api/session` — issue/verify the signed visitor cookie.
- `/api/conversations` list/create; `/api/conversations/:id` PATCH/DELETE; `/api/conversations/:id/touch` POST.
- `/api/chat/:id` — WebSocket to a `BotAgent` (Think's `useAgentChat` protocol); `/api/chat/:id/get-messages` now forwards Think's persisted-transcript HTTP preload (no longer `[]`); `/api/chat/:id/quota` POST is the turn preflight (non-consuming peek; 429 on per-visitor/IP limits or the daily demo budget). The real `BotAgent.onMessage` consumes those same per-visitor-minute/day and per-IP-minute buckets on each turn (F1/R1).
- `/api/push/key|subscribe|unsubscribe|status|test` — B3: authenticated by the signed visitor cookie; `status?endpoint=` says whether this device's subscription is saved; `test` sends a real VAPID push to this visitor's subscriptions (409 with none, 502 if the push service rejects it).
- `/agents/*` → 404. Anything else → the active channel's immutable deploy (HTML SPA fallback for navigation paths).
- Preview (`--preview`) responses carry `x-robots-tag: noindex`; unknown or not-live bots are a plain 404.

Chat is a `BotAgent` holding one Think conversation. Model routing is per manifest:
**demo** (`provider: "cloudflare-workers-ai"`, `mode: "demo"`) uses PTech's `env.AI` Workers AI
binding for Poppy; **BYO** (`provider: "cloudflare-ai-gateway"`) uses the per-bot credential row
and `createAI({accountId, apiToken, gateway})(model)`, resolved on each request from the
encrypted record. A missing/bad/mismatched credential is an honest safe error — there is **no
fallback** to PTech's AI binding. The token is decrypted only server-side at the model call and
never appears in `/api/config`, manifests, logs or built assets. `manifest.model.apiTokenRef`
is only a symbolic reference. `/api/chat/:id/quota` returns 503 with safe copy when the gateway
credential is not ready; the global demo daily budget / `BOT_DEMO_DISABLED` apply only to the
demo provider (per-visitor/IP/burst limits still apply to all).

## Commands

```sh
cd bots-worker
pnpm install --ignore-workspace --frozen-lockfile
pnpm typecheck && pnpm test            # unit (no network)
node scripts/bots.mjs seed poppy       # upsert the D1 bots row (CF_API_TOKEN needed)
node scripts/build.mjs poppy           # build/<slug>/site + manifest.json; needs Chrome for PNG icons
node scripts/bots.mjs deploy poppy --channel preview   # upload immutable blobs/manifest, move preview pointer
node scripts/bots.mjs promote poppy <deployId> --channel production
node scripts/bots.mjs rollback poppy <deployId>         # same: move the production pointer only
node scripts/bots.mjs status poppy
node scripts/build.mjs waffle          # second manifest fixture (gateway + knowledge_search)
node scripts/bots.mjs gateway status poppy
# safe token entry: hidden read, never typed on the command line (no history/ps e leak)
read -rs BOT_GATEWAY_TOKEN && export BOT_GATEWAY_TOKEN
node scripts/bots.mjs gateway set poppy
unset BOT_GATEWAY_TOKEN
node scripts/bots.mjs gateway rotate poppy < token.txt   # content on stdin, not argv
node scripts/bots.mjs gateway clear poppy
pnpm test:browser                      # deployed acceptance; needs Chrome + network
```

`CF_API_TOKEN` (or `CLOUDFLARE_API_TOKEN`) needs D1 Edit + R2 write for the deploy scripts.
`CF_ACCOUNT_ID` defaults to the account in `wrangler.jsonc`. `scripts/build.mjs` uses Playwright's
installed Chrome (`CHROME_PATH` to override) to rasterise the generated SVGs; no browser download.
B4 gateway CLI needs the same `BOT_SECRET_KEY` as the Worker plus a token from
`BOT_GATEWAY_TOKEN` or stdin (never argv). Never write `BOT_GATEWAY_TOKEN=<value> node …` or put
the token on a command line: shell history and `ps e` can see it. Use the hidden `read -s` form
above (or stdin), then `unset` it. `gateway clear` only removes this Worker's copy; to actually
revoke credentials, delete the token at Cloudflare **AI Gateway → Settings → Authenticated
Gateway** too (and likewise delete an old token after a rotate). B4R/P1 applies rotation/clear to
already-open conversations before their next turn.

### Deploy order (B2)

1. Apply D1 migration `0071_bots.sql` (`wrangler d1 migrations apply malipetek-portal --remote`).
2. `wrangler deploy` in `bots-worker/` — the Worker has no targets yet; it is reached only by binding.
3. `node scripts/bots.mjs seed poppy`, then `build` → `deploy --channel preview`.
4. `wrangler deploy` in `sites-worker/` — adds the `BOTS` service binding and the bot-host forward
   (before the GET/HEAD 405 gate). Site rows/slugs are untouched; a missing `bots` table falls through.
5. `promote … --channel production` after checking the preview.

Secrets are Worker secrets (`wrangler secret bulk`): `SESSION_SECRET`, `VAPID_PUBLIC_KEY`,
`VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `BOT_SECRET_KEY` (B4 at-rest key; >=32 chars random,
never reuse SESSION_SECRET). The FCM/VAPID three are only used by the B3 push seam.
B2's deploy is a local `wrangler deploy` from a clean worktree — there is still no Workers Builds
entry for `ptechsolutions-bots` (owner follow-up).

### Rebuilding / rollback

Every build gets a new manifest sha → new deploy id; old manifests/blobs stay in R2. Rolling the
production pointer forward/back is one D1 UPDATE (`promote` / `rollback`), verified in B2:
`b36224f04e928e1f` → `a95a97c85c3ceadd` (rollback) → back; later builds `4f05c00bbd869b48` →
`199a1b51db2d1c12` etc. The `bots` row's pointers are the single source of truth for each channel.

## B4 — BYO Cloudflare AI Gateway + manifest workflow slots (shipped 2026-12-26)

- **Credential store** — D1 `bot_gateway_credentials` (0072): slug-keyed accountId, gateway,
  model, apiTokenRef, AES-256-GCM ciphertext + per-write random 96-bit IV (AAD binds slug),
  version, timestamps. Key = SHA-256 of dedicated Worker secret `BOT_SECRET_KEY` (>=32 chars).
  `set`/`rotate` bump version; `clear` deletes. CLI `gateway set|rotate|status|clear <slug>`
  reads the token from `BOT_GATEWAY_TOKEN` or stdin only and prints safe status only.
- **Per-bot runtime** — manifest `model.provider: "cloudflare-ai-gateway"` requires
  `accountId`, `gateway`, `model`, `apiTokenRef`. `index.ts` checks the credential against
  the manifest and decrypts (server side) for readiness; the DO stores only the encrypted
  envelope; `BotAgent.getModel()` decrypts per call and calls
  `createAI({accountId, apiToken, gateway})(model)`. Two bots' account/gateway/model/token
  never mix; no fallback to `env.AI`. Missing/mismatch/wrong-key/gateway failure → safe error.
- **Workflow v1** — `workflow.tools` allowlist only `knowledge_search`;
  `workflow.knowledge` ≤20 entries, title ≤120, text ≤1200, total ≤12000 chars; schedules
  must be absent/[]; unknown tools/shape rejected by manifest + build/seed. Entries
  are **never** in the system prompt; only `knowledge_search` returns up to 3 bounded
  snippets. `getTools()` exposes it only when listed; `beforeTurn()` sets `activeTools` to
  the manifest allowlist and Think's MCP/fetch/workspace built-ins stay unusable.
- **UI** — `src/client/tool-parts.ts` + `ToolActivity` render Think's `tool-<name>` and
  `dynamic-tool` UIMessage parts truthfully: searching → matches count/no match → failed,
  with query and bounded snippet details; no invented reasoning.
- **Fixture** — `manifest/waffle.json` is a second bot (own persona/starters/icon seed,
  gateway binding + two knowledge entries). CI builds both Poppy and Waffle shells.
- **Docs/runbook** — site repo `docs/bots/b4.md` (B4R amendments in `docs/bots/b4r.md`); tests
  in `test/gateway.test.ts`, `test/b4r-credentials.test.ts`, `test/agent-push.test.ts` and
  `test/tool-parts.test.ts`. Live Poppy is still the demo provider.

## B4R — B4 review fixes (shipped 2026-12-26)

- **P1 live credential/manifest generation** — `/api/chat/:id/quota` now calls
  `setManifest` before its early return (and clears the sealed record on a missing/mismatched
  credential 503). More importantly, `BotAgent.onMessage` re-reads the D1 `bots` row + current
  gateway credential **before every turn**, adopts the current manifest/provider/sealed record
  or refuses, and clears a stale `bot_gateway` row on missing/mismatch/wrong-key. An already
  open socket can no longer use a rotated credential, a cleared credential, a demo fallback or
  an old provider. `gatewayForManifest` is the one shared validation used by Worker and DO.
  Tests: `test/b4r-credentials.test.ts` (same DO v1 → v2 headers/token, clear rejects with no
  old-token call, demo↔gateway switch, BOT_SECRET_KEY rotation + re-set), plus the route test
  asserting quota refreshes the DO.
- **P2 push finality** — `isTerminalAssistantMessage` part-order heuristic is removed. BotAgent
  records Think/AI SDK `StepResult.finishReason` in `onStepEnd`; a `tool-calls` step is not
  terminal, any other finish reason is. The ledger claim happens only after that. New
  hook-level `[tool, text]` interim → continuation-final test proves exactly one push for the
  final reply and none for the interim; single-turn, stopped, failed, recovered and approval
  cases remain passing.
- **P3 malformed tool parts** — `toolNameOf` falls back to the static tool name or "unknown"
  for non-string `toolName`; state is normalized; `output.matches` skips null/primitive/array
  entries and placeholders bad titles; `messageToolParts` handles non-array input. No
  persisted UIMessage shape can crash `ToolActivity`. Regression tests in `test/tool-parts.test.ts`.
- **P4 token docs** — README and site `docs/bots/b4.md` now use hidden `read -s`/stdin token
  entry (no inline `BOT_GATEWAY_TOKEN=… node …`), and state that local `gateway clear` does not
  revoke the token at Cloudflare AI Gateway. See the revised runbook in `docs/bots/b4.md`.
- **Deployment / no schema change:** runtime code only; no new migration or Worker secret.

## B3 — reply Web Push (shipped 2026-12-26)

- **UI** — bell in the top bar in every state (`#notifBtn`, `data-notif`), install → bell → New chat
  order. Panel is the B0 popover ≥720 / bottom sheet <720 with heading focus, focus trap,
  Esc/click-outside, focus-return; all §3.3 states and the exact copy: default, granted, paused,
  denied, unsupported, needs-install (Show me how → iOS install sheet), plus inline error rows,
  busy state and the two toasts. Permission is only requested from the "Turn on notifications"
  click; enabling waits for the server to confirm before claiming success.
- **Presence** — the chat pane sends `{"type":"ptech:presence","state":"visible"|"hidden"}` over
  its chat WebSocket on visibilitychange / pagehide / pageshow / open. `BotAgent.onConnect` defaults
  to visible; `onMessage` records the per-connection state via the SDK connection state;
  `onClose` clears it. `onChatResponse` sends only for a normally-completed, non-empty reply with
  no visible connection for that conversation. A `push_ledger(request_id)` row in the DO makes
  it exactly once (including replay after a restart/recovery). Tool-approval parts are gated out.
- **Payload (§3.4)** — exactly `title`, `body`, `icon: /icons/icon-192.png`,
  `badge: /icons/badge-96.png`, `conversationId`, `url: /?c=<id>`. `body` is the plain-text
  preview: markdown syntax removed, tables flattened, links keep labels, images → alt, code
  fences removed, HTML stripped, whitespace collapsed, first 140 chars + `…`, fallback
  `<Bot> replied.`. VAPID details from the existing secrets; `TTL: 86400`, `urgency: normal`, no
  Topic, no `tag` in the payload (SW applies `reply:<conversationId>`), no
  `requireInteraction`/`actions`. 404/410 endpoints are pruned; other failures don't remove them.
- **Service worker** — `push` shows only valid reply/test payloads (`tag: reply:<id>`;
  test uses `test-<timestamp>`), `notificationclick` closes, focuses an existing same-origin
  window and postMessages `{type:"ptech:open-conversation", conversationId, clickId}`; F1/R4
  uses a MessageChannel ack: the page acks from main.tsx's pre-React listener, the SW retries
  (same clickId, 500 ms, up to 16 attempts) only until acked, or opens `url` if no window;
  `pushsubscriptionchange` re-subscribes with `/api/push/key` and saves/removes endpoints.
- **Client open handler** — SW messages queue from first script execution (main.tsx, before
  React), honour `/?c=` cold links with `history.replaceState`, focus `#threadScroll`, fall back
  to the newest chat + polite "That conversation is no longer available." for a deleted one.
  Unsaved drafts are per-conversation sessionStorage and survive conversation switching.
- **Test push** — `POST /api/push/test` sends through the real web-push path to this visitor's
  subscriptions; no conversation turn is created. Turning off = `subscription.unsubscribe()` then
  `POST /api/push/unsubscribe`; failures revert truthfully (paused) + inline error and never lie
  about success. `navigator.permissions.query({name:"notifications"}).onchange` and a
  visibility-resync keep the bell honest.

B3 unit tests were 30 at B3; after B2R + B3-review + B4 + F1 + B4R `pnpm test` is 80.
Deployed B3 E2E: `node test/notifications-e2e.mjs` — 74 checks / 20 screenshots, real Chrome +
FCM; includes presence gating, multi-tab de-dupe, notificationclick + cold ?c=, deleted
conversation, authz, state panels, error rows. Closed-tab probe `node test/notifications-closed-tab.mjs` — 6 checks. See PTechGroup/ptechsolutions `docs/bots/b3.md`.

## B2R — B2 review fixes (shipped 2026-12-26)

- **Abuse/cost limits (#1)** — per-IP `/api/session` mints (20 / 10 min), per-visitor and
  per-IP conversation create (30/h + 25 stored chats), turn preflights (20/min; 300/day per
  visitor; 120/min per IP) plus the WebSocket gate (30/min burst + 500/day global demo budget,
  env `BOT_DAILY_TURNS`) and `BOT_DEMO_DISABLED=1` kill switch. Message ≤ 4000 chars, context
  ≤ 200 messages / 80k chars / 256KB frame, JSON body ≤ 64KB, ≤ 8 push subscriptions,
  endpoint ≤ 1024, p256dh ≤ 256, auth ≤ 64. 429s carry calm copy + `retry-after`; the client
  shows a dismissible banner and the WS gate's frame is shown too. Normal flows stay far below
  the limits. See `src/limits.ts`.
- **Theme (#2)** — `useTheme` re-reads `ptech:theme:<slug>` once `/api/config` gives the real
  slug; the browser E2E now clicks Dark and proves `dataset.theme` survives reload.
- **Cookies/CSRF (#3)** — `__Host-pt_bot_vid` (Secure, Path=/, host-only, HttpOnly, Lax);
  duplicate cookie names rejected; legacy `pt_bot_vid` ignored + expired (both host and sibling
  Domain variants). Every mutating API requires same-origin `Origin`/`Sec-Fetch-Site` and
  `content-type: application/json`; chat WebSockets require same-origin `Origin`.
- **Slug namespace (#4/#6)** — one `shared/slugs.ts` rule (3–63 chars, no `--`, reserved labels)
  in bots/manifest/build/seed/runtime + sites/sites-worker; `siteSlugFree`/`uniqueSiteSlug`
  check `bots` too, with trigger tests. `poppy--preview` and reserved labels are refused.
- **Hashed assets (#5)** — `app.<sha8>.js`, `app.<sha8>.css`, `accent.<sha8>.css` with immutable
  cache headers; index + SW precache point at the hashed names; SW `BUILD` is a hash of the
  shell bytes (not `builtAt`) and install precaches with `cache: 'reload'`. Old deploy manifests
  keep their own hashed blobs for rollback.
- **Rotation (#7)** — DO names no longer depend on `SESSION_SECRET`; `SESSION_SECRET_PREVIOUS`
  verifies old cookies during a rotation and `/api/session` re-signs with the current secret.
  Runbook: set new `SESSION_SECRET` + old value as `SESSION_SECRET_PREVIOUS`, wait for the
  1-year cookie max-age, then drop the previous secret. Existing pre-B2R demo visitors were
  explicitly reset (old cookie name + old HMAC DO names are not migrated — fresh demo, no
  customers).
- **Tests/CI (#8)** — `test/routes.test.ts` (HTTP authz/CSRF/preview/traversal/gate/limits/quota),
  `test/slugs.test.ts`, worker `test/bots-review-fixes.test.ts` (node:sqlite executes the real
  0071 triggers + `siteSlugFree`), build-hash and SW-behaviour tests. The previously silent
  conditional icon test now fails if the build fixture is absent; `worker-ci.yml` runs
  worker + bots-worker + sites-worker typecheck/tests and builds the Poppy fixture (Chromium
  installed for the icon rasteriser). CI test counts: bots-worker 80, worker 710; builds Poppy and Waffle shells.
- **Link policy (#9)** — `safeHref` rejects backslashes and `%5c` and validates relative hrefs
  via URL parsing against the app origin; vector test added.
- **Deploy gate (#10)** — `/api/*` and chat require the channel pointer as well as state=ready;
  a seeded-but-not-deployed bot says "This bot is not live yet."
- **Transcript preload (#11)** — `/api/chat/:id/get-messages` is forwarded to Think after
  `setManifest`; B2 E2E asserts the HTTP preload has the persisted assistant transcript.
- **Deploy integrity/docs (#12/#13)** — deploy id = 32-hex hash recomputed on deploy/promote,
  slug + every blob presence verified; README DO-name and copy drift fixed; this README uses
  the actual `v2:` name and not-live copy.
- **B3 review follow-up** — continuation ledger keyed by assistant message id (hook-level test in
  `test/agent-push.test.ts`), claim release on failure, stale-list refetch after notificationclick,
  single click postMessage, per-device test push, permission re-read on visibility/focus,
  20s presence heartbeat + 90s TTL, SW same-origin URL/icon checks, non-vacuous granted-copy E2E
  and a tab-trap check. **B3 preserved** — B2 browser E2E 54 checks + B3 notifications E2E 74
  checks / 20 shots and the 6-check closed-tab probe pass on the B2R build. No pricing/paywall/
  billing changes.

## Deliberate B2 scope

- **No** routeAgentRequest and no `/agents` route; all access is through malipetek-sites' binding.
- **No** notification UI, no push send, no attachments UI; `features.attachments: false`,
  `/api/push/*` exists as the B3 seam only.
- **No** Workers Builds entry yet; deploy from a clean worktree with `wrangler deploy`.
- The template's markdown renderer is a standalone safe GFM renderer in `src/client/markdown.tsx`.
  The B0 design asks to extend `packages/ui/markdown.jsx`; that package lives in the site repo and
  cannot be imported across repos, so this is recorded as a deliberate deviation in docs/bots/b2.md.
- Demo model = PTech's Workers AI binding. B4 adds the opt-in per-bot Cloudflare AI Gateway path (credentials encrypted in D1; no demo fallback).

## F1 — hardening follow-up (shipped 2026-12-26)

- **R1 quota bypass closed.** `/api/chat/:id/quota` is now a non-consuming `peekRate`
  preflight; `BotAgent.onMessage` consumes the same buckets before `super.onMessage`:
  per-visitor minute `turn-preflight` (20/min), per-visitor day `turn-visitor-day` (300),
  per-IP minute `turn-preflight` (120, a hashed digest passed in `setManifest` →
  `bot_quota_identity` in DO SQLite), plus the existing turn-ws-burst 30/min and demo
  global daily budget. The Worker never passes the raw IP or cookie. `test/f1-gates.test.ts`
  drives the real `BotAgent.onMessage` (visitor minute 21st blocked, visitor-day, per-IP
  across two visitors, oversized frame charges nothing) and asserts the terminal error frame.
- **R2 stuck composer fixed.** Client `nextTurnLimit` (same `chatFrameLimit` caps) blocks
  over-4000-char messages and the 200-message/80k-char context before clearing the draft.
  If the WS gate still rejects (race/direct socket), the DO sends the custom
  `ptech:rate-limited` AND a protocol-terminal `cf_agent_use_chat_response`
  (`id=requestId, error:true, done:true, body=calm copy`). The client restores the draft (if
  the user hasn't typed something else), removes the optimistic user message, shows the calm
  banner, and clears the terminal error back to the ready composer. `test/chat-limits.test.ts`
  covers boundaries; deployed `test/f1-context-limit-e2e.mjs` (14 checks, 3 shots) loads a
  200-message conversation, verifies the 4001-char message and the 201st message keep the
  draft, leave the Send button in send mode, add no optimistic turn, and do not call `/quota`.
- **R4 SW click ack.** `open-conversation` now carries a `clickId` and a transferred
  MessageChannel port; `main.tsx` acks as soon as its pre-React listener has queued the
  message. The SW retries the same click (500 ms, max 16) only until acked, then stops — no
  blind second postMessage. `sw-b3.test.ts` covers immediate ack (1 post) and delayed-ready
  (2 posts, same clickId, stops after ack).
- **Create 429 copy.** `createAndSend` reads the 429 JSON `message` (e.g. "You've reached the
  chat limit. Delete an old chat to start a new one.") and falls back to the generic toast
  only when no copy is present; the deployed F1 E2E verifies the specific copy. **Accepted
  deferral:** the tiny conversation list→create race can overshoot the soft 25 cap by a few;
  it is not a security/tenant boundary and the creation rate limits still bound it — a
  DO-atomic `createCapped` is a follow-up.
- R3 (interim continuation push) stayed covered by B4's gate and tests; B4R/P2 replaced the
  part-order heuristic with the Think step finishReason signal (see the B4R section).

Evidence: `pnpm typecheck` clean; `pnpm test` 80/80 after B4R; B2 54 / B3 74 / closed-tab 6
still pass; F1 E2E 14/14; docs `docs/bots/f1.md` (site repo).

## Checks (B2 result, 2026-12-26)

- `pnpm typecheck` clean; `pnpm test` — 80 tests pass after B4R (B2 baseline was 15).
- `worker`: `tsc --noEmit` clean; `node --test test/bots-routing.test.ts` — 12 routing/site tests pass.
- `pnpm test:browser` — 54 checks, 13 screenshots, zero console errors/warnings against the deployed channels (B4 build); B3 notifications 74 checks / 20 shots + closed-tab 6 checks also pass.

## B5 — Bots workbench snapshots and the build queue (shipped 2026-12-26)

- `bots.manifest` is now the saved working manifest only. Public config, chat prompt,
  model, push name and the portal read model use `preview_manifest` / `production_manifest`
  for the channel. The current saved `model` is overlaid on both channels at runtime
  (`effectiveChannelManifest`, B4 addendum §15.4); saving a model connection needs no rebuild.
- Deploy manifests now carry the exact frozen manifest snapshot (`manifest`) and its
  `manifestSha`; deploy ids are still sha256(deploy-manifest bytes). `build.mjs` accepts an
  optional manifest object so the queue can build from a frozen `bot_builds` row.
- Admin Build preview only enqueues a `bot_builds` row. A machine with Chrome/esbuild runs
  the queue consumer (`CF_API_TOKEN` has D1 Edit + R2 write):

  ```sh
  node scripts/build-queue.mjs --once        # one attempt, optional --slug poppy
  node scripts/build-queue.mjs --watch 5     # operator loop
  ```

  It claims the oldest queued row, sets `building`, builds from the frozen manifest, uploads
  immutable blobs and deploy manifest to R2, inserts `bot_deploys`, marks the attempt ready,
  and moves only `preview_deploy`/`preview_manifest` when the bot is still `ready`. A failed
  build becomes `bot_builds.status='failed'` with a short redacted error, never a deploy.
  Claimed builds older than 15 minutes are failed with "The builder stopped before finishing.
  Retry the build." There is no always-on cloud consumer in B5 — this runner is the documented
  equivalent, matching the existing Chrome-based build path.
- The legacy CLI still works: `seed` now needs `--project <slug-or-id>` (or
  `BOT_PROJECT_ID`) for a new database; `build` + `deploy --channel preview` and `promote` /
  `rollback` write the manifest snapshot and hash alongside the pointer. Existing B4 gateway
  CLI commands are unchanged.
- Tests: `test/b5-snapshots.test.ts` covers effective snapshot + saved model and that the
  unbuilt-changes digest excludes model; `test/routes.test.ts` covers that a saved edit does
  not change what preview or production serves until the applied snapshot changes.

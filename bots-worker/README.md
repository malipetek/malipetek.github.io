# ptechsolutions-bots — B2 walking skeleton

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
| `src/agent.ts` | `BotAgent extends Think<Env>` — one conversation; `setManifest`, `getModel`, `getSystemPrompt`, `wipe` |
| `src/directory.ts` | `BotDirectory` DO — conversation list + the B3 push subscription seam |
| `src/visitor.ts` | signed visitor cookie + HMAC Durable Object names (from B1) |
| `src/manifest.ts` | `BotManifest` shape, lighter validation, `publicConfig` (no prompt/model) |
| `manifest/poppy.json` | the first bot; manifest v1 |
| `template/` | `index.html` (%%tokens%%), `app.css` (B0 mock styles), `sw.js` (app-shell cache), fonts |
| `src/client/` | React 19 chat UI: `useAgentChat`, safe GFM markdown, install sheet, theme, history |
| `scripts/build.mjs` | manifest → `build/<slug>/site` + deploy manifest; icons via the B0 Sigil generator |
| `scripts/bots.mjs` | `seed`, `build`, `deploy`, `promote`, `rollback`, `status` |
| `scripts/sigil.cjs` | copy of the B0 Familiar icon generator (docs/bots/mock/sigil.js) |
| `worker/migrations/0071_bots.sql` | `bots`, `bot_deploys`, slug-collision triggers with `sites` |
| `worker/test/bots-routing.test.ts` | sites-worker routing + site regression tests |
| `test/browser-e2e.mjs` | deployed acceptance: chat, reload, installability, isolation, offline, 404 |

## Data

- D1 `bots`: slug, name, manifest JSON, state `ready|paused|failed`, `preview_deploy`, `production_deploy`.
- D1 `bot_deploys`: immutable deploy ledger (`id` = first 16 hex of sha256(manifest.json)).
- R2 (same bucket as sites, **only** `bots/`): `bots/<slug>/deploys/<id>/manifest.json` and `bots/<slug>/blobs/<sha256>`.
  We never read or write `sites/` keys.
- Slugs share one namespace with sites: four SQLite triggers reject a collision in either direction (`0071_bots.sql`).
- Durable Object names come from `doName(SESSION_SECRET, slug, channel, visitorId)` — the visitor
  id is the signed `pt_bot_vid` cookie (HttpOnly, Secure on https, SameSite=Lax) and the client
  never names an object. Each conversation is `v1:channel:slug:hmac:visitor:c:<uuid>`; the directory
  is `…:dir`. Preview and production therefore never share a DO.

## APIs

- `GET /api/config` — public manifest subset (no system prompt, no model binding).
- `GET|POST /api/session` — issue/verify the signed visitor cookie.
- `/api/conversations` list/create; `/api/conversations/:id` PATCH/DELETE; `/api/conversations/:id/touch` POST.
- `/api/chat/:id` — WebSocket to a `BotAgent` (Think's `useAgentChat` protocol); `/api/chat/:id/get-messages` (empty HTTP preload; the WS snapshot is authoritative).
- `/api/push/{key,subscribe,unsubscribe,status}` — the B3 seam only; the B2 UI has no notification controls.
- `/agents/*` → 404. Anything else → the active channel's immutable deploy (HTML SPA fallback for navigation paths).
- Preview (`--preview`) responses carry `x-robots-tag: noindex`; unknown or not-live bots are a plain 404.

Chat is a `BotAgent` holding one Think conversation. Its model is the **demo** path:
`env.AI` Workers AI binding (`@cf/zai-org/glm-4.7-flash`) per `manifest.model.provider: "cloudflare-workers-ai"`.
The B1-verified BYO gateway branch (`createAI({accountId, apiToken, gateway})`) is kept for B4,
which supplies a real per-bot gateway credential; `manifest.model.apiTokenRef` is only a secret name.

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
pnpm test:browser                      # deployed acceptance; needs Chrome + network
```

`CF_API_TOKEN` (or `CLOUDFLARE_API_TOKEN`) needs D1 Edit + R2 write for the deploy scripts.
`CF_ACCOUNT_ID` defaults to the account in `wrangler.jsonc`. `scripts/build.mjs` uses Playwright's
installed Chrome (`CHROME_PATH` to override) to rasterise the generated SVGs; no browser download.

### Deploy order (B2)

1. Apply D1 migration `0071_bots.sql` (`wrangler d1 migrations apply malipetek-portal --remote`).
2. `wrangler deploy` in `bots-worker/` — the Worker has no targets yet; it is reached only by binding.
3. `node scripts/bots.mjs seed poppy`, then `build` → `deploy --channel preview`.
4. `wrangler deploy` in `sites-worker/` — adds the `BOTS` service binding and the bot-host forward
   (before the GET/HEAD 405 gate). Site rows/slugs are untouched; a missing `bots` table falls through.
5. `promote … --channel production` after checking the preview.

Secrets are Worker secrets (`wrangler secret bulk`): `SESSION_SECRET`, `VAPID_PUBLIC_KEY`,
`VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (the last three are only used by the B3 push seam).
B2's deploy is a local `wrangler deploy` from a clean worktree — there is still no Workers Builds
entry for `ptechsolutions-bots` (owner follow-up).

### Rebuilding / rollback

Every build gets a new manifest sha → new deploy id; old manifests/blobs stay in R2. Rolling the
production pointer forward/back is one D1 UPDATE (`promote` / `rollback`), verified in B2:
`b36224f04e928e1f` → `a95a97c85c3ceadd` (rollback) → back; later builds `4f05c00bbd869b48` →
`199a1b51db2d1c12` etc. The `bots` row's pointers are the single source of truth for each channel.

## Deliberate B2 scope

- **No** routeAgentRequest and no `/agents` route; all access is through malipetek-sites' binding.
- **No** notification UI, no push send, no attachments UI; `features.attachments: false`,
  `/api/push/*` exists as the B3 seam only.
- **No** Workers Builds entry yet; deploy from a clean worktree with `wrangler deploy`.
- The template's markdown renderer is a standalone safe GFM renderer in `src/client/markdown.tsx`.
  The B0 design asks to extend `packages/ui/markdown.jsx`; that package lives in the site repo and
  cannot be imported across repos, so this is recorded as a deliberate deviation in docs/bots/b2.md.
- Demo model = PTech's Workers AI binding. The manifest model shape is ready for the B4 gateway path.

## Checks (B2 result, 2026-12-26)

- `pnpm typecheck` clean; `pnpm test` — 15 unit tests pass (visitor 3, manifest 2, icons 3, markdown 7).
- `worker`: `tsc --noEmit` clean; `node --test test/bots-routing.test.ts` — 12 routing/site tests pass.
- `pnpm test:browser` — 50 checks, 13 screenshots, zero console errors/warnings against the deployed channels.

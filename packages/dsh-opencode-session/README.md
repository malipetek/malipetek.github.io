# @malipetek/dsh-opencode-session

OpenCode's API refuses any request that arrives without `x-opencode-session`:

```json
{"type":"error","error":{"type":"MissingSessionID","message":"Request is missing x-opencode-session and cannot be routed efficiently."}}
```

pi-ai sends that header on the routes it ships, because it wraps the `opencode-go`
provider's streams. A route declared by hand in `llm-pi-ai.providers` — the way a
model that is not in pi-ai's catalogue gets added (`api: openai-completions`,
`api: anthropic-messages`) — is a plain protocol adapter with no such wrapper, so
every model on it fails on its first call, however large its context window.

This plugin hooks `llm-pi-ai/request-headers` and fills the header in for any
OpenCode route, using the `sessionId` DSH already passes on every request. One
conversation keeps one session, so routing and prompt caching work as OpenCode
intends.

## Install

```bash
dsh plugin add @malipetek/dsh-opencode-session
```

Installing is the whole setup — the command records the package in the profile
and adds it to `dsh.profile.bundles`, which is what puts it inside the module
scope the profile boots with.

Adding the row to `cordis.patch.yml` by hand is not enough: the entry composes
into the tree, but a package that is not in `dsh.profile.bundles` is outside
that scope, so the row never mounts and the plugin silently does nothing.

Nothing to configure.

## What it touches

| Route | Header |
| --- | --- |
| `opencode`, `opencode-go`, `opencode-go-*` | added from the session ID |
| any provider whose `baseURL` is on `opencode.ai` | added from the session ID |
| everything else | untouched |

A header the profile pinned, or one pi-ai already set, is never overwritten. A
request with no session ID is left alone rather than sent with an empty header.

MIT © Muhammet Ali Petek

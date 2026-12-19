# @malipetek/dsh-pairlink

Pair two DeepSeek Harness desktops by code, then hand tasks to the other desktop's agent.

The person who creates the invitation is the **host**. The person who joins is the **guest**.
After the host approves the guest, the guest's agent can call `pairlink_send` to give the
host's agent a task. By default the host's agent works on it in a dedicated Session in the
offered workspace; the host can also point the guest at an existing conversation and the
guest gets a read-only **Pairlink** page in DSH showing that conversation. The agent's
final reply is returned to the guest.

This is not screen sharing and gives no shell or file access. The guest sees the text of
the one conversation the host chooses to share (excluding tool calls, thinking and system
reminders), and its messages go through the host agent using the host's normal tools,
model, workspace policy, and approvals. Pairing is one-directional per invitation: for
two-way tasking, each desktop invites the other separately.

## Install

```sh
dsh plugin add @malipetek/dsh-pairlink
```

Restart DeepSeek Harness after installing so the Host tools and the **Pairlink** page
load. Both desktops need the plugin. Pairlink 0.4.0 adds saved relay pairings and
automatic reconnect; both ends need 0.4.0 or newer for that. You can also install a local
folder from **Plugins → Add plugin**.

## Pair two desktops

1. **Host:** ask your Harness agent to create an invitation. It calls `pairlink_invite` and
   prints a one-line `PAIRLINK1.…` string, a direct address, and optionally a relay.
2. **Host:** send that one-line invite to your friend through a channel you trust.
3. **Guest:** ask your agent to join that invitation. It calls `pairlink_join` with the
   `PAIRLINK1.…` string. The tool waits briefly, then reports a six-digit verification code
   and a `join_id` while the host decides.
4. **Both:** compare the six-digit code out loud (or on a call). It is the same on the
   host's `pairlink_requests` result and the guest's join result.
5. **Host:** ask your agent to show the request (`pairlink_requests`), check the name,
   offered workspace, and six-digit code, then approve it. If no request is listed yet,
   wait a few seconds and run `pairlink_requests` again while your friend's join arrives:

   ```json
   { "request_id": "req-…", "decision": "approve", "sas": "123456" }
   ```

   That is `pairlink_decide`. With `decision: "deny"` the request closes instead.
6. **Guest:** after approval, ask your agent to send a task:

   ```json
   { "message": "Summarize the test failures in this repo." }
   ```

   That is `pairlink_send`. It waits up to 20 seconds for a reply by default. If the task is
   still running, it returns a `task-…` id; call `pairlink_result` with that id to wait.

By default the host's agent receives a prefixed user message in a new Session in the
offered workspace. The final assistant message from that turn is sent back. Only text is
sent between the desktops.

## Share an existing conversation

The host can choose an ordinary conversation on the host computer as the destination for
that guest's next and later tasks.

1. **Host:** ask your agent to list recent conversations. It calls `pairlink_sessions`
   (optionally with a title or working-directory search) and returns session ids, titles,
   working directories, and whether each is running.
2. **Host:** pick one and ask your agent to share it, for example:

   ```json
   { "session_id": "the-id-from-pairlink_sessions" }
   ```

   That is `pairlink_share_session`. To share the conversation you are talking in, use
   `session_id: "current"`. If this desktop hosts more than one guest, pass `peer_id` too.
3. **Guest:** open **Pairlink** in the DSH sidebar. The read-only page shows the shared
   conversation's visible messages, refreshes every few seconds, and lists only that
   one conversation. Your next `pairlink_send` is inserted as a user message into it; the
   host agent answers using that conversation's history and normal tools, and its final
   reply comes back to both the chat and the page. `pairlink_status` also shows which
   conversation the host shared.
4. **Host:** stop sharing with `session_id: "dedicated"` (or `clear: true`). The guest's
   next task returns to its dedicated Pairlink session (a new one is created if needed).

The viewer shows text from user messages and assistant replies only — not tool calls,
reasoning, or DSH runtime system reminders. It is read-only and keeps the latest 120
visible messages (up to 120,000 characters), marking the view truncated when older ones
are omitted. Changing or clearing the shared conversation closes that view. The host
cannot change the shared conversation while that guest has a running or queued task.
Only ordinary top-level conversations can be shared; subagent and side sessions are
excluded. Both desktops need Pairlink 0.3.0 or newer for the page, and 0.4.0 or newer
for saved relay pairings that reconnect automatically.

## Connections without a shared network

A direct invitation uses WebSockets on the host's local network and includes the host's
LAN addresses. Two desktops on the same network can use that with no server.

For a friend elsewhere, pass a relay URL to `pairlink_invite`:

```json
{ "relay_url": "wss://relay.example/relay" }
```

The invite carries the relay to the guest, so the guest only needs `pairlink_join` with the
invite. Both desktops connect out to the relay, so neither needs a forwarded port. A relay
only forwards opaque Pairlink frames; it never receives the pairing code or the keys.

### Run the included relay

The package includes a tiny Node relay with no dependencies:

```sh
node relay/server.mjs
# ws://<this-host>:8787/relay  (override with HOST=… PORT=…)
```

Put an HTTPS reverse proxy in front of it for `wss://` in production. To run it on
Cloudflare instead, the package also includes a Durable Object Worker:

```sh
npx wrangler deploy --config relay/wrangler.toml
```

That produces `https://pairlink-relay.<subdomain>.workers.dev/relay`; pass it as
`relay_url` (the plugin turns `https://` into `wss://`). The Node relay and direct transport
are exercised by the tests; the Worker variant was also exercised in a live relayed pairing
between two DSH desktops.

The relay is stateless apart from one room per active pairing. If the relay restarts or
the network drops, a Pairlink 0.4.0 host and guest keep their pairing and reconnect to
the same room automatically. The relay URL must stay the same and be reachable by both
desktops. An invitation that was never approved still expires normally.

## Saved pairings and reconnect

With Pairlink 0.4.0 or newer on both desktops, an approved pairing made over a relay is
saved on each computer. Restarting DSH, unloading the plugin, closing the laptop lid, or
losing the relay briefly no longer erases it: both ends keep retrying with bounded backoff
(0.5 s up to 5 s) and restore the encrypted connection, the shared conversation, and the
read-only viewer automatically. You may need to wait a few seconds after the other
desktop comes back online.

- The pairing is stored locally under `~/.dsh/pairlink/state.json` (or `$DSH_HOME/pairlink`)
  with owner-only file permissions. It contains the pairing key, peer labels, saved task
  target and share metadata — never the conversation transcript or task text.
- `pairlink_close` on a connected peer sends a signed-frame notification and deletes the
  saved pairing on both sides. If one end is offline when closed, run `pairlink_close`
  there too if its status still shows the saved peer reconnecting.
- A direct-only (same-LAN) pairing has no relay to reconnect through and remains in
  memory. A relay-connected pairing is persisted; invitations not yet approved are not.
- If the link drops while a task is running, its pending result on the guest is marked
  failed rather than replayed twice. Check the shared conversation before resending.
- Set `persist: false` to keep all pairings in memory, or `pairlink_close` with no
  arguments to unpair everything and erase this desktop’s saved Pairlink peers.

## Security and limits

- **Explicit approval.** A join request gets no access until the host approves it with
  `pairlink_decide`. The host tool result shows the joining desktop's self-reported name,
  the six-digit code, the offered workspace, and the route.
- **Encrypted transport.** The pairing code and all frames are protected end to end with
  AES-256-GCM keys derived from the one-time code. Even the plain `ws://` direct route does
  not expose task text on the network. The 16-character code carries 80 random bits.
- **Owner-only management.** Invitations, approvals, and closure are only for the local
  owner's agents. A remote Session created by Pairlink is restricted from all
  `pairlink_*` tools so it cannot approve another peer or re-invite anyone. During a
  guest task that runs in a shared existing conversation, that conversation's agent (and
  its subagents) are also blocked from `pairlink_*` tools until the turn ends.
- **Read-only transcript.** Only the guest’s own **Pairlink** page can request the
  transcript, and only for the conversation the host explicitly shared. The encrypted
  Pairlink channel carries the visible message text (latest 120 messages, capped). It
  contains no tool calls, reasoning or runtime system reminders, but it does include the
  host owner's earlier messages in that conversation. Clearing the share or closing the
  pairing stops further viewing. The page cannot send messages; sending still goes
  through `pairlink_send` and the host agent.
- **Approval is for the pairing, not each task.** After approval, the guest's agent may
  send tasks until the pairing is closed. The host's normal DSH tool approvals still
  apply, and can still stop the agent. Pair only people you would let ask your agent to
  work in that workspace. The offered directory is a working directory, not a permission
  boundary: the remote session keeps the host's normal tools.
- **Session destination.** By default remote tasks run in a new Session in the offered
  workspace. If the host shares an existing conversation, the task is inserted there and
  the host agent can use that conversation's context. The guest can read that
  conversation's visible text in its own read-only **Pairlink** page. No new event type
  and no special remote-shell channel are added.
- **Sharing exposes that conversation to reading and prompting.** The guest sees the
  conversation's visible user and assistant text, can ask questions that the host agent
  answers with the conversation's context, and can steer it. Share only conversations
  whose contents you consent to expose to that guest.
- **One request at a time.** An invitation accepts one join request; approving it consumes
  the invitation. Each joined peer gets one task queue (tasks run one after another).
- **Saved relay pairings.** Relay pairings are kept in a local `0600` file containing
  the pairing secret needed to reconnect and the metadata listed above. Protect your
  account and DSH home directory; use `pairlink_close` or `persist: false` if you do not
  want the pairing saved. Reconnection still performs a fresh key exchange and checks
  the saved peer id, so knowing the file path without its secret is not enough to pair.
  Direct-only pairings remain in memory. Invitations expire after 10 minutes by default.
- **Limits.** 12,000 characters per task and 30,000 per returned reply by default. Text only:
  file attachments are not supported.

Pairlink cannot turn the host into an unattended machine. If the host Harness asks a tool
approval or a question, the host owner still has to answer it.

## Tools

| Tool | Purpose |
| --- | --- |
| `pairlink_invite` | Create a one-time direct/relay invitation and show its `PAIRLINK1.…` string. |
| `pairlink_join` | Join an invitation; wait briefly for the host's decision. |
| `pairlink_requests` | Show the pending request, workspace, and six-digit verification code. |
| `pairlink_decide` | Approve (with the matching code) or deny the pending request. |
| `pairlink_send` | Send a task to a paired host agent and optionally wait for its reply. |
| `pairlink_result` | Wait for or collect an earlier task's reply. |
| `pairlink_sessions` | Host only: list recent conversations that can be shared with a guest. |
| `pairlink_share_session` | Host only: choose an existing conversation (or `current` / `dedicated`) for that guest's tasks. |
| `pairlink_status` | Show invitations, pending joins, peers, and recent task ids. |
| `pairlink_close` | Close one pairing, cancel a pending join, or cancel everything. |

`pairlink_close` with `invite_only: true` cancels just the current invitation. With a
`peer_id` from `pairlink_status` it unpairs that desktop. With no arguments it resets
Pairlink on this desktop.

## Configuration

The bundle's row config accepts:

| Field | Default | Meaning |
| --- | --- | --- |
| `relayUrl` | unset | Default `ws://` or `wss://` relay for `pairlink_invite`; the environment variable `PAIRLINK_RELAY_URL` is also read. |
| `label` | hostname | Name shown to the other desktop; `PAIRLINK_LABEL` overrides it. |
| `listenHost` | `0.0.0.0` | Interface for the direct WebSocket listener. |
| `listenPort` | `0` | Direct listener port; `0` asks the OS for a free port. |
| `inviteTtlMs` | `600000` | Invitation lifetime, 20 seconds to 24 hours. |
| `joinWaitSeconds` | `15` | Default wait for `pairlink_join` approval, 0–60. |
| `sendWaitSeconds` | `20` | Default wait for `pairlink_send`, 0–60. |
| `resultWaitSeconds` | `30` | Default wait for `pairlink_result`, 0–60. |
| `connectTimeoutMs` | `2500` | Timeout for each direct or relay connection attempt. |
| `handshakeTimeoutMs` | `8000` | Timeout for the encrypted hello exchange. |
| `maxTaskChars` | `12000` | Longest task a guest can send. |
| `maxReplyChars` | `30000` | Longest reply sent back to a guest. |
| `maxDirectAddresses` | `6` | Direct addresses listed in an invitation. |
| `persist` | `true` | Save approved relay pairings on disk and reconnect them automatically. `false` keeps them in memory only. |
| `storeDir` | `$DSH_HOME/pairlink` (`~/.dsh/pairlink`) | Directory for `state.json`, created owner-only (`0700`, file `0600`). |
| `reconnectBaseMs` | `500` | First reconnect delay; doubles after each failed attempt. |
| `reconnectMaxMs` | `5000` | Maximum delay between automatic reconnect attempts while the relay or peer is offline. |

To set a default in your Harness profile:

```yaml
- id: pairlink
  config:
    relayUrl: wss://relay.example/relay
    label: Ali's MacBook
```

## Agent instructions

```
Install @malipetek/dsh-pairlink in this DeepSeek Harness profile (or, for a local
checkout, add its plugin folder from the repo). Restart DeepSeek Harness so the Host
tools load. Read the plugin README and use pairlink_invite / pairlink_join as
appropriate. Do not approve a pairing request unless the owner explicitly agrees and
the six-digit code matches the other desktop. Explain that approving lets that
desktop's agent send tasks to a dedicated Session here with normal tools and approvals.
If the owner wants a guest to continue an existing conversation, use pairlink_sessions
to find its id and pairlink_share_session to select it; share only conversations the
owner consents to expose. Use pairlink_share_session with session_id "dedicated" to stop.
With Pairlink 0.3.0 or newer on both desktops, the joining desktop can open the Pairlink
page in the DSH sidebar to read the shared conversation's visible text; the page is
read-only. With 0.4.0 or newer on both, relay pairings and the chosen share are saved and
reconnect automatically after restart, sleep or relay loss. You can verify state with
pairlink_status: each peer says "online" or "reconnecting".
```

## Development

```sh
node --test test/pairlink.test.mjs
```

The tests cover the encrypted handshake, explicit approval, wrong-code refusal, the
direct and relay routes, the remote-session restrictions and reply flow, sharing an
existing conversation (including remote-tool denial during that turn), the read-only
viewer transcript, saved relay pairings across service reload, automatic recovery after a
relay outage, and explicit unpair propagation. The installed tools, relayed pairing,
sharing and viewer were exercised in DSH Desktop on this machine; the rendered Client page
is checked in the installed desktop profile.

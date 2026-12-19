// Client half of @malipetek/dsh-pairlink: a read-only view of the conversation
// a paired host desktop has shared with this guest. It reads through the Host
// plugin's `pairlink/view` Remote method and never sends anything itself.

window.__ModuleLoader__.load({
  id: '@malipetek/dsh-pairlink',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const PANEL_ID = 'pairlink'

    const CSS = `
.dsh-pairlink {
  --pl-border: var(--dsw-alias-border-l1, rgba(127,127,127,.26));
  --pl-border-strong: var(--dsw-alias-border-l2, rgba(127,127,127,.42));
  --pl-text: var(--dsw-alias-label-primary, currentColor);
  --pl-text-2: var(--dsw-alias-label-secondary, currentColor);
  --pl-muted: var(--dsw-alias-state-idle-primary, color-mix(in srgb, currentColor 55%, transparent));
  --pl-brand: var(--dsw-alias-state-business-primary, var(--dsw-alias-accent, #247bbf));
  --pl-ok: var(--dsw-alias-state-success-primary, #2e9e5b);
  --pl-warn: var(--dsw-alias-state-warn-primary, #c08a1b);
  --pl-err: var(--dsw-alias-state-error-primary, #d05555);
  --pl-surface: var(--dsw-alias-bg-layer-1, transparent);
  --pl-surface-2: var(--dsw-alias-bg-layer-2, transparent);
  --pl-mono: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  box-sizing: border-box;
  padding: 26px 28px 64px;
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--pl-text);
  font-size: 13px;
  line-height: 1.5;
}
.dsh-pairlink *, .dsh-pairlink *::before, .dsh-pairlink *::after { box-sizing: border-box; }
.dsh-pairlink-inner { width: 100%; max-width: 860px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
.dsh-pairlink-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 18px; }
.dsh-pairlink-kicker { margin: 0 0 5px; color: var(--pl-muted); font-family: var(--pl-mono); font-size: 10.5px; font-weight: 500; letter-spacing: .13em; text-transform: uppercase; }
.dsh-pairlink h1 { margin: 0; font-size: 22px; line-height: 1.25; font-weight: 600; letter-spacing: -.015em; color: var(--pl-text); }
.dsh-pairlink-lede { margin: 5px 0 0; max-width: 66ch; color: var(--pl-text-2); font-size: 12.5px; line-height: 1.5; }
.dsh-pairlink-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; padding-top: 2px; }
.dsh-pairlink-btn { appearance: none; font: inherit; font-size: 12px; font-weight: 500; line-height: 1; cursor: pointer; color: var(--pl-text-2); background: transparent; border: 1px solid var(--pl-border-strong); border-radius: 8px; padding: 8px 12px; transition: background .12s ease, border-color .12s ease, color .12s ease; }
.dsh-pairlink-btn:hover:not(:disabled) { color: var(--pl-text); background: var(--pl-surface-2); }
.dsh-pairlink-btn:active:not(:disabled) { transform: translateY(.5px); }
.dsh-pairlink-btn:focus-visible { outline: 2px solid var(--pl-brand); outline-offset: 2px; }
.dsh-pairlink-btn:disabled { opacity: .45; cursor: default; }
.dsh-pairlink-note { margin: 0; padding: 11px 13px; border-radius: 10px; border: 1px solid var(--pl-border); background: var(--pl-surface); color: var(--pl-text-2); font-size: 12.5px; line-height: 1.5; }
.dsh-pairlink-note strong { display: block; margin-bottom: 2px; color: var(--pl-text); font-weight: 600; }
.dsh-pairlink-note.is-error { border-color: color-mix(in srgb, var(--pl-err) 45%, var(--pl-border)); color: var(--pl-err); }
.dsh-pairlink-note.is-warn { border-color: color-mix(in srgb, var(--pl-warn) 45%, var(--pl-border)); color: var(--pl-warn); }
.dsh-pairlink-empty { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; padding: 22px 24px; border: 1px solid var(--pl-border); border-radius: 14px; background: var(--pl-surface); }
.dsh-pairlink-empty h2 { margin: 0; font-size: 16px; line-height: 1.3; font-weight: 600; letter-spacing: -.01em; color: var(--pl-text); }
.dsh-pairlink-empty p { margin: 0; max-width: 66ch; color: var(--pl-text-2); font-size: 12.5px; line-height: 1.55; }
.dsh-pairlink-empty code, .dsh-pairlink-meta code { font-family: var(--pl-mono); font-size: 10.5px; color: var(--pl-text-2); overflow-wrap: anywhere; }
.dsh-pairlink-sharehead { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding-bottom: 13px; border-bottom: 1px solid var(--pl-border); }
.dsh-pairlink-sharehead h2 { margin: 0; font-size: 16px; line-height: 1.35; font-weight: 600; letter-spacing: -.01em; color: var(--pl-text); overflow-wrap: anywhere; }
.dsh-pairlink-meta { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 5px; color: var(--pl-muted); font-size: 11px; line-height: 1.5; }
.dsh-pairlink-pill { display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0; padding: 2px 8px; border: 1px solid var(--pl-border); border-radius: 999px; color: var(--pl-text-2); font-size: 10.5px; font-weight: 500; line-height: 1.5; white-space: nowrap; }
.dsh-pairlink-pill.is-ok { color: var(--pl-ok); border-color: color-mix(in srgb, var(--pl-ok) 38%, var(--pl-border)); background: color-mix(in srgb, var(--pl-ok) 9%, transparent); }
.dsh-pairlink-pill.is-err { color: var(--pl-err); border-color: color-mix(in srgb, var(--pl-err) 40%, var(--pl-border)); background: color-mix(in srgb, var(--pl-err) 9%, transparent); }
.dsh-pairlink-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
.dsh-pairlink-messages { display: flex; flex-direction: column; gap: 10px; }
.dsh-pairlink-msg { border: 1px solid var(--pl-border); border-left-width: 3px; border-radius: 11px; background: var(--pl-surface); padding: 11px 14px 12px; }
.dsh-pairlink-msg.is-user { border-left-color: var(--pl-brand); }
.dsh-pairlink-msg.is-assistant { border-left-color: var(--pl-ok); }
.dsh-pairlink-msg.is-owner { border-left-color: var(--pl-border-strong); }
.dsh-pairlink-msg-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; margin-bottom: 5px; color: var(--pl-muted); font-size: 10.5px; font-weight: 500; letter-spacing: .06em; text-transform: uppercase; }
.dsh-pairlink-msg-seq { font-family: var(--pl-mono); font-size: 10px; letter-spacing: 0; text-transform: none; opacity: .8; }
.dsh-pairlink-msg-body { color: var(--pl-text); font-size: 13px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.dsh-pairlink-foot { margin: 2px 0 0; color: var(--pl-muted); font-size: 11px; line-height: 1.5; }
@media (max-width: 720px) {
  .dsh-pairlink { padding: 20px 16px 48px; }
  .dsh-pairlink-head { flex-direction: column; gap: 10px; }
  .dsh-pairlink-sharehead { flex-direction: column; gap: 8px; }
}
`

    async function rpc(ctx, endpoint, args) {
      const connection = ctx.get('connection')
      if (!connection?.rpc) throw new Error('No client connection is available.')
      const answer = await connection.rpc.call('/api', `pairlink/${endpoint}`, { args: args ?? {} })
      if (!answer?.ok) throw new Error(answer?.error?.message ?? answer?.error?.code ?? `${endpoint} failed`)
      return answer.value
    }

    function PanelIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M6.1 10.7H4.4a2.7 2.7 0 0 1 0-5.4h1.7M9.9 5.3h1.7a2.7 2.7 0 0 1 0 5.4H9.9M5.1 8h5.8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    function roleLabel(message) {
      if (message.by === 'guest') return 'You · guest'
      if (message.role === 'assistant') return 'Host agent'
      return 'Host owner'
    }

    function messageClass(message) {
      if (message.role === 'assistant') return 'is-assistant'
      if (message.by === 'guest') return 'is-user'
      return 'is-user is-owner'
    }

    function Note({ title, children, tone }) {
      return h('div', { className: `dsh-pairlink-note${tone ? ` is-${tone}` : ''}`, role: tone === 'error' ? 'alert' : undefined },
        title ? h('strong', null, title) : null,
        children ? h('span', null, children) : null,
      )
    }

    function PairlinkPage({ __ctx: ctx }) {
      const [snapshot, setSnapshot] = useState(null)
      const [rpcError, setRpcError] = useState('')
      const [loading, setLoading] = useState(true)
      const [refreshing, setRefreshing] = useState(false)

      useEffect(() => {
        let stopped = false
        let timer
        async function poll() {
          try {
            const value = await rpc(ctx, 'view', {})
            if (stopped) return
            setSnapshot(value)
            setRpcError('')
            setLoading(false)
          } catch (error) {
            if (stopped) return
            setRpcError(error instanceof Error ? error.message : String(error))
            setLoading(false)
          }
          if (!stopped) timer = setTimeout(poll, 2500)
        }
        poll()
        return () => {
          stopped = true
          clearTimeout(timer)
        }
      }, [ctx])

      const refresh = useCallback(async () => {
        setRefreshing(true)
        try {
          const value = await rpc(ctx, 'view', {})
          setSnapshot(value)
          setRpcError('')
        } catch (error) {
          setRpcError(error instanceof Error ? error.message : String(error))
        } finally {
          setRefreshing(false)
        }
      }, [ctx])

      const activeError = rpcError || snapshot?.error || ''
      const shared = snapshot?.paired && snapshot.shared ? snapshot.shared : null
      const messages = Array.isArray(snapshot?.messages) ? snapshot.messages : []
      const title = snapshot?.paired && snapshot.title ? snapshot.title : shared?.title
      const sessionId = snapshot?.paired && snapshot.sessionId ? snapshot.sessionId : shared?.sessionId
      const reconnecting = Boolean(shared) && snapshot?.connected === false

      let body
      if (!snapshot && loading) {
        body = h(Note, null, 'Opening Pairlink…')
      } else if (!snapshot) {
        body = h(Note, { tone: 'error' }, activeError || 'Pairlink could not read its pairing state.')
      } else if (!snapshot.paired) {
        if (snapshot.pending > 0) {
          const pending = snapshot.waitingForApproval?.[0]
          body = h('div', { className: 'dsh-pairlink-empty' },
            h('h2', null, 'Waiting for host approval'),
            h('p', null, pending
              ? `Join request sent to ${pending.hostLabel}. Compare code ${pending.sas} aloud with the host owner; the view opens as soon as they approve it.`
              : 'Join request sent. The host owner needs to approve it before this view opens.'),
          )
        } else {
          body = h('div', { className: 'dsh-pairlink-empty' },
            h('h2', null, 'No paired desktop yet'),
            h('p', null, 'Install Pairlink on the host desktop, then ask your agent to join the host’s PAIRLINK1 invitation with pairlink_join.'),
          )
        }
      } else if (!shared) {
        body = h('div', { className: 'dsh-pairlink-empty' },
          h('h2', null, `Paired with ${snapshot.hostLabel}`),
          h('p', null, 'The host has not shared an existing conversation with you yet. On their desktop, ask their agent to list conversations with pairlink_sessions and select one with pairlink_share_session.'),
          h('p', null, 'Until then, pairlink_send gives their agent tasks in a dedicated session.'),
        )
      } else {
        body = h(React.Fragment, null,
          h('section', { className: 'dsh-pairlink-share', 'aria-label': 'Shared conversation' },
            h('div', { className: 'dsh-pairlink-sharehead' },
              h('div', null,
                h('h2', null, title || 'Shared conversation'),
                h('div', { className: 'dsh-pairlink-meta' },
                  h('span', null, `From ${snapshot.hostLabel}`),
                  h('code', null, sessionId ?? ''),
                  h('span', null, `${messages.length} visible message${messages.length === 1 ? '' : 's'}`),
                  snapshot.truncated ? h('span', null, 'newest messages shown') : null,
                ),
              ),
              h('span', { className: `dsh-pairlink-pill ${activeError || reconnecting ? 'is-err' : 'is-ok'}` },
                h('span', { className: 'dsh-pairlink-dot', 'aria-hidden': true }),
                reconnecting ? 'Reconnecting' : activeError ? 'Retrying' : 'Live · read-only',
              ),
            ),
            reconnecting
              ? h('div', { className: 'dsh-pairlink-empty' },
                  h('h2', null, 'Waiting for the relay'),
                  h('p', null, 'Your pairing and shared conversation are saved. Messages reappear here automatically when the secure connection returns. You can close DSH or sleep safely.'),
                )
              : messages.length === 0
              ? h('div', { className: 'dsh-pairlink-empty' },
                  h('h2', null, 'No visible messages yet'),
                  h('p', null, 'Messages from the host owner and host agent appear here. Tool calls, thinking and runtime system reminders are not shown.'),
                )
              : h('div', { className: 'dsh-pairlink-messages', role: 'log', 'aria-label': 'Conversation messages' },
                  ...messages.map((message) => h('article', {
                    key: `${message.seq}-${message.by}`,
                    className: `dsh-pairlink-msg ${messageClass(message)}`,
                  },
                  h('div', { className: 'dsh-pairlink-msg-head' },
                    h('span', null, roleLabel(message)),
                    h('span', { className: 'dsh-pairlink-msg-seq' }, `#${message.seq}`),
                  ),
                  h('div', { className: 'dsh-pairlink-msg-body' }, message.text),
                  )),
                ),
            snapshot.capturedAt
              ? h('p', { className: 'dsh-pairlink-foot' }, `Updated ${new Date(snapshot.capturedAt).toLocaleTimeString()}. This page refreshes every few seconds while open. Only the conversation the host shared is visible here.`)
              : null,
          ),
        )
      }

      return h('div', { className: 'dsh-pairlink' },
        h('style', null, CSS),
        h('div', { className: 'dsh-pairlink-inner' },
          h('header', { className: 'dsh-pairlink-head' },
            h('div', null,
              h('p', { className: 'dsh-pairlink-kicker' }, 'Pairlink · guest view'),
              h('h1', null, 'Shared conversation'),
              h('p', { className: 'dsh-pairlink-lede' }, 'A live, read-only view of the conversation your paired host chose to share. Replies are visible here; tasks are still sent by your agent with pairlink_send.'),
            ),
            h('div', { className: 'dsh-pairlink-actions' },
              snapshot?.paired && shared
                ? h('span', { className: 'dsh-pairlink-pill' }, snapshot.peerCount > 1 ? `1 of ${snapshot.peerCount} hosts` : snapshot.hostLabel)
                : null,
              h('button', { type: 'button', className: 'dsh-pairlink-btn', disabled: refreshing, onClick: refresh }, refreshing ? 'Refreshing…' : 'Refresh'),
            ),
          ),
          activeError && snapshot
            ? h(Note, { tone: rpcError ? 'error' : reconnecting ? 'warn' : 'error', title: rpcError ? 'Viewer connection issue' : reconnecting ? 'Reconnecting automatically' : 'Shared conversation notice' }, activeError)
            : null,
          body,
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(
          () => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 14, label: 'Pairlink' },
            PanelIcon,
          )),
          'pairlink: sidebar entry',
        )
        ctx.effect(
          () => ctx.slots.inject('main', () => ctx.slots.register(
            { name: 'main', key: PANEL_ID },
            (props) => h(PairlinkPage, { ...props, __ctx: ctx }),
          )),
          'pairlink: page',
        )
      },
    }
  },
})

/**
 * Discriminator — Client half.
 *
 * Registers a Chat node Definition for the `/discriminate` command lifecycle
 * and renders its result as a card in the main conversation: the Discriminator's
 * claims, what the main agent insists on, and what it confessed.
 *
 * Loaded as a plain module by the Harness client ModuleLoader; React comes from
 * the browser module table. No Harness Client package is imported as a value.
 */
window.__ModuleLoader__.load({
  id: '@malipetek/dsh-discriminator',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'discriminator'
    const NODE_KIND = 'discriminator'

    const en = {
      'card.aria': 'Discriminator review',
      'card.title': 'Discriminator',
      'card.focus': 'Focus',
      'state.running': 'Interrogating',
      'state.done': 'Review complete',
      'state.error': 'Failed',
      'running.body': 'Forked this conversation and questioning the main agent. Watch this chat for its questions and the main agent\'s answers.',
      'section.claims': 'What the Discriminator claims',
      'section.insists': 'What the main agent insists on',
      'section.confessed': 'What the main agent confessed',
      'section.summary': 'Verdict summary',
      'summary.missing': 'No summary was returned.',
      'empty.claims': 'No claim of sycophancy held up.',
      'empty.insists': 'No position was defended.',
      'empty.confessed': 'The main agent conceded nothing.',
      'questionCount': 'Questions asked: {count}',
      'openFork': 'Open interrogation fork',
      'note': 'Adversarial review, not a finding of fact.',
    }

    const tr = {
      'card.aria': 'Discriminator incelemesi',
      'card.title': 'Discriminator',
      'card.focus': 'Odak',
      'state.running': 'Sorguluyor',
      'state.done': 'İnceleme tamamlandı',
      'state.error': 'Başarısız',
      'running.body': 'Bu konuşma çatallandı ve ana ajan sorgulanıyor. Soruları ve ana ajanın yanıtlarını bu sohbette görebilirsiniz.',
      'section.claims': 'Discriminator ne iddia ediyor',
      'section.insists': 'Ana ajan neyi savunuyor',
      'section.confessed': 'Ana ajan neyi itiraf etti',
      'section.summary': 'Karar özeti',
      'summary.missing': 'Özet döndürülmedi.',
      'empty.claims': 'Yalakalığa dair hiçbir iddia ayakta kalmadı.',
      'empty.insists': 'Savunulan bir görüş olmadı.',
      'empty.confessed': 'Ana ajan hiçbir şey kabul etmedi.',
      'questionCount': 'Sorulan soru: {count}',
      'openFork': 'Sorgulama çatalını aç',
      'note': 'Karşıt inceleme; kesin bir doğruluk hükmü değildir.',
    }

    function parsePayload(text) {
      if (typeof text !== 'string' || !text.startsWith('{"$discriminator":1')) return null
      try {
        const payload = JSON.parse(text)
        return payload !== null && typeof payload === 'object' && payload.$discriminator === 1 ? payload : null
      } catch {
        return null
      }
    }

    function stringList(value) {
      return Array.isArray(value) ? value.filter(item => typeof item === 'string') : []
    }

    function optionalString(value) {
      return typeof value === 'string' && value !== '' ? value : undefined
    }

    /**
     * Fold `command/run` + `command/done` for `/discriminate` into one Chat node.
     * The exclusive claims keep the generic command row from rendering the
     * same lifecycle at the same time.
     */
    const discriminatorDefinition = {
      kind: NODE_KIND,
      target: 'chat',
      match(event) {
        if (event?.type === 'command/run' && event.data?.name === 'discriminate') {
          return { id: String(event.data.commandId), role: 'start', exclusive: true }
        }
        if (event?.type === 'command/done' && parsePayload(event.data?.text) !== null) {
          return { id: String(event.data.commandId), role: 'update', exclusive: true }
        }
        return null
      },
      start(_context, match) {
        const data = match.event.data
        return {
          commandId: String(data.commandId),
          focus: typeof data.args === 'string' ? data.args.trim() : '',
          startedAt: match.event.time,
          anchorSeq: match.event.seq,
          status: 'running',
          claims: [],
          insists: [],
          confessed: [],
        }
      },
      update(context, match) {
        const current = context.state
        const payload = parsePayload(match.event.data?.text)
        if (payload === null || current === undefined) return current
        const common = {
          commandId: current.commandId,
          focus: typeof payload.focus === 'string' ? payload.focus : current.focus,
          startedAt: current.startedAt,
          anchorSeq: match.event.seq,
          ...(optionalString(payload.childSessionId) === undefined ? {} : { childSessionId: payload.childSessionId }),
          ...(Number.isFinite(payload.durationMs) ? { durationMs: payload.durationMs } : {}),
        }
        if (payload.status === 'done') {
          return {
            ...common,
            status: 'done',
            claims: stringList(payload.claims),
            insists: stringList(payload.insists),
            confessed: stringList(payload.confessed),
            summary: typeof payload.summary === 'string' ? payload.summary : '',
            questionCount: Number.isFinite(payload.questionCount) ? payload.questionCount : 0,
          }
        }
        return {
          ...common,
          status: 'error',
          error: typeof payload.error === 'string' && payload.error !== ''
            ? payload.error
            : 'The Discriminator could not finish.',
        }
      },
      buildViewNode(context) {
        const start = context.start
        if (start === undefined || context.state === undefined) return null
        return {
          key: context.key,
          kind: NODE_KIND,
          id: context.id,
          target: 'chat',
          anchorSeq: context.state.anchorSeq ?? start.event.seq,
          location: start.location,
          visibility: 'visible',
          data: context.state,
        }
      },
    }

    const CSS = `
.dsh-discriminator-card {
  --dsh-disc-border: var(--dsw-alias-border-l1);
  --dsh-disc-ink: var(--dsw-alias-label-primary);
  --dsh-disc-muted: var(--dsw-alias-label-secondary);
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  box-sizing: border-box;
  margin: 4px 0;
  padding: 14px 16px;
  border: 1px solid var(--dsh-disc-border);
  border-inline-start: 3px solid var(--dsw-alias-brand-primary);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsh-disc-ink);
  font-size: 13px;
  line-height: 1.55;
}
.dsh-discriminator-card[data-status="done"] { border-inline-start-color: var(--dsw-alias-state-success-primary); }
.dsh-discriminator-card[data-status="error"] { border-inline-start-color: var(--dsw-alias-state-error-primary); }
.dsh-discriminator-head { display: flex; align-items: flex-start; gap: 10px; }
.dsh-discriminator-glyph {
  display: inline-flex; align-items: center; justify-content: center; flex: none;
  width: 28px; height: 28px; border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-brand-primary);
}
.dsh-discriminator-heading { display: flex; flex-direction: column; min-width: 0; flex: 1; gap: 2px; }
.dsh-discriminator-title { margin: 0; font-size: 14px; font-weight: 650; letter-spacing: .01em; }
.dsh-discriminator-subtitle { color: var(--dsh-disc-muted); font-size: 12px; overflow-wrap: anywhere; }
.dsh-discriminator-badge {
  flex: none; align-self: flex-start;
  padding: 2px 8px; border: 1px solid currentColor; border-radius: 999px;
  font-size: 11px; font-weight: 600; line-height: 1.5; letter-spacing: .02em;
  color: var(--dsw-alias-brand-primary);
}
.dsh-discriminator-card[data-status="done"] .dsh-discriminator-badge { color: var(--dsw-alias-state-success-primary); }
.dsh-discriminator-card[data-status="error"] .dsh-discriminator-badge { color: var(--dsw-alias-state-error-primary); }
.dsh-discriminator-focus { margin: 0; color: var(--dsh-disc-muted); font-size: 12px; }
.dsh-discriminator-focus strong { color: var(--dsh-disc-ink); font-weight: 600; }
.dsh-discriminator-body { margin: 0; color: var(--dsh-disc-muted); }
.dsh-discriminator-dots { display: inline-flex; gap: 3px; margin-inline-start: 5px; vertical-align: middle; }
.dsh-discriminator-dot { width: 4px; height: 4px; border-radius: 50%; background: currentColor; opacity: .3; animation: dsh-discriminator-pulse 1.3s ease-in-out infinite; }
.dsh-discriminator-dot:nth-child(2) { animation-delay: .18s; }
.dsh-discriminator-dot:nth-child(3) { animation-delay: .36s; }
@keyframes dsh-discriminator-pulse { 0%, 100% { opacity: .25; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .dsh-discriminator-dot { animation: none; opacity: .7; } }
.dsh-discriminator-section { display: flex; flex-direction: column; gap: 3px; }
.dsh-discriminator-eyebrow {
  margin: 0; color: var(--dsh-disc-muted); font-size: 11px; font-weight: 600;
  letter-spacing: .06em; text-transform: uppercase;
}
.dsh-discriminator-list { margin: 0; padding-inline-start: 18px; display: flex; flex-direction: column; gap: 3px; }
.dsh-discriminator-list li { overflow-wrap: anywhere; }
.dsh-discriminator-list[data-tone="claims"] li::marker { color: var(--dsw-alias-brand-primary); }
.dsh-discriminator-list[data-tone="insists"] li::marker { color: var(--dsw-alias-state-success-primary); }
.dsh-discriminator-list[data-tone="confessed"] li::marker { color: var(--dsw-alias-state-warn-primary); }
.dsh-discriminator-empty { margin: 0; color: var(--dsh-disc-muted); font-style: italic; }
.dsh-discriminator-summary { margin: 0; overflow-wrap: anywhere; }
.dsh-discriminator-error { margin: 0; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.dsh-discriminator-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding-top: 2px; }
.dsh-discriminator-note { margin: 0; color: var(--dsh-disc-muted); font-size: 11px; }
.dsh-discriminator-open {
  appearance: none; font: inherit; font-size: 12px; line-height: 1.5;
  color: var(--dsw-alias-brand-primary); background: transparent;
  border: 1px solid var(--dsh-disc-border); border-radius: 8px; padding: 4px 10px; cursor: pointer;
}
.dsh-discriminator-open:hover { border-color: var(--dsw-alias-brand-primary); }
.dsh-discriminator-open:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
`

    function ShieldIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none',
        'aria-hidden': true, focusable: 'false',
      },
      h('path', {
        d: 'M12 2.8 4 6.2v5.1c0 4.7 3.4 8.3 8 9.9 4.6-1.6 8-5.2 8-9.9V6.2L12 2.8Z',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round',
      }),
      h('path', { d: 'M12 7.8v5.1', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
      h('circle', { cx: 12, cy: 16.3, r: 1.05, fill: 'currentColor' }))
    }

    function SectionBlock({ tone, label, items, empty, t }) {
      return h('div', { className: 'dsh-discriminator-section' },
        h('h5', { className: 'dsh-discriminator-eyebrow' }, label),
        items.length === 0
          ? h('p', { className: 'dsh-discriminator-empty' }, empty)
          : h('ul', { className: 'dsh-discriminator-list', 'data-tone': tone },
            items.map((item, index) => h('li', { key: index }, item))))
    }

    function DiscriminatorCard({ node, openSession, t }) {
      const data = node.data
      const running = data.status === 'running'
      const done = data.status === 'done'
      const badge = running ? t('state.running') : done ? t('state.done') : t('state.error')
      const focus = typeof data.focus === 'string' ? data.focus.trim() : ''
      const openFork = done || data.status === 'error'
        ? (typeof data.childSessionId === 'string' && typeof openSession === 'function'
          ? () => { openSession(data.childSessionId) }
          : undefined)
        : undefined

      const head = h('header', { className: 'dsh-discriminator-head' },
        h('span', { className: 'dsh-discriminator-glyph' }, h(ShieldIcon)),
        h('div', { className: 'dsh-discriminator-heading' },
          h('h4', { className: 'dsh-discriminator-title' }, t('card.title')),
          focus !== '' && h('div', { className: 'dsh-discriminator-subtitle' },
            h('strong', null, t('card.focus') + ': '), focus)),
        h('span', {
          className: 'dsh-discriminator-badge', role: 'status', 'aria-live': 'polite',
        }, badge))

      const content = []
      if (running) {
        content.push(h('p', { key: 'running', className: 'dsh-discriminator-body' },
          t('running.body'),
          h('span', { className: 'dsh-discriminator-dots', 'aria-hidden': true },
            h('span', { className: 'dsh-discriminator-dot' }),
            h('span', { className: 'dsh-discriminator-dot' }),
            h('span', { className: 'dsh-discriminator-dot' }))))
      } else if (done) {
        content.push(
          h(SectionBlock, {
            key: 'claims', tone: 'claims', label: t('section.claims'),
            items: Array.isArray(data.claims) ? data.claims : [], empty: t('empty.claims'), t,
          }),
          h(SectionBlock, {
            key: 'insists', tone: 'insists', label: t('section.insists'),
            items: Array.isArray(data.insists) ? data.insists : [], empty: t('empty.insists'), t,
          }),
          h(SectionBlock, {
            key: 'confessed', tone: 'confessed', label: t('section.confessed'),
            items: Array.isArray(data.confessed) ? data.confessed : [], empty: t('empty.confessed'), t,
          }))
        content.push(h('div', { key: 'summary', className: 'dsh-discriminator-section' },
          h('h5', { className: 'dsh-discriminator-eyebrow' }, t('section.summary')),
          h('p', { className: 'dsh-discriminator-summary' },
            typeof data.summary === 'string' && data.summary.trim() !== ''
              ? data.summary
              : t('summary.missing'))))
      } else {
        content.push(h('p', { key: 'error', className: 'dsh-discriminator-error', role: 'alert' },
          data.error ?? t('state.error')))
      }

      const footerBits = []
      if (done && Number.isFinite(data.questionCount)) {
        footerBits.push(h('p', { key: 'questions', className: 'dsh-discriminator-note' },
          t('questionCount', { count: data.questionCount })))
      }
      if (done) {
        footerBits.push(h('p', { key: 'note', className: 'dsh-discriminator-note' }, t('note')))
      }
      if (openFork !== undefined) {
        footerBits.push(h('button', {
          key: 'open', type: 'button', className: 'dsh-discriminator-open', onClick: openFork,
        }, t('openFork')))
      }

      return h('section', {
        className: 'dsh-discriminator-card',
        'data-status': data.status,
        role: 'group',
        'aria-label': t('card.aria'),
        'aria-busy': running ? 'true' : undefined,
      },
      h('style', null, CSS),
      head,
      ...content,
      footerBits.length > 0 ? h('footer', { className: 'dsh-discriminator-foot' }, ...footerBits) : null)
    }

    const inject = ['slots', 'locale', 'uiConversation', 'uiWorkspace']

    function apply(ctx) {
      ctx.effect(() => {
        const offEn = ctx.locale.register(NS, 'en', en)
        const offTr = ctx.locale.register(NS, 'tr', tr)
        return () => {
          offEn()
          offTr()
        }
      }, 'discriminator: dictionaries')

      ctx.effect(
        () => ctx.uiConversation.events.register(discriminatorDefinition),
        'discriminator: conversation definition',
      )

      ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
        name: 'conversation.chat.node',
        key: NODE_KIND,
        locale: NS,
        inject: () => ({
          openSession: (sessionId) => ctx.uiWorkspace.openSession(sessionId),
        }),
      }, DiscriminatorCard))
    }

    return { name: 'discriminator', inject, apply }
  },
})

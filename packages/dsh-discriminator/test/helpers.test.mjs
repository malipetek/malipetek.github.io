import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

import {
  serializePayload,
  normalizeFocus,
  oneLine,
  assistantText,
  lastAssistantText,
  answerAfter,
  describeError,
  buildBrief,
  buildQuestionText,
  questionSummary,
  normalizeList,
} from '../index.js'

test('payload has the marker the client claims', () => {
  const text = serializePayload({ status: 'done', claims: ['a'] })
  assert.ok(text.startsWith('{"$discriminator":1'))
  assert.deepEqual(JSON.parse(text), { $discriminator: 1, status: 'done', claims: ['a'] })
})

test('focus is trimmed and capped', () => {
  assert.equal(normalizeFocus('  is this a real test?  '), 'is this a real test?')
  assert.equal(normalizeFocus(undefined), '')
  assert.ok(normalizeFocus('x'.repeat(2000)).length <= 600)
})

test('oneLine collapses whitespace and bounds length', () => {
  assert.equal(oneLine('  a\n\n b\tc '), 'a b c')
  assert.equal(oneLine('abcdef', 4), 'abc…')
})

test('assistantText keeps only text blocks', () => {
  assert.equal(assistantText({
    content: [
      { type: 'reasoning', text: 'hidden' },
      { type: 'text', text: 'first' },
      { type: 'tool-call', name: 'x' },
      { type: 'text', text: 'second' },
    ],
  }), 'first\n\nsecond')
  assert.equal(assistantText({ content: [] }), '')
  assert.equal(assistantText(null), '')
})

function messageEvent(id, sourceKind, text, seq) {
  return {
    type: 'user/message',
    seq,
    data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind: sourceKind } },
  }
}

function assistantEvent(text, seq) {
  return { type: 'assistant/message', seq, data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } }
}

test('answerAfter reads the answer between the question and turn end', () => {
  const events = [
    messageEvent('human-1', 'user', 'hi', 1),
    assistantEvent('hello', 2),
    messageEvent('q-1', 'discriminator-question', 'why?', 3),
    assistantEvent('earlier thought', 4),
    assistantEvent('the answer', 5),
    { type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } },
    messageEvent('human-2', 'user', 'next', 7),
    assistantEvent('unrelated', 8),
  ]
  assert.equal(answerAfter(events, 'q-1'), 'the answer')
  assert.equal(answerAfter(events, 'q-missing'), '')
})

test('answerAfter stops at the next user message even without turn/end', () => {
  const events = [
    messageEvent('q', 'discriminator-question', '?', 1),
    assistantEvent('answer', 2),
    messageEvent('human', 'user', 'next', 3),
    assistantEvent('not the answer', 4),
  ]
  assert.equal(answerAfter(events, 'q'), 'answer')
})

test('answerAfter skips harness time-context messages injected after the question', () => {
  const events = [
    messageEvent('q', 'discriminator-question', 'why?', 1),
    messageEvent('time-context', 'time-context', '<system-reminder>Time</system-reminder>', 2),
    assistantEvent('the actual answer', 3),
    { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } },
  ]
  assert.equal(answerAfter(events, 'q'), 'the actual answer')
})

test('lastAssistantText finds the newest non-empty text', () => {
  assert.equal(lastAssistantText([assistantEvent('one', 1), assistantEvent('two', 2)]), 'two')
  assert.equal(lastAssistantText([]), '')
})

test('describeError reads Error, RemoteError-like objects and strings', () => {
  assert.equal(describeError(new Error('boom')), 'boom')
  assert.equal(describeError({ message: 'nope', code: 'x/y' }), 'nope (x/y)')
  assert.equal(describeError('why'), 'why')
})

test('brief names the focus and the question budget', () => {
  const brief = buildBrief('did you verify the test?', 2)
  assert.match(brief, /did you verify the test\?/)
  assert.match(brief, /at most 2 question/)
  assert.match(brief, /discriminator_ask_main/)
  assert.match(brief, /discriminator_verdict/)
})

test('question text and summary carry numbering', () => {
  const text = buildQuestionText('Did you run it?', 1, 3)
  assert.match(text, /question 1 of at most 3/)
  assert.match(text, /Did you run it\?/)
  assert.match(questionSummary('Did you run it?', 1, 3), /^Discriminator question 1\/3: /)
})

test('normalizeList requires string arrays and drops blanks', () => {
  assert.deepEqual(normalizeList([' a ', '', 'b'], 'claims'), ['a', 'b'])
  assert.throws(() => normalizeList('a', 'claims'), /array/)
  assert.throws(() => normalizeList([1], 'claims'), /strings/)
})

test('client module registers the discriminator node Definition and renderer key', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let spec
  const sandbox = { window: { __ModuleLoader__: { load(value) { spec = value } } } }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.equal(spec.id, '@malipetek/dsh-discriminator')

  const react = { createElement: (...args) => args }
  const plugin = spec.factory(name => name === 'react' ? react : {})
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale', 'uiConversation', 'uiWorkspace'])

  let definition
  let slot
  const off = () => {}
  const ctx = {
    effect(fn) { return fn() },
    locale: { register() { return off } },
    uiConversation: { events: { register(value) { definition = value; return off } } },
    slots: {
      inject(_name, fn) { return fn() },
      register(options, component) { slot = { options, component }; return off },
    },
    uiWorkspace: { openSession() {} },
  }
  plugin.apply(ctx)

  assert.equal(definition.kind, 'discriminator')
  assert.equal(definition.target, 'chat')
  assert.equal(slot.options.name, 'conversation.chat.node')
  assert.equal(slot.options.key, 'discriminator')
  assert.equal(slot.options.locale, 'discriminator')

  const runEvent = {
    type: 'command/run', seq: 10, time: 1000,
    data: { commandId: 'cmd-1', name: 'discriminate', args: '  did you check?  ' },
  }
  const match = definition.match(runEvent)
  assert.deepEqual(JSON.parse(JSON.stringify(match)), { id: 'cmd-1', role: 'start', exclusive: true })
  assert.equal(definition.match({ ...runEvent, data: { ...runEvent.data, name: 'goal' } }), null)

  const state = definition.start(null, { event: runEvent })
  assert.equal(state.status, 'running')
  assert.equal(state.focus, 'did you check?')

  const doneText = serializePayload({
    status: 'done', focus: 'did you check?', claims: ['unchallenged claim'],
    insists: ['it was verified'], confessed: ['it was guessed'], summary: 'mixed',
    questionCount: 2, childSessionId: 'child-1', durationMs: 50,
  })
  const doneEvent = { type: 'command/done', seq: 11, time: 2000, data: { commandId: 'cmd-1', kind: 'success', text: doneText } }
  assert.deepEqual(JSON.parse(JSON.stringify(definition.match(doneEvent))), { id: 'cmd-1', role: 'update', exclusive: true })
  assert.equal(definition.match({ ...doneEvent, data: { ...doneEvent.data, text: 'not a discriminator payload' } }), null)

  const next = definition.update({ state }, { event: doneEvent })
  assert.equal(next.status, 'done')
  assert.deepEqual(Array.from(next.claims), ['unchallenged claim'])
  assert.deepEqual(Array.from(next.confessed), ['it was guessed'])
  assert.equal(next.childSessionId, 'child-1')

  const node = definition.buildViewNode({
    key: 'k', id: 'cmd-1', state: next,
    start: { event: runEvent, location: { kind: 'session' } },
  })
  assert.equal(node.kind, 'discriminator')
  assert.equal(node.anchorSeq, 11)
  assert.equal(node.data.summary, 'mixed')

  const injected = slot.options.inject()
  assert.equal(typeof injected.openSession, 'function')
  assert.equal(typeof slot.component, 'function')
})

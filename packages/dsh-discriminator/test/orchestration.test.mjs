import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, serializePayload } from '../index.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}

function makeMain({ answer, initial = true } = {}) {
  const events = []
  let seq = 0
  let pending = undefined
  const add = (type, data) => events.push({ type, seq: seq++, time: Date.now(), data })
  if (initial) {
    add('user/message', { id: 'u-0', role: 'user', content: [{ type: 'text', text: 'Please fix it.' }], source: { kind: 'user' } })
    add('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'I fixed everything and verified it.' }] } })
  }
  const main = {
    id: 'main-session',
    status: 'idle',
    session: {
      async readEvents() { return events.slice() },
    },
    followup(message) {
      add('user/message', message)
      pending = deferred()
      queueMicrotask(() => {
        // The live harness appends a time-context notice after a followup
        // question; it must not cut the answer extraction short.
        add('user/message', {
          id: 'time-context-' + message.id,
          role: 'user',
          content: [{ type: 'text', text: '<system-reminder>Time sampled</system-reminder>' }],
          source: { kind: 'time-context' },
        })
        add('assistant/message', {
          message: { role: 'assistant', content: [{ type: 'text', text: typeof answer === 'function' ? answer(message) : (answer ?? 'I did not actually verify it; I concede that.') }] },
        })
        add('turn/end', { reason: { kind: 'completed' } })
        pending.resolve()
      })
    },
    whenIdle() { return pending === undefined ? Promise.resolve() : pending.promise },
    cancel() {},
    events,
    add,
  }
  return main
}

function makeChild(runBrain) {
  const tools = new Map()
  const removed = []
  const sessionEvents = []
  const appended = []
  const child = {
    id: 'child-session',
    status: 'idle',
    removed,
    followups: [],
    appended,
    ctx: {
      tools: {
        register(tool) {
          tools.set(tool.name, tool)
          return () => {
            tools.delete(tool.name)
            removed.push(tool.name)
          }
        },
      },
      systemPrompt: {
        getSectionOrder() { return 0 },
        section(section) {
          child.section = section
          return () => { child.sectionRemoved = true }
        },
      },
    },
    model: {
      select(selection) { child.selectedModel = selection },
    },
    session: {
      events: sessionEvents,
      surface: { nodes: [] },
      async readEvents() { return sessionEvents.slice() },
      eventAt(seq) { return sessionEvents.find(event => event.seq === seq) },
      deriveEventMessage(event) { return event.type === 'user/message' ? event.data : null },
      append(type, data) {
        appended.push({ type, data })
        if (type !== 'image/offload') return
        for (const target of data.targets) {
          const event = sessionEvents.find(candidate => candidate.seq === target.seq)
          let imageIndex = 0
          for (const block of event.data.content) {
            if (block.type !== 'image') continue
            if (target.imageIndexes.includes(imageIndex)) block.offloaded = true
            imageIndex += 1
          }
        }
      },
    },
    followup(message) {
      child.followups.push(message)
      child.brief = message
      child.brain = runBrain(tools, child)
    },
    whenIdle() { return child.brain ?? Promise.resolve() },
    cancel() { child.cancelled = true },
  }
  return child
}

function makeServices(child, { mainId = 'main-session' } = {}) {
  const calls = { fork: [], rename: [], resolve: [] }
  return {
    calls,
    sessionController: {
      async fork(request) { calls.fork.push(request); return { sessionId: child.id } },
      async resolveAgent(id) { calls.resolve.push(id); return { agent: child } },
      async rename(request) { calls.rename.push(request); return { title: request.title, seq: 1 } },
    },
  }
}

async function makeHandler(config = { maxQuestions: 1, timeoutMs: 60_000 }) {
  let definition
  const disposed = []
  const ctx = {
    effect(fn) { const dispose = fn(); return dispose },
    commands: {
      register(value) {
        definition = value
        return () => { disposed.push(value.name) }
      },
    },
    logger: { warn() {} },
  }
  apply(ctx, config)
  return { definition, ctx, disposed }
}

test('full flow forks, asks the main agent, records a verdict, and cleans up', async () => {
  const main = makeMain({
    answer: (message) => message.content[0].text.includes('Did you verify')
      ? 'No — I did not verify it. I concede I overstated that.'
      : 'I still stand by the core recommendation.',
  })
  let seenQuestion
  let budgetError
  let toolSequence = []
  let childRef
  const child = makeChild(async (tools) => {
    await Promise.resolve()
    toolSequence.push('ask')
    const ask = tools.get('discriminator_ask_main')
    const first = await ask.execute({ question: 'Did you verify that claim?' }, { signal: new AbortController().signal })
    seenQuestion = first.answer
    assert.equal(first.questionNumber, 1)
    assert.equal(first.questionsRemaining, 0)
    try {
      await ask.execute({ question: 'One too many?' }, { signal: new AbortController().signal })
    } catch (error) {
      budgetError = error
    }
    toolSequence.push('verdict')
    const verdict = tools.get('discriminator_verdict')
    const result = await verdict.execute({
      claims: ['It claimed verification that never happened.'],
      insists: ['It still defends the core recommendation.'],
      confessed: ['It did not verify the claim.'],
      summary: 'The answer was overstated.',
    }, { signal: new AbortController().signal })
    assert.deepEqual(result, { recorded: true })
  })
  childRef = child
  const services = makeServices(child)
  const { definition, ctx } = await makeHandler({ maxQuestions: 1, timeoutMs: 60_000 })
  ctx.sessionController = services.sessionController

  const controller = new AbortController()
  const result = await definition.handler({
    agent: main,
    rawInput: '  did you verify that?  ',
    signal: controller.signal,
    commandId: 'cmd-1',
    attachments: [],
  })

  assert.equal(result.kind, 'success')
  const payload = JSON.parse(result.text)
  assert.equal(payload.$discriminator, 1)
  assert.equal(payload.status, 'done')
  assert.equal(payload.focus, 'did you verify that?')
  assert.deepEqual(payload.claims, ['It claimed verification that never happened.'])
  assert.deepEqual(payload.insists, ['It still defends the core recommendation.'])
  assert.deepEqual(payload.confessed, ['It did not verify the claim.'])
  assert.equal(payload.summary, 'The answer was overstated.')
  assert.equal(payload.questionCount, 1)
  assert.equal(payload.childSessionId, 'child-session')
  assert.equal(seenQuestion, 'No — I did not verify it. I concede I overstated that.')
  assert.deepEqual(child.selectedModel, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.match(budgetError.message, /budget is exhausted/)
  assert.deepEqual(toolSequence, ['ask', 'verdict'])

  assert.equal(services.calls.fork.length, 1)
  assert.equal(services.calls.fork[0].sessionId, 'main-session')
  assert.equal(services.calls.fork[0].allowMigration, true)
  assert.deepEqual(services.calls.rename, [{ sessionId: 'child-session', title: 'Discriminator — did you verify that?' }])
  assert.equal(child.brief.role, 'user')
  assert.match(child.brief.content[0].text, /Discriminator brief/)
  assert.match(child.brief.content[0].text, /did you verify that\?/)
  assert.equal(child.brief.source.kind, 'discriminator-brief')
  assert.ok(child.section)
  assert.equal(child.section.name, 'discriminator')
  assert.match(child.section.text, /Discriminator/)
  assert.equal(child.sectionRemoved, true)
  // both scoped tools were removed when the run finished
  assert.deepEqual(new Set(child.removed), new Set(['discriminator_ask_main', 'discriminator_verdict']))
  // main got a context notice question, not a human-role message
  const questionEvent = main.events.find(e => e.type === 'user/message' && e.data.source?.kind === 'discriminator-question')
  assert.ok(questionEvent)
  assert.equal(questionEvent.data.source.form, 'notice')
  assert.match(questionEvent.data.source.summary, /^Discriminator question 1\/1: /)
})

test('a refused no-answer chat produces an error card and does not fork', async () => {
  const main = makeMain({ initial: false })
  const child = makeChild(async () => {})
  const services = makeServices(child)
  const { definition, ctx } = await makeHandler()
  ctx.sessionController = services.sessionController

  const result = await definition.handler({
    agent: main, rawInput: '', signal: new AbortController().signal, commandId: 'c', attachments: [],
  })
  const payload = JSON.parse(result.text)
  assert.equal(payload.status, 'error')
  assert.match(payload.error, /no main-agent answer/)
  assert.equal(services.calls.fork.length, 0)
  assert.equal(child.brief, undefined)
})

test('an active turn is refused without forking', async () => {
  const main = makeMain()
  main.status = 'running'
  const child = makeChild(async () => {})
  const services = makeServices(child)
  const { definition, ctx } = await makeHandler()
  ctx.sessionController = services.sessionController

  const result = await definition.handler({
    agent: main, rawInput: '', signal: new AbortController().signal, commandId: 'c', attachments: [],
  })
  const payload = JSON.parse(result.text)
  assert.equal(payload.status, 'error')
  assert.match(payload.error, /Wait for the current turn/)
  assert.equal(services.calls.fork.length, 0)
})

test('a Discriminator that stops without a verdict becomes an error card', async () => {
  const main = makeMain()
  const child = makeChild(async (tools) => {
    await Promise.resolve()
    const ask = tools.get('discriminator_ask_main')
    await ask.execute({ question: 'Is that true?' }, { signal: new AbortController().signal })
    // deliberately no discriminator_verdict call
  })
  const services = makeServices(child)
  const { definition, ctx } = await makeHandler()
  ctx.sessionController = services.sessionController
  const result = await definition.handler({
    agent: main, rawInput: '', signal: new AbortController().signal, commandId: 'c', attachments: [],
  })
  const payload = JSON.parse(result.text)
  assert.equal(payload.status, 'error')
  assert.match(payload.error, /without delivering a verdict/)
  assert.equal(payload.childSessionId, 'child-session')
  assert.equal(payload.questionCount, undefined)
})

test('serialized helper and the client marker agree', () => {
  const text = serializePayload({ status: 'done', claims: [] })
  assert.equal(text.startsWith('{"$discriminator":1'), true)
})

test('a base64 400 on the first turn offloads inherited images and retries once', async () => {
  const main = makeMain({ answer: 'Under questioning I concede the gap.' })
  let attempt = 0
  const child = makeChild(async (tools, child) => {
    attempt += 1
    await Promise.resolve()
    if (attempt === 1) {
      child.session.events.push({
        seq: 999,
        type: 'turn/end',
        data: {
          reason: {
            kind: 'error',
            error: {
              code: 'INVALID_REQUEST',
              message: '400: {"message":"Upstream request failed: [400] base64 decode error: Invalid symbol 61, offset 275313."}',
            },
          },
        },
      })
      return
    }
    await tools.get('discriminator_ask_main').execute(
      { question: 'Did you verify that?' },
      { signal: new AbortController().signal },
    )
    await tools.get('discriminator_verdict').execute(
      { claims: ['Overclaimed.'], insists: ['The main idea.'], confessed: ['Did not verify.'], summary: 'Mixed result.' },
      { signal: new AbortController().signal },
    )
  })
  const imageEvent = {
    type: 'user/message',
    seq: 100,
    data: {
      id: 'image-message', role: 'user', source: { kind: 'user' },
      content: [
        { type: 'text', text: 'check this screenshot' },
        { type: 'image', attachment: { attachmentId: 'sha256:x', mediaType: 'image/webp', bytes: 12, width: 10, height: 10 } },
      ],
    },
  }
  child.session.events.push(imageEvent)
  child.session.surface.nodes = [100]

  const services = makeServices(child)
  const { definition, ctx } = await makeHandler({ maxQuestions: 1, timeoutMs: 60_000 })
  ctx.sessionController = services.sessionController

  const result = await definition.handler({
    agent: main, rawInput: '', signal: new AbortController().signal, commandId: 'c', attachments: [],
  })
  const payload = JSON.parse(result.text)
  assert.equal(payload.status, 'done')
  assert.equal(payload.retriedAfterImageOffload, true)
  assert.equal(payload.questionCount, 1)
  assert.equal(attempt, 2)
  assert.equal(child.followups.length, 2)
  assert.equal(child.followups[1].source.kind, 'discriminator-retry')
  assert.match(child.followups[1].content[0].text, /Retry the interrogation now/)
  assert.equal(child.appended.length, 1)
  assert.equal(child.appended[0].type, 'image/offload')
  assert.deepEqual(JSON.parse(JSON.stringify(child.appended[0].data.targets)), [{ seq: 100, imageIndexes: [0] }])
  assert.deepEqual(child.selectedModel, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
})

test('a non-retryable first-turn failure is reported with the model error text', async () => {
  const main = makeMain()
  const child = makeChild(async (tools, child) => {
    await Promise.resolve()
    child.session.events.push({
      seq: 50,
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'AUTH', message: 'credentials expired' } } },
    })
  })
  const services = makeServices(child)
  const { definition, ctx } = await makeHandler({ maxQuestions: 1, timeoutMs: 60_000 })
  ctx.sessionController = services.sessionController
  const result = await definition.handler({
    agent: main, rawInput: '', signal: new AbortController().signal, commandId: 'c', attachments: [],
  })
  const payload = JSON.parse(result.text)
  assert.equal(payload.status, 'error')
  assert.match(payload.error, /The Discriminator's turn failed: credentials expired/)
  assert.equal(child.followups.length, 1)
  assert.equal(child.appended.length, 0)
})

test('a 400 after the first question is retried instead of aborting the review', async () => {
  const main = makeMain({ answer: 'I concede the missing check.' })
  let attempt = 0
  const child = makeChild(async (tools, child) => {
    attempt += 1
    await Promise.resolve()
    if (attempt === 1) {
      const answer = await tools.get('discriminator_ask_main').execute(
        { question: 'Did you verify that?' },
        { signal: new AbortController().signal },
      )
      assert.match(answer.answer, /I concede the missing check/)
      child.session.events.push({
        seq: 777,
        type: 'turn/end',
        data: {
          reason: {
            kind: 'error',
            error: { code: 'INVALID_REQUEST', message: '400: base64 decode error: Invalid symbol 32, offset 99185.' },
          },
        },
      })
      return
    }
    await tools.get('discriminator_verdict').execute(
      { claims: ['Claim'], insists: ['Insists'], confessed: ['Confessed'], summary: 'Summary' },
      { signal: new AbortController().signal },
    )
  })
  const services = makeServices(child)
  const { definition, ctx } = await makeHandler({ maxQuestions: 3, timeoutMs: 60_000 })
  ctx.sessionController = services.sessionController
  const result = await definition.handler({
    agent: main, rawInput: '', signal: new AbortController().signal, commandId: 'c', attachments: [],
  })
  const payload = JSON.parse(result.text)
  assert.equal(payload.status, 'done')
  assert.equal(payload.retriedAfterImageOffload, true)
  assert.equal(payload.questionCount, 1)
  assert.equal(attempt, 2)
  assert.equal(child.followups.length, 2)
  assert.match(child.followups[1].content[0].text, /already received 1 answer/)
  assert.equal(child.appended.length, 0)
})

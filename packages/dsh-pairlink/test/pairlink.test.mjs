import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PairlinkService } from '../service.js'
import { startRelayServer } from '../relay/server.mjs'
import { TOOL_NAMES } from '../lib/invite.js'

const SELECTION = { provider: 'test-provider', model: 'test-model' }

function fakeContext({ reply, existing = [] } = {}) {
  const state = { created: [], restrictions: [], disposed: 0, cancelled: 0, existingAgents: new Map() }
  const byId = new Map()
  const listed = []
  const defaultReply = reply ?? ((prompt) => `remote reply for: ${prompt.slice(-80)}`)

  function makeAgent(id, {
    selection = SELECTION,
    cwd,
    parentSession,
    replyFor = defaultReply,
    control = {},
  } = {}) {
    const events = []
    let seq = 0
    let idle = Promise.resolve()
    const session = {
      id,
      header: { id, ...(cwd ? { cwd } : {}), ...(parentSession ? { parentSession } : {}) },
      get seq() { return seq },
      snapshotEvents(from = 0) { return events.filter((event) => event.seq >= from) },
    }
    const agent = {
      id,
      session,
      model: { current: () => selection },
      ctx: {
        tools: {
          restrict(filter) {
            state.restrictions.push({ sessionId: id, filter })
            return () => {}
          },
        },
      },
      followup(message) {
        const prompt = message.content.map((block) => block.text ?? '').join('')
        const finish = () => {
          const text = typeof replyFor === 'function' ? replyFor(prompt) : replyFor
          events.push({ seq: seq++, type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
          events.push({ seq: seq++, type: 'turn/end', data: { reason: { kind: 'completed' } } })
        }
        events.push({ seq: seq++, type: 'user/message', data: message })
        if (control.hold) {
          idle = new Promise((resolve) => {
            control.release = () => {
              finish()
              resolve()
            }
          })
          control.started = true
        } else {
          finish()
          idle = Promise.resolve()
        }
      },
      whenIdle() { return idle },
      cancel() { state.cancelled += 1 },
    }
    byId.set(id, agent)
    return agent
  }

  for (const spec of existing) {
    const agent = makeAgent(spec.id, {
      selection: spec.selection,
      cwd: spec.cwd,
      parentSession: spec.parentSession,
      replyFor: spec.reply ?? ((prompt) => `existing reply for: ${prompt.slice(-80)}`),
      control: spec.control,
    })
    state.existingAgents.set(spec.id, agent)
    listed.push({
      sessionId: spec.id,
      updatedAt: spec.updatedAt ?? Date.now(),
      agentAvailable: true,
      running: false,
      blank: spec.blank === true,
      ...(spec.origin ? { origin: spec.origin } : {}),
      ...(spec.parentSessionId ? { parentSessionId: spec.parentSessionId } : {}),
      cwd: spec.cwd ?? '/tmp/existing-workspace',
      projections: { kind: 'sequenced', asOfSeq: 0, values: { title: spec.title ?? `Conversation ${spec.id}` } },
    })
  }

  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ ...SELECTION }) }
      if (name === 'workingDirectory') {
        return { defaultDirectory: '/tmp/pairlink-test-workspace', get: () => '/tmp/pairlink-test-workspace' }
      }
      if (name === 'agentPresets') return { presetForSession: () => 'standard' }
      if (name === 'sessionController') {
        return {
          async list() { return { items: listed.map((item) => ({ ...item })) } },
          async resolveAgent(id) {
            const agent = byId.get(id)
            return agent
              ? { agent }
              : { error: { code: 'session/not-found', message: `Session ${id} was not found` } }
          },
          async events(request) {
            const id = request?.address?.sessionId
            const agent = byId.get(id)
            return {
              records: (agent?.session.snapshotEvents(0) ?? []).map((event) => ({ type: 'event', event })),
              hasMore: false,
            }
          },
        }
      }
      return undefined
    },
    agents: {
      get(id) { return byId.get(id) },
      async create(options) {
        const agent = makeAgent(options.sessionId, {
          selection: options.agentOptions ?? SELECTION,
          cwd: options.meta?.cwd,
        })
        const handle = { agent, dispose: async () => { state.disposed += 1 } }
        state.created.push({ options, handle })
        return handle
      },
    },
  }
  return { ctx, state }
}

function ownerExec(id = 'owner-session') {
  return {
    agent: {
      id,
      session: { id },
      model: { current: () => ({ ...SELECTION }) },
    },
  }
}

async function until(predicate, message = 'condition', timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for ${message}`)
}

function inviteToken(inviteText) {
  const match = inviteText.match(/PAIRLINK1\.[A-Za-z0-9_-]+/)
  assert.ok(match, 'an invite token is present')
  return match[0]
}

function loopbackAddress(inviteText) {
  const match = inviteText.match(/ws:\/\/127\.0\.0\.1:\d+\/pairlink/)
  assert.ok(match, 'a loopback direct address is present')
  return match[0].replace(/^ws:\/\//, '')
}

function requestDetails(requestText) {
  const id = requestText.match(/request_id: (req-[a-f0-9]+)/)?.[1]
  const sas = requestText.match(/SAS\): (\d{6})/)?.[1]
  assert.ok(id, 'request id is shown')
  assert.ok(sas, 'SAS is shown')
  return { id, sas }
}

async function pairForTest(host, joiner, hostExec, joinerExec) {
  const inviteText = await host.invite({ label: 'Host test desktop' }, hostExec)
  await joiner.join({
    invite: inviteToken(inviteText),
    address: loopbackAddress(inviteText),
    name: 'join-test-desktop',
    wait_seconds: 0,
  }, joinerExec)
  const requestText = await until(() => host.requests(hostExec).includes('request_id:') ? host.requests(hostExec) : null, 'request')
  const { id, sas } = requestDetails(requestText)
  await host.decide({ request_id: id, decision: 'approve', sas }, hostExec)
  await until(() => joiner.outboundPeers.size === 1, 'approval')
  return [...joiner.outboundPeers.values()][0]
}

test('direct pairing requires approval, runs the task in a restricted remote session, and returns the reply', async (t) => {
  const hostFake = fakeContext({ reply: () => 'Remote answer: the fish is blue.' })
  const joinerFake = fakeContext()
  const host = new PairlinkService(hostFake.ctx, { listenHost: '127.0.0.1', persist: false, joinWaitSeconds: 0, sendWaitSeconds: 5 })
  const joiner = new PairlinkService(joinerFake.ctx, { listenHost: '127.0.0.1', persist: false, joinWaitSeconds: 0, sendWaitSeconds: 5 })
  t.after(async () => {
    await host.dispose()
    await joiner.dispose()
  })
  const hostExec = ownerExec('host-owner')
  const joinerExec = ownerExec('joiner-owner')

  const inviteText = await host.invite({ label: 'Host test desktop' }, hostExec)
  assert.match(inviteText, /PAIRLINK1\./)
  assert.match(inviteText, /Workspace offered to tasks: \/tmp\/pairlink-test-workspace/)
  const joinedText = await joiner.join({
    invite: inviteToken(inviteText),
    address: loopbackAddress(inviteText),
    name: 'join-test-desktop',
    wait_seconds: 0,
  }, joinerExec)
  assert.match(joinedText, /Join request sent to Host test desktop/)

  const requestText = await until(() => {
    const text = host.requests(hostExec)
    return text.includes('request_id:') ? text : null
  }, 'the host pairing request')
  assert.match(requestText, /Workspace tasks will run in: \/tmp\/pairlink-test-workspace/)
  assert.equal(host.inboundPeers.size, 0, 'joining does not grant access before explicit approval')
  const { id, sas } = requestDetails(requestText)
  assert.match(joinedText, new RegExp(`SAS\\): ${sas}`))

  await assert.rejects(
    async () => host.decide({ request_id: id, decision: 'approve', sas: '000000' }, hostExec),
    /verification code does not match/i,
  )
  assert.equal(host.inboundPeers.size, 0)

  const approval = await host.decide({ request_id: id, decision: 'approve', sas }, hostExec)
  assert.match(approval, /Approved\. Paired with join-test-desktop/)
  await until(() => joiner.outboundPeers.size === 1, 'the joining desktop to see approval')
  const peer = [...joiner.outboundPeers.values()][0]
  assert.match(joiner.status(joinerExec), new RegExp(peer.id))
  assert.match(host.status(hostExec), new RegExp(peer.id))
  assert.equal(host.activeInvite, null, 'the one-time invitation is consumed by approval')
  assert.equal(joiner.pendingJoins.size, 0)
  assert.match(approval, /Ongoing access/)
  await assert.rejects(
    async () => host.send({ message: 'try to send back' }, hostExec),
    /hosting a paired guest.*guest to host.*ask that guest to create an invitation/i,
  )

  const resultText = await joiner.send({ message: 'Which colour is the fish?', wait_seconds: 5 }, joinerExec)
  assert.match(resultText, /Remote answer: the fish is blue\./)
  assert.match(resultText, new RegExp(`Task task-[a-f0-9]+ result from Host test desktop`))

  assert.equal(hostFake.state.created.length, 1)
  const created = hostFake.state.created[0]
  assert.equal(created.options.meta.cwd, '/tmp/pairlink-test-workspace')
  assert.equal(created.options.meta.agentPreset, 'standard')
  assert.deepEqual(created.options.agentOptions, SELECTION)
  assert.ok(hostFake.state.restrictions.some((entry) =>
    entry.sessionId === created.options.sessionId &&
    TOOL_NAMES.every((name) => entry.filter.deny.includes(name))))
  assert.ok(host.remoteAgentIds.has(created.handle.agent.id))
  await assert.rejects(
    async () => host.invite({}, { agent: { id: created.handle.agent.id } }),
    /only to this desktop’s owner/,
  )

  // The same remote session carries the conversation to later tasks.
  const second = await joiner.send({ message: 'And its size?', wait_seconds: 5 }, joinerExec)
  assert.match(second, /result from Host test desktop/)
  assert.equal(hostFake.state.created.length, 1, 'the remote session is reused')

  const pendingPromise = joiner.send({ message: 'A short wait', wait_seconds: 0 }, joinerExec)
  const pending = await pendingPromise
  const taskId = pending.match(/Task (task-[a-f0-9]+)/)?.[1]
  assert.ok(taskId)
  assert.match(pending, /still running|result from/) // fake replies are immediate, so this may already be done

  const closed = await host.close({ peer_id: peer.id }, hostExec)
  assert.match(closed, /Closed pairing/)
  assert.equal(host.inboundPeers.size, 0)
  await until(() => joiner.outboundPeers.size === 0, 'the joining desktop to notice closure')
  assert.equal(hostFake.state.disposed, 1)
})

test('the host can share an existing conversation, and the guest’s task runs there', async (t) => {
  const sharedControl = {}
  const hostFake = fakeContext({
    existing: [
      {
        id: 'existing-chat-1',
        title: 'Existing chat about fish',
        cwd: '/tmp/existing-fish',
        reply: () => 'Shared answer: tuna.',
        control: sharedControl,
      },
      {
        id: 'existing-chat-2',
        title: 'Existing chat about tanks',
        cwd: '/tmp/existing-tanks',
        reply: () => 'Tank answer.',
      },
      { id: 'subagent-chat', title: 'Subagent chat', origin: 'subagent' },
      { id: 'blank-chat', title: 'Blank chat', blank: true },
    ],
  })
  const host = new PairlinkService(hostFake.ctx, { listenHost: '127.0.0.1', persist: false, joinWaitSeconds: 0, sendWaitSeconds: 5 })
  const joiner = new PairlinkService(fakeContext().ctx, { listenHost: '127.0.0.1', persist: false, joinWaitSeconds: 0, sendWaitSeconds: 5 })
  t.after(async () => { await host.dispose(); await joiner.dispose() })
  const hostExec = ownerExec('host-owner')
  const joinerExec = ownerExec('joiner-owner')
  const guestPeer = await pairForTest(host, joiner, hostExec, joinerExec)
  const beforeShareView = await joiner.view()
  assert.equal(beforeShareView.paired, true)
  assert.equal(beforeShareView.hostLabel, 'Host test desktop')
  assert.equal(beforeShareView.shared, null)
  assert.deepEqual(beforeShareView.messages, [])

  const listed = await host.sessions({}, hostExec)
  assert.match(listed, /existing-chat-1 — "Existing chat about fish"/)
  assert.match(listed, /existing-chat-2 — "Existing chat about tanks"/)
  assert.doesNotMatch(listed, /subagent-chat/)
  assert.doesNotMatch(listed, /blank-chat/)
  assert.match(await host.sessions({ query: 'fish' }, hostExec), /existing-chat-1/)
  assert.doesNotMatch(await host.sessions({ query: 'fish' }, hostExec), /existing-chat-2/)
  await assert.rejects(
    host.shareSession({ session_id: 'subagent-chat' }, hostExec),
    /No shareable conversation has session_id/,
  )

  const shareText = await host.shareSession({ session_id: 'existing-chat-1' }, hostExec)
  assert.match(shareText, /Sharing conversation "Existing chat about fish" \(existing-chat-1\) with join-test-desktop/)
  await until(() => guestPeer.shared?.sessionId === 'existing-chat-1', 'the guest to learn the shared conversation')
  assert.match(joiner.status(joinerExec), /shared conversation "Existing chat about fish" \(existing-chat-1\)/)
  assert.match(host.status(hostExec), /sharing conversation "Existing chat about fish" \(existing-chat-1\)/)

  sharedControl.hold = true
  sharedControl.started = false
  const sendPromise = joiner.send({ message: 'What did we decide about the fish?', wait_seconds: 5 }, joinerExec)
  await until(() => sharedControl.started === true, 'the existing conversation to receive the task')
  await assert.rejects(
    host.invite({}, ownerExec('existing-chat-1')),
    /only to this desktop’s owner/,
  )
  await assert.rejects(
    host.shareSession({ session_id: 'existing-chat-2' }, hostExec),
    /Wait for that guest’s current and queued Pairlink tasks/,
  )
  sharedControl.release()
  const answer = await sendPromise
  assert.match(answer, /Shared answer: tuna\./)
  assert.match(answer, /\[Ran in shared conversation "Existing chat about fish" \(existing-chat-1\)\.\]/)
  const sharedView = await joiner.view()
  assert.equal(sharedView.sessionId, 'existing-chat-1')
  assert.equal(sharedView.title, 'Existing chat about fish')
  assert.equal(sharedView.error, null)
  assert.deepEqual(sharedView.messages.map((message) => [message.role, message.by]), [
    ['user', 'guest'],
    ['assistant', 'host-agent'],
  ])
  assert.equal(sharedView.messages[0].text, 'What did we decide about the fish?', 'the viewer shows the guest’s plain text')
  assert.equal(sharedView.messages[1].text, 'Shared answer: tuna.')
  assert.notEqual(sharedView.messages[1].seq, sharedView.messages[0].seq)
  assert.equal(hostFake.state.created.length, 0, 'a shared task does not create a dedicated session')
  const existingAgent = hostFake.state.existingAgents.get('existing-chat-1')
  const userMessages = existingAgent.session.snapshotEvents(0).filter((event) => event.type === 'user/message')
  assert.equal(userMessages.length, 1)
  assert.equal(typeof userMessages[0].data.id, 'string')
  assert.ok(userMessages[0].data.id.length > 0, 'the shared task message is identified for durable resume')
  assert.equal(userMessages[0].data.role, 'user')
  assert.equal(userMessages[0].data.source.kind, 'user')
  assert.match(userMessages[0].data.content[0].text, /What did we decide about the fish\?/)
  assert.match(userMessages[0].data.content[0].text, /\[pairlink-task:task-[a-f0-9]+\]/)
  await until(() => host.inboundPeers.get(guestPeer.id).queued === 0, 'the host task queue to drain')

  await assert.rejects(
    host.shareSession({ query: 'chat' }, hostExec),
    /More than one conversation matches "chat"/,
  )
  const currentText = await host.shareSession({ session_id: 'current' }, ownerExec('existing-chat-2'))
  assert.match(currentText, /Sharing conversation "Existing chat about tanks" \(existing-chat-2\)/)
  await until(() => guestPeer.shared?.sessionId === 'existing-chat-2', 'the guest to learn the second shared conversation')
  const tankAnswer = await joiner.send({ message: 'What about the tank?', wait_seconds: 5 }, joinerExec)
  assert.match(tankAnswer, /Tank answer\./)
  assert.match(tankAnswer, /shared conversation "Existing chat about tanks" \(existing-chat-2\)/)
  assert.equal(hostFake.state.created.length, 0)
  const secondView = await joiner.view()
  assert.equal(secondView.sessionId, 'existing-chat-2')
  assert.deepEqual(secondView.messages.map((message) => message.text), ['What about the tank?', 'Tank answer.'])

  const unshareText = await host.shareSession({ session_id: 'dedicated' }, hostExec)
  assert.match(unshareText, /Stopped sharing an existing conversation/)
  await until(() => guestPeer.shared === null, 'the guest to clear the shared conversation')
  const clearedView = await joiner.view()
  assert.equal(clearedView.paired, true)
  assert.equal(clearedView.shared, null)
  assert.deepEqual(clearedView.messages, [])
  const dedicatedText = await joiner.send({ message: 'Back to a new session', wait_seconds: 5 }, joinerExec)
  assert.match(dedicatedText, /remote reply for:/)
  assert.doesNotMatch(dedicatedText, /Ran in shared conversation/)
  assert.equal(hostFake.state.created.length, 1, 'returning to dedicated starts a fresh remote session')
  const dedicatedUser = hostFake.state.created[0].handle.agent.session.snapshotEvents(0)
    .find((event) => event.type === 'user/message')
  assert.equal(typeof dedicatedUser.data.id, 'string')
  assert.ok(dedicatedUser.data.id.length > 0, 'dedicated task messages are identified too')
  assert.equal(dedicatedUser.data.role, 'user')
})

test('relay pairing works when the desktops cannot reach each other directly', async (t) => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 })
  const hostFake = fakeContext({ reply: () => 'via relay' })
  const joinerFake = fakeContext()
  const host = new PairlinkService(hostFake.ctx, { listenHost: '127.0.0.1', persist: false, joinWaitSeconds: 0, sendWaitSeconds: 5 })
  const joiner = new PairlinkService(joinerFake.ctx, { listenHost: '127.0.0.1', persist: false, joinWaitSeconds: 0, sendWaitSeconds: 5 })
  t.after(async () => {
    await host.dispose()
    await joiner.dispose()
    await relay.close()
  })
  const hostExec = ownerExec('host-owner')
  const joinerExec = ownerExec('joiner-owner')

  const inviteText = await host.invite({
    label: 'Relay host',
    relay_url: `ws://127.0.0.1:${relay.port}/relay`,
  }, hostExec)
  assert.match(inviteText, /Relay: ws:\/\/127\.0\.0\.1:\d+\/relay/)
  assert.doesNotMatch(inviteText, /Relay unavailable/)

  const joined = await joiner.join({ invite: inviteToken(inviteText), name: 'relay-guest', wait_seconds: 0 }, joinerExec)
  assert.match(joined, /Join request sent to Relay host/)
  const requestText = await until(() => {
    const text = host.requests(hostExec)
    return text.includes('request_id:') ? text : null
  }, 'the relayed pairing request')
  assert.match(requestText, /Route: relay/)
  const { id, sas } = requestDetails(requestText)
  await host.decide({ request_id: id, decision: 'approve', sas }, hostExec)
  await until(() => joiner.outboundPeers.size === 1, 'the relayed approval')
  const peer = [...joiner.outboundPeers.values()][0]
  const answer = await joiner.send({ message: 'Hello over the relay', wait_seconds: 5 }, joinerExec)
  assert.match(answer, /via relay/)
  await host.close({ peer_id: peer.id }, hostExec)
})

test('denying a request closes it, and invite_only cancels an invitation without touching peers', async (t) => {
  const host = new PairlinkService(fakeContext().ctx, { listenHost: '127.0.0.1', persist: false, joinWaitSeconds: 0 })
  const joiner = new PairlinkService(fakeContext().ctx, { listenHost: '127.0.0.1', persist: false, joinWaitSeconds: 0 })
  t.after(async () => { await host.dispose(); await joiner.dispose() })
  const hostExec = ownerExec('host-owner')
  const joinerExec = ownerExec('joiner-owner')

  const inviteText = await host.invite({}, hostExec)
  const pending = await joiner.join({
    invite: inviteToken(inviteText),
    address: loopbackAddress(inviteText),
    wait_seconds: 0,
  }, joinerExec)
  assert.match(pending, /Join request sent/)
  const requestText = await until(() => host.requests(hostExec).includes('request_id:') ? host.requests(hostExec) : null, 'request')
  const { id } = requestDetails(requestText)
  const denied = await host.decide({ request_id: id, decision: 'deny' }, hostExec)
  assert.match(denied, /Declined/)
  assert.equal(host.activeInvite, null)
  await until(() => joiner.pendingJoins.size === 0, 'the declined joiner to clear')
  assert.equal(joiner.outboundPeers.size, 0)
  assert.match(joiner.status(joinerExec), /Recent join outcomes:/)
  assert.match(joiner.status(joinerExec), /declined the pairing request/i)
  assert.match(host.status(hostExec), /Current invitation:\n  none/)

  // A fresh invite can be cancelled without disconnecting anything else.
  await host.invite({}, hostExec)
  assert.ok(host.activeInvite)
  const cancelled = await host.close({ invite_only: true }, hostExec)
  assert.match(cancelled, /Cancelled invitation/)
  assert.equal(host.activeInvite, null)
})

test('invite-only close leaves an approved pairing alive', async (t) => {
  const host = new PairlinkService(fakeContext().ctx, { listenHost: '127.0.0.1', persist: false, joinWaitSeconds: 0, sendWaitSeconds: 5 })
  const joiner = new PairlinkService(fakeContext().ctx, { listenHost: '127.0.0.1', persist: false, joinWaitSeconds: 0, sendWaitSeconds: 5 })
  t.after(async () => { await host.dispose(); await joiner.dispose() })
  const hostExec = ownerExec('host-owner')
  const joinerExec = ownerExec('joiner-owner')

  const inviteText = await host.invite({}, hostExec)
  await joiner.join({ invite: inviteToken(inviteText), address: loopbackAddress(inviteText), wait_seconds: 0 }, joinerExec)
  const requestText = await until(() => host.requests(hostExec).includes('request_id:') ? host.requests(hostExec) : null, 'request')
  const { id, sas } = requestDetails(requestText)
  await host.decide({ request_id: id, decision: 'approve', sas }, hostExec)
  await until(() => joiner.outboundPeers.size === 1, 'approval')
  assert.equal(host.activeInvite, null)
  // invite_only with no invitation is a no-op and cannot disturb the peer
  const text = await host.close({ invite_only: true }, hostExec)
  assert.match(text, /no active invitation/i)
  assert.equal(host.inboundPeers.size, 1)
  assert.equal(joiner.outboundPeers.size, 1)
})

test('relay pairings survive unload, auto-reconnect with the saved share, and explicit close unpairs both sides', async (t) => {
  let relay = await startRelayServer({ host: '127.0.0.1', port: 0 })
  const hostDir = mkdtempSync(join(tmpdir(), 'pairlink-host-'))
  const guestDir = mkdtempSync(join(tmpdir(), 'pairlink-guest-'))
  const active = new Set()
  const options = (storeDir) => ({
    listenHost: '127.0.0.1',
    persist: true,
    storeDir,
    joinWaitSeconds: 0,
    sendWaitSeconds: 5,
    reconnectBaseMs: 100,
    reconnectMaxMs: 500,
  })
  const create = (fake, storeDir) => {
    const service = new PairlinkService(fake.ctx, options(storeDir))
    active.add(service)
    return service
  }
  t.after(async () => {
    for (const service of active) await service.dispose()
    await relay.close()
    rmSync(hostDir, { recursive: true, force: true })
    rmSync(guestDir, { recursive: true, force: true })
  })
  const hostExec = ownerExec('host-owner')
  const guestExec = ownerExec('guest-owner')
  const relayUrl = `ws://127.0.0.1:${relay.port}/relay`

  const hostFake = fakeContext({
    existing: [{ id: 'persist-chat', title: 'Persisted chat', reply: () => 'Persisted reply.' }],
  })
  const guestFake = fakeContext()
  const host = create(hostFake, hostDir)
  const guest = create(guestFake, guestDir)
  const inviteText = await host.invite({ label: 'Persistent host', relay_url: relayUrl }, hostExec)
  await guest.join({ invite: inviteToken(inviteText), name: 'persistent-guest', wait_seconds: 0 }, guestExec)
  const requestText = await until(() => host.requests(hostExec).includes('request_id:') ? host.requests(hostExec) : null, 'request')
  const { id, sas } = requestDetails(requestText)
  await host.decide({ request_id: id, decision: 'approve', sas }, hostExec)
  await until(() => guest.outboundPeers.size === 1, 'approval over relay')
  const originalPeer = [...guest.outboundPeers.values()][0]
  const sharedText = await host.shareSession({ session_id: 'persist-chat' }, hostExec)
  assert.match(sharedText, /read-only Pairlink page/)
  await until(() => originalPeer.shared?.sessionId === 'persist-chat', 'shared conversation to reach the guest')
  const firstAnswer = await guest.send({ message: 'Before restart', wait_seconds: 5 }, guestExec)
  assert.match(firstAnswer, /Persisted reply\./)

  // Simulate both apps unloading/restarting. dispose() must not send an unpair
  // or erase the saved peer; the next services have to restore and reconnect.
  await host.dispose()
  await guest.dispose()
  const hostStore = join(hostDir, 'state.json')
  const guestStore = join(guestDir, 'state.json')
  assert.equal(statSync(hostStore).mode & 0o777, 0o600)
  assert.equal(statSync(guestStore).mode & 0o777, 0o600)
  assert.equal(JSON.parse(readFileSync(hostStore, 'utf8')).inbound[0].target.sessionId, 'persist-chat')
  assert.equal(JSON.parse(readFileSync(guestStore, 'utf8')).outbound[0].shared.sessionId, 'persist-chat')
  assert.equal(JSON.parse(readFileSync(hostStore, 'utf8')).inbound[0].name, 'persistent-guest')

  const hostAfterFake = fakeContext({
    existing: [{ id: 'persist-chat', title: 'Persisted chat', reply: () => 'Persisted reply.' }],
  })
  const guestAfterFake = fakeContext()
  const hostAfter = create(hostAfterFake, hostDir)
  const guestAfter = create(guestAfterFake, guestDir)
  const hostPeerAfter = hostAfter.inboundPeers.get(originalPeer.id)
  const guestPeerAfter = guestAfter.outboundPeers.get(originalPeer.id)
  assert.ok(hostPeerAfter && guestPeerAfter, 'saved peers are restored immediately from disk')
  await until(() => hostPeerAfter.connected === true, 'the host to reconnect automatically', 8000)
  await until(() => guestPeerAfter.connected === true, 'the guest to reconnect automatically', 8000)
  assert.equal(guestPeerAfter.shared.sessionId, 'persist-chat')
  assert.match(hostAfter.status(hostExec), /Persistent host|persistent-guest/)
  assert.match(guestAfter.status(guestExec), /online;.*task target: shared conversation "Persisted chat" \(persist-chat\)/)
  const viewer = await guestAfter.view()
  assert.equal(viewer.connected, true)
  assert.equal(viewer.title, 'Persisted chat')
  assert.equal(typeof viewer.capturedAt, 'number')
  assert.ok(Array.isArray(viewer.messages))
  const answerAfter = await guestAfter.send({ message: 'After restart', wait_seconds: 5 }, guestExec)
  assert.match(answerAfter, /Persisted reply\./)
  assert.match(answerAfter, /\[Ran in shared conversation "Persisted chat" \(persist-chat\)\.\]/)
  const viewerAfter = await guestAfter.view()
  assert.equal(viewerAfter.messages.at(-1).text, 'Persisted reply.')

  // A transient relay outage closes both sockets; neither service may erase
  // the saved peers, and both must recover on their own when the relay is back.
  const relayPort = relay.port
  await relay.close()
  await until(() => hostPeerAfter.connected === false && guestPeerAfter.connected === false, 'both peers to notice the relay outage', 4000)
  relay = await startRelayServer({ host: '127.0.0.1', port: relayPort })
  await until(() => hostPeerAfter.connected === true && guestPeerAfter.connected === true, 'both peers to reconnect after the relay outage', 8000)
  const afterBlip = await guestAfter.send({ message: 'After relay blip', wait_seconds: 5 }, guestExec)
  assert.match(afterBlip, /Persisted reply\./)
  assert.match(afterBlip, /\[Ran in shared conversation "Persisted chat" \(persist-chat\)\.\]/)

  // An explicit close travels as an unpair frame, so the peer must not
  // resurrect the deleted pairing through its reconnect loop.
  await guestAfter.close({ peer_id: originalPeer.id }, guestExec)
  await until(() => hostAfter.inboundPeers.size === 0, 'the host to receive the unpair frame', 3000)
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(hostAfter.inboundPeers.size, 0)
  assert.equal(JSON.parse(readFileSync(hostStore, 'utf8')).inbound.length, 0)
  assert.equal(JSON.parse(readFileSync(guestStore, 'utf8')).outbound.length, 0)
})

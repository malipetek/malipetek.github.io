import test from 'node:test'
import assert from 'node:assert/strict'
import { PairlinkService } from '../service.js'
import { startRelayServer } from '../relay/server.mjs'
import { TOOL_NAMES } from '../lib/invite.js'

const SELECTION = { provider: 'test-provider', model: 'test-model' }

function fakeContext({ reply } = {}) {
  const state = { created: [], restrictions: [], disposed: 0, cancelled: 0 }
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ ...SELECTION }) }
      if (name === 'workingDirectory') {
        return { defaultDirectory: '/tmp/pairlink-test-workspace', get: () => '/tmp/pairlink-test-workspace' }
      }
      if (name === 'agentPresets') return { presetForSession: () => 'standard' }
      return undefined
    },
    agents: {
      async create(options) {
        const events = []
        let seq = 0
        let nextReply = reply ?? ((prompt) => `remote reply for: ${prompt.slice(-80)}`)
        const session = {
          get seq() { return seq },
          snapshotEvents(from = 0) { return events.filter((event) => event.seq >= from) },
        }
        const agent = {
          id: options.sessionId,
          session,
          model: { current: () => options.agentOptions },
          ctx: {
            tools: {
              restrict(filter) {
                state.restrictions.push({ sessionId: options.sessionId, filter })
                return () => {}
              },
            },
          },
          followup(message) {
            const prompt = message.content.map((block) => block.text ?? '').join('')
            const text = typeof nextReply === 'function' ? nextReply(prompt) : nextReply
            events.push({ seq: seq++, type: 'user/message', data: { message } })
            events.push({ seq: seq++, type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
            events.push({ seq: seq++, type: 'turn/end', data: { reason: { kind: 'completed' } } })
          },
          whenIdle() { return Promise.resolve() },
          cancel() { state.cancelled += 1 },
        }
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

test('direct pairing requires approval, runs the task in a restricted remote session, and returns the reply', async (t) => {
  const hostFake = fakeContext({ reply: () => 'Remote answer: the fish is blue.' })
  const joinerFake = fakeContext()
  const host = new PairlinkService(hostFake.ctx, { listenHost: '127.0.0.1', joinWaitSeconds: 0, sendWaitSeconds: 5 })
  const joiner = new PairlinkService(joinerFake.ctx, { listenHost: '127.0.0.1', joinWaitSeconds: 0, sendWaitSeconds: 5 })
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

test('relay pairing works when the desktops cannot reach each other directly', async (t) => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 })
  const hostFake = fakeContext({ reply: () => 'via relay' })
  const joinerFake = fakeContext()
  const host = new PairlinkService(hostFake.ctx, { listenHost: '127.0.0.1', joinWaitSeconds: 0, sendWaitSeconds: 5 })
  const joiner = new PairlinkService(joinerFake.ctx, { listenHost: '127.0.0.1', joinWaitSeconds: 0, sendWaitSeconds: 5 })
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
  const host = new PairlinkService(fakeContext().ctx, { listenHost: '127.0.0.1', joinWaitSeconds: 0 })
  const joiner = new PairlinkService(fakeContext().ctx, { listenHost: '127.0.0.1', joinWaitSeconds: 0 })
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
  const host = new PairlinkService(fakeContext().ctx, { listenHost: '127.0.0.1', joinWaitSeconds: 0, sendWaitSeconds: 5 })
  const joiner = new PairlinkService(fakeContext().ctx, { listenHost: '127.0.0.1', joinWaitSeconds: 0, sendWaitSeconds: 5 })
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

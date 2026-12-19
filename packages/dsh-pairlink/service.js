import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  generatePairCode,
  hostHandshake,
  joinHandshake,
  normalizePairCode,
  pskForCode,
  roomForCode,
} from './lib/secure.js'
import { connectRelay, connectWebSocket, startWsServer } from './lib/ws.js'
import {
  TOOL_NAMES,
  clampWaitSeconds,
  clip,
  decodeInvite,
  defaultLabel,
  encodeInvite,
  formatDuration,
  localDirectUrls,
  normalizeAddress,
  normalizeRelayUrl,
  safeLabel,
  whenText,
} from './lib/invite.js'

const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const PAIRLINK_STORE_VERSION = 1
const STORE_FILE_MODE = 0o600

function defaultStoreDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'pairlink')
}

function validateStoredPeer(raw, kind) {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.id !== 'string' || !/^peer-[a-f0-9]{12}$/.test(raw.id)) return null
  if (typeof raw.psk !== 'string' || typeof raw.room !== 'string' || !/^[a-f0-9]{64}$/.test(raw.room)) return null
  const psk = Buffer.from(raw.psk, 'base64')
  if (psk.length !== 32) return null
  if (typeof raw.relayUrl !== 'string' || !/^wss?:\/\//.test(raw.relayUrl)) return null
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return null
  if (typeof raw.sas !== 'string' || !/^\d{6}$/.test(raw.sas)) return null
  if (kind === 'inbound') {
    if (typeof raw.name !== 'string' || !raw.name) return null
    const target = raw.target && typeof raw.target.sessionId === 'string' && typeof raw.target.title === 'string'
      ? { sessionId: raw.target.sessionId, title: raw.target.title }
      : null
    const selection = raw.selection
      && typeof raw.selection.provider === 'string'
      && typeof raw.selection.model === 'string'
      ? {
          provider: raw.selection.provider,
          model: raw.selection.model,
          ...(typeof raw.selection.reasoningEffort === 'string' ? { reasoningEffort: raw.selection.reasoningEffort } : {}),
        }
      : null
    return {
      id: raw.id,
      name: raw.name,
      sas: raw.sas,
      psk,
      room: raw.room,
      relayUrl: raw.relayUrl,
      createdAt: raw.createdAt,
      target,
      selection,
      cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
      preset: typeof raw.preset === 'string' ? raw.preset : null,
    }
  }
  if (typeof raw.hostLabel !== 'string' || !raw.hostLabel) return null
  const shared = raw.shared && typeof raw.shared.sessionId === 'string' && typeof raw.shared.title === 'string'
    ? { sessionId: raw.shared.sessionId, title: raw.shared.title }
    : null
  return {
    id: raw.id,
    hostLabel: raw.hostLabel,
    sas: raw.sas,
    psk,
    room: raw.room,
    relayUrl: raw.relayUrl,
    createdAt: raw.createdAt,
    shared,
  }
}

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function wait(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function newId(prefix) {
  return `${prefix}-${randomBytes(6).toString('hex')}`
}

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

/** Same shape as @deepseek-ai/dsh-llm createUserMessage: identified, frozen, user-role. */
function createUserMessage({ content, source }) {
  return deepFreeze({ id: randomUUID(), role: 'user', content, source })
}

function conversationTitle(item) {
  const title = item?.projections?.values?.title
  return typeof title === 'string' && title.trim() ? title.trim() : 'Untitled conversation'
}

function conversationMatches(session, query) {
  const needle = query.toLowerCase()
  return session.title.toLowerCase().includes(needle)
    || session.sessionId.toLowerCase().includes(needle)
    || session.cwd.toLowerCase().includes(needle)
}

const TRANSCRIPT_MAX_MESSAGES = 120
const TRANSCRIPT_MAX_MESSAGE_CHARS = 4_000
const TRANSCRIPT_MAX_CHARS = 120_000
const TRANSCRIPT_QUERY_MESSAGES = 200

/** Turn stored session events into the small read-only chat model the viewer renders. */
function transcriptEntry(event) {
  if (!event || typeof event !== 'object') return null
  const seq = typeof event.seq === 'number' ? event.seq : null
  if (seq === null) return null
  if (event.type === 'user/message') {
    const data = event.data
    if (data?.source?.kind !== 'user') return null
    let text = textFromContent(data.content).trim()
    if (!text) return null
    let by = 'host-owner'
    const marker = text.match(/\[pairlink-task:task-[a-f0-9]+\]\s*$/i)
    if (marker) {
      by = 'guest'
      const inner = text.match(/--- BEGIN REMOTE REQUEST ---\n([\s\S]*?)\n--- END REMOTE REQUEST ---/)
      if (inner) text = inner[1].trim()
      else text = text.slice(0, marker.index).trim()
    }
    return { role: 'user', by, seq, text: clip(text, TRANSCRIPT_MAX_MESSAGE_CHARS) }
  }
  if (event.type === 'assistant/message') {
    const blocks = event.data?.message?.content
    if (!Array.isArray(blocks)) return null
    const text = blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (!text) return null
    return { role: 'assistant', by: 'host-agent', seq, text: clip(text, TRANSCRIPT_MAX_MESSAGE_CHARS) }
  }
  return null
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function normalizeSas(value) {
  if (typeof value === 'number') return String(value).padStart(6, '0')
  return String(value ?? '').replace(/\D/g, '')
}

function numberSetting(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

/**
 * State and behavior behind Pairlink's model-facing tools. The service owns its
 * sockets and remote sessions and tears them down when the plugin unloads.
 */
export class PairlinkService {
  constructor(ctx, rawConfig = {}) {
    this.ctx = ctx
    this.rawConfig = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
    this.config = {
      listenHost: typeof this.rawConfig.listenHost === 'string' ? this.rawConfig.listenHost : '0.0.0.0',
      listenPort: numberSetting(this.rawConfig.listenPort, 0, 0, 65535),
      inviteTtlMs: numberSetting(this.rawConfig.inviteTtlMs, 10 * 60_000, 20_000, 24 * 60 * 60_000),
      joinWaitSeconds: numberSetting(this.rawConfig.joinWaitSeconds, 15, 0, 60),
      sendWaitSeconds: numberSetting(this.rawConfig.sendWaitSeconds, 20, 0, 60),
      resultWaitSeconds: numberSetting(this.rawConfig.resultWaitSeconds, 30, 0, 60),
      connectTimeoutMs: numberSetting(this.rawConfig.connectTimeoutMs, 2500, 500, 30_000),
      handshakeTimeoutMs: numberSetting(this.rawConfig.handshakeTimeoutMs, 8000, 500, 60_000),
      maxTaskChars: numberSetting(this.rawConfig.maxTaskChars, 12_000, 100, 100_000),
      maxReplyChars: numberSetting(this.rawConfig.maxReplyChars, 30_000, 100, 200_000),
      maxDirectAddresses: numberSetting(this.rawConfig.maxDirectAddresses, 6, 1, 12),
      persist: this.rawConfig.persist !== false,
      storeDir: typeof this.rawConfig.storeDir === 'string' && this.rawConfig.storeDir
        ? this.rawConfig.storeDir
        : defaultStoreDir(),
      reconnectBaseMs: numberSetting(this.rawConfig.reconnectBaseMs, 500, 50, 60_000),
      reconnectMaxMs: numberSetting(this.rawConfig.reconnectMaxMs, 5_000, 100, 10 * 60_000),
    }
    this.label = safeLabel(this.rawConfig.label || process.env.PAIRLINK_LABEL || defaultLabel(), defaultLabel())
    this.activeInvite = null
    this.inboundPeers = new Map()
    this.outboundPeers = new Map()
    this.pendingJoins = new Map()
    this.recentJoinOutcomes = []
    this.tasks = new Map()
    this.remoteAgentIds = new Set()
    this.remoteBusySessions = new Set()
    this.disposed = false
    this.restoredPeers = []
    this.#loadStore()
    if (this.restoredPeers.length > 0) {
      queueMicrotask(() => {
        if (this.disposed) return
        for (const peer of this.restoredPeers) this.#scheduleReconnect(peer, 0)
      })
    }
    this.typertRemote = Object.freeze({
      service: this,
      serviceKey: 'pairlink',
      namespace: 'pairlink',
    })
  }

  #storePath() {
    return join(this.config.storeDir, 'state.json')
  }

  #warnStore(error) {
    try { this.ctx.logger?.warn?.('pairlink: could not use the saved pairing store', error) } catch { /* ignore */ }
  }

  #loadStore() {
    if (!this.config.persist) return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(this.#storePath(), 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') this.#warnStore(error)
      return
    }
    if (!parsed || parsed.version !== PAIRLINK_STORE_VERSION) return
    const restored = []
    for (const raw of Array.isArray(parsed.inbound) ? parsed.inbound : []) {
      const clean = validateStoredPeer(raw, 'inbound')
      if (!clean || this.inboundPeers.has(clean.id)) continue
      const peer = {
        ...clean,
        closed: false,
        connected: false,
        channel: null,
        connection: null,
        handle: null,
        agentId: null,
        queue: Promise.resolve(),
        queued: 0,
        invite: null,
        reconnectAttempts: 0,
        reconnectTimer: null,
        reconnectConnection: null,
      }
      this.inboundPeers.set(peer.id, peer)
      restored.push(peer)
    }
    for (const raw of Array.isArray(parsed.outbound) ? parsed.outbound : []) {
      const clean = validateStoredPeer(raw, 'outbound')
      if (!clean || this.outboundPeers.has(clean.id)) continue
      const peer = {
        ...clean,
        closed: false,
        connected: false,
        channel: null,
        connection: null,
        taskIds: new Set(),
        pendingTranscripts: new Map(),
        reconnectAttempts: 0,
        reconnectTimer: null,
        reconnectConnection: null,
      }
      this.outboundPeers.set(peer.id, peer)
      restored.push(peer)
    }
    this.restoredPeers = restored
  }

  #saveStore() {
    if (!this.config.persist || this.disposed) return
    const inbound = []
    for (const peer of this.inboundPeers.values()) {
      if (peer.closed || !peer.relayUrl || !peer.room || !peer.psk) continue
      inbound.push({
        id: peer.id,
        name: peer.name,
        sas: peer.sas,
        psk: peer.psk.toString('base64'),
        room: peer.room,
        relayUrl: peer.relayUrl,
        createdAt: peer.createdAt,
        target: peer.target ? { sessionId: peer.target.sessionId, title: peer.target.title } : null,
        selection: peer.selection ? { ...peer.selection } : null,
        cwd: peer.cwd ?? null,
        preset: peer.preset ?? null,
      })
    }
    const outbound = []
    for (const peer of this.outboundPeers.values()) {
      if (peer.closed || !peer.relayUrl || !peer.room || !peer.psk) continue
      outbound.push({
        id: peer.id,
        hostLabel: peer.hostLabel,
        sas: peer.sas,
        psk: peer.psk.toString('base64'),
        room: peer.room,
        relayUrl: peer.relayUrl,
        createdAt: peer.createdAt,
        shared: peer.shared ? { sessionId: peer.shared.sessionId, title: peer.shared.title } : null,
      })
    }
    try {
      const file = this.#storePath()
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      try { chmodSync(dirname(file), 0o700) } catch { /* best effort */ }
      const temporary = `${file}.${process.pid}.tmp`
      writeFileSync(temporary, `${JSON.stringify({ version: PAIRLINK_STORE_VERSION, inbound, outbound }, null, 2)}\n`, { encoding: 'utf8', mode: STORE_FILE_MODE })
      try { chmodSync(temporary, STORE_FILE_MODE) } catch { /* best effort */ }
      renameSync(temporary, file)
    } catch (error) {
      this.#warnStore(error)
    }
  }

  #reconnectDelay(peer) {
    const step = Math.max(0, Math.min(6, (peer.reconnectAttempts || 1) - 1))
    return Math.min(this.config.reconnectMaxMs, this.config.reconnectBaseMs * (2 ** step))
  }

  #scheduleReconnect(peer, delay) {
    if (peer.closed || peer.connected || peer.reconnectTimer || !peer.relayUrl || this.disposed) return
    const timer = setTimeout(() => {
      peer.reconnectTimer = null
      void this.#reconnectOnce(peer)
    }, Math.max(0, delay))
    timer.unref?.()
    peer.reconnectTimer = timer
  }

  #clearReconnect(peer) {
    if (peer.reconnectTimer) {
      clearTimeout(peer.reconnectTimer)
      peer.reconnectTimer = null
    }
    const connection = peer.reconnectConnection
    peer.reconnectConnection = null
    if (connection) {
      try { connection.close(4000, 'Pairing closed.') } catch { /* ignore */ }
    }
  }

  #isInbound(peer) {
    return this.inboundPeers.get(peer.id) === peer
  }

  async #reconnectOnce(peer) {
    if (peer.closed || peer.connected || this.disposed || !peer.relayUrl) return
    const inbound = this.#isInbound(peer)
    if (inbound ? this.inboundPeers.get(peer.id) !== peer : this.outboundPeers.get(peer.id) !== peer) return
    let connection = null
    try {
      connection = await connectRelay(peer.relayUrl, {
        room: peer.room,
        role: inbound ? 'host' : 'join',
        timeoutMs: this.config.connectTimeoutMs,
      })
      if (peer.closed || this.disposed) {
        try { connection.close(4000, 'Pairing closed.') } catch { /* ignore */ }
        return
      }
      peer.reconnectConnection = connection
      const handshake = inbound
        ? await hostHandshake(connection, {
            psk: peer.psk,
            label: this.label,
            peerId: peer.id,
            expectedPeerId: peer.id,
            timeoutMs: 24 * 60 * 60_000,
          })
        : await joinHandshake(connection, {
            psk: peer.psk,
            name: this.label,
            peerId: peer.id,
            timeoutMs: this.config.handshakeTimeoutMs,
          })
      if (peer.reconnectConnection === connection) peer.reconnectConnection = null
      if (peer.closed || this.disposed) {
        try { handshake.channel.close(4000, 'Pairing closed.') } catch { /* ignore */ }
        return
      }
      const channel = handshake.channel
      peer.channel = channel
      peer.connection = connection
      peer.connected = true
      peer.reconnectAttempts = 0
      peer.sas = handshake.sas
      if (inbound) {
        channel.onMessage = (message) => this.#onHostPeerMessage(peer, message)
        channel.onClose = () => {
          if (peer.channel === channel) this.#onInboundClosed(peer)
        }
      } else {
        channel.onMessage = (message) => this.#onOutboundMessage(peer, message)
        channel.onClose = () => {
          if (peer.channel === channel) this.#onOutboundClosed(peer)
        }
      }
    } catch {
      if (connection) {
        if (peer.reconnectConnection === connection) peer.reconnectConnection = null
        try { connection.close(4000, 'Reconnect failed.') } catch { /* ignore */ }
      }
      if (!peer.closed && !this.disposed && peer.relayUrl) {
        peer.reconnectAttempts = Math.min(20, (peer.reconnectAttempts || 0) + 1)
        this.#scheduleReconnect(peer, this.#reconnectDelay(peer))
      }
    }
  }

  #relayPreference(args = {}) {
    if (args.relay_url !== undefined && args.relay_url !== null && args.relay_url !== '') {
      return normalizeRelayUrl(String(args.relay_url))
    }
    return normalizeRelayUrl(process.env.PAIRLINK_RELAY_URL ?? this.rawConfig.relayUrl ?? null)
  }

  #isRemoteAgent(exec) {
    const blocked = (sessionId) => this.remoteAgentIds.has(sessionId) || this.remoteBusySessions.has(sessionId)
    const id = exec?.agent?.id
    if (id && blocked(id)) return true
    let parent = exec?.agent?.session?.header?.parentSession
    for (let depth = 0; parent && depth < 32; depth += 1) {
      if (blocked(parent)) return true
      parent = this.ctx.agents?.get?.(parent)?.session?.header?.parentSession
    }
    return false
  }

  #assertOwner(exec) {
    if (this.#isRemoteAgent(exec)) {
      throw new Error('Pairlink management is available only to this desktop’s owner, not to a paired remote agent.')
    }
  }

  #selectionFor(exec) {
    let selection = null
    try { selection = exec?.agent?.model?.current?.() ?? null } catch { /* fall through */ }
    if (!selection?.provider || !selection?.model) {
      try { selection = this.ctx.get('agentDefaultModel')?.currentSelection?.() ?? null } catch { selection = null }
    }
    if (!selection?.provider || !selection?.model) return null
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    }
  }

  #cwdFor(exec) {
    const workingDirectory = this.ctx.get('workingDirectory')
    if (!workingDirectory) return undefined
    try {
      if (exec?.agent?.session) return workingDirectory.get(exec.agent.session)
    } catch { /* try the default */ }
    try { return workingDirectory.defaultDirectory } catch { return undefined }
  }

  #presetFor(exec) {
    try {
      if (!exec?.agent?.session) return undefined
      return this.ctx.get('agentPresets')?.presetForSession?.(exec.agent.session) ?? undefined
    } catch {
      return undefined
    }
  }

  async invite(args = {}, exec = {}) {
    this.#assertOwner(exec)
    if (this.disposed) throw new Error('Pairlink is no longer active.')
    await this.#finishInvite('A new invitation replaced the previous one.')

    const code = generatePairCode()
    const psk = pskForCode(code)
    const room = roomForCode(code)
    const relayUrl = this.#relayPreference(args)
    const label = args.label === undefined ? this.label : safeLabel(args.label, this.label)
    const selection = this.#selectionFor(exec)
    if (!selection) {
      throw new Error('Pairlink needs a model for remote tasks. Pick a default model, or run pairlink_invite from a session that already has one.')
    }
    const cwd = this.#cwdFor(exec)
    const preset = this.#presetFor(exec)
    const createdAt = Date.now()
    const expiresAt = createdAt + this.config.inviteTtlMs
    const invite = {
      id: newId('invite'),
      code,
      psk,
      room,
      label,
      relayUrl,
      createdAt,
      expiresAt,
      state: 'listening',
      direct: [],
      server: null,
      relayConn: null,
      idleConnections: new Set(),
      request: null,
      failures: 0,
      timer: null,
      selection,
      cwd,
      preset,
      finished: false,
    }

    let server
    try {
      server = await startWsServer({
        host: this.config.listenHost,
        port: this.config.listenPort,
        path: '/pairlink',
        onConnection: (connection) => this.#onDirectConnection(invite, connection),
      })
    } catch (error) {
      throw new Error(`Pairlink could not listen for joins on ${this.config.listenHost}:${this.config.listenPort} (${errorMessage(error)}).`)
    }
    invite.server = server
    invite.direct = localDirectUrls(server.port, this.config.maxDirectAddresses)
    this.activeInvite = invite
    invite.timer = setTimeout(() => {
      void this.#finishInvite('This invitation expired before the host approved a join.', invite)
    }, this.config.inviteTtlMs)
    invite.timer.unref?.()

    let relayWarning = ''
    if (relayUrl) {
      try {
        const conn = await connectRelay(relayUrl, {
          room,
          role: 'host',
          timeoutMs: this.config.connectTimeoutMs,
        })
        if (this.activeInvite !== invite || invite.state !== 'listening') {
          conn.close(4000, 'Invitation already changed.')
        } else {
          invite.relayConn = conn
          this.#awaitFirstJoinHello(invite, conn, false)
        }
      } catch (error) {
        invite.relayUrl = null
        relayWarning = `Relay unavailable: ${errorMessage(error)}. Direct addresses only.`
      }
    }

    if (this.activeInvite !== invite) throw new Error('The invitation ended while it was starting. Try again.')

    const token = encodeInvite({ code, direct: invite.direct, relay: invite.relayUrl })
    const lines = [
      'Pairlink invitation ready. Send your friend this one-line invite:',
      token,
      '',
      `Code: ${code}`,
      `Host name shown to your friend: ${label}`,
      `Direct: ${invite.direct.join('  ')}`,
      invite.relayUrl ? `Relay: ${invite.relayUrl}` : 'Relay: not configured (same network or a reachable address only)',
      `Expires: ${whenText(expiresAt)} (${formatDuration(expiresAt - Date.now())})`,
      `Workspace offered to tasks: ${cwd ?? '(the host agent default directory)'}`,
      '',
      'Your friend should run pairlink_join with that invite. After they say it is sent, run pairlink_requests here and compare the six-digit code with them. If no request is listed yet, wait a moment and retry pairlink_requests; your friend may still be joining. Then run pairlink_decide with decision "approve" to allow the pairing.',
    ]
    if (relayWarning) lines.push('', relayWarning)
    if (!invite.relayUrl) {
      lines.push('', 'For the internet without port forwarding, pass a relay_url (see the plugin README to host one).')
    }
    return lines.join('\n')
  }

  #onDirectConnection(invite, connection) {
    if (this.activeInvite !== invite || invite.state !== 'listening' || invite.finished) {
      try { connection.close(4009, 'This invitation is no longer available.') } catch { /* ignore */ }
      return
    }
    this.#awaitFirstJoinHello(invite, connection, true)
  }

  #awaitFirstJoinHello(invite, connection, direct) {
    if (this.activeInvite !== invite || invite.state !== 'listening' || invite.finished) {
      try { connection.close(4009, 'This invitation is no longer available.') } catch { /* ignore */ }
      return
    }
    invite.idleConnections.add(connection)
    let handled = false
    let timer = null
    const cleanup = () => {
      invite.idleConnections.delete(connection)
      if (timer) clearTimeout(timer)
      timer = null
    }
    if (direct) {
      timer = setTimeout(() => {
        if (handled) return
        handled = true
        cleanup()
        try { connection.close(1000, 'Pairlink handshake timeout.') } catch { /* ignore */ }
      }, this.config.handshakeTimeoutMs + 2000)
      timer.unref?.()
    }
    connection.onMessage = (raw) => {
      if (handled) return
      handled = true
      cleanup()
      void this.#beginHostHandshake(invite, connection, raw)
    }
    connection.onClose = () => {
      if (handled) return
      handled = true
      cleanup()
      if (invite.relayConn === connection) invite.relayConn = null
    }
  }

  async #beginHostHandshake(invite, connection, firstFrame) {
    let handshaken
    try {
      handshaken = await hostHandshake(connection, {
        psk: invite.psk,
        label: invite.label,
        timeoutMs: this.config.handshakeTimeoutMs,
        firstFrame,
      })
    } catch (error) {
      if (invite.relayConn === connection) invite.relayConn = null
      invite.failures += 1
      if (invite.failures >= 5 && this.activeInvite === invite) {
        void this.#finishInvite('Too many failed pairing attempts. Ask the host for a fresh invitation.', invite)
      }
      return
    }

    if (this.activeInvite !== invite || invite.state !== 'listening' || invite.finished || Date.now() >= invite.expiresAt) {
      handshaken.channel.close(4009, 'This invitation is no longer available.')
      return
    }
    const channel = handshaken.channel
    for (const other of [...invite.idleConnections]) {
      if (other === connection) continue
      try { other.close(4000, 'Another desktop is already authenticating.') } catch { /* ignore */ }
    }
    invite.idleConnections.clear()
    invite.state = 'pending'
    const request = {
      id: newId('req'),
      name: safeLabel(handshaken.joinerName, 'Joining desktop'),
      sas: handshaken.sas,
      createdAt: Date.now(),
      connection,
      channel,
    }
    invite.request = request
    channel.onMessage = () => { /* no frames are accepted before approval */ }
    channel.onClose = () => this.#onPendingClose(invite, request)
    try {
      channel.send({ t: 'pending', requestId: request.id })
    } catch {
      this.#onPendingClose(invite, request)
    }
  }

  #onPendingClose(invite, request) {
    if (invite.request !== request) return
    invite.request = null
    if (invite.relayConn === request.connection) invite.relayConn = null
    if (this.activeInvite === invite && invite.state === 'pending') invite.state = 'listening'
  }

  async #finishInvite(reason = 'The host closed this invitation.', only = null) {
    const invite = only ?? this.activeInvite
    if (!invite || invite.finished) return
    invite.finished = true
    if (this.activeInvite === invite) this.activeInvite = null
    if (invite.timer) {
      clearTimeout(invite.timer)
      invite.timer = null
    }
    const request = invite.request
    invite.request = null
    if (request) {
      try { request.channel.send({ t: 'denied', reason }) } catch { /* ignore */ }
      request.channel.close(4000, 'Invitation closed.')
    }
    for (const connection of [...invite.idleConnections]) {
      try { connection.close(4000, 'Invitation closed.') } catch { /* ignore */ }
    }
    invite.idleConnections.clear()
    if (invite.relayConn && invite.relayConn !== request?.connection) {
      try { invite.relayConn.close(4000, 'Invitation closed.') } catch { /* ignore */ }
    }
    invite.relayConn = null
    try { await invite.server?.close() } catch { /* ignore */ }
  }

  requests(exec = {}) {
    this.#assertOwner(exec)
    const invite = this.activeInvite
    const request = invite?.request
    if (!request) {
      return [
        'No pairing request is waiting for approval yet.',
        'If your friend has not yet run pairlink_join with your invite, ask them to do that first. If they just joined, wait a few seconds and run pairlink_requests again.',
        'An invitation expires; use pairlink_status to see the time left.',
      ].join('\n')
    }
    const route = invite.relayConn === request.connection ? 'relay' : 'direct'
    return [
      'One desktop is waiting for your approval:',
      `request_id: ${request.id}`,
      `Name it reports: ${request.name}`,
      `Verification code (SAS): ${request.sas}`,
      `Received: ${whenText(request.createdAt)}`,
      `Route: ${route}`,
      `Workspace tasks will run in: ${invite.cwd ?? '(the host agent default directory)'}`,
      '',
      'Compare the six-digit code out loud with your friend before you do anything else. Approving lets that desktop’s agent send tasks to this computer for the rest of this pairing (ongoing, not per task) until you run pairlink_close. The offered directory is a working directory, not a permission boundary; the remote session uses your normal tools and normal approvals.',
      `After comparing the code, approve with pairlink_decide: request_id "${request.id}", decision "approve", and sas set to the code above. Decline with decision "deny".`,
    ].join('\n')
  }

  async decide(args = {}, exec = {}) {
    this.#assertOwner(exec)
    const invite = this.activeInvite
    const request = invite?.request
    if (!request) throw new Error('There is no pending pairing request to decide. Run pairlink_requests first.')
    if (args.request_id !== request.id) throw new Error('That request_id is not the pending pairing request. Run pairlink_requests to see the current one.')
    const decision = String(args.decision ?? '').toLowerCase()
    if (decision === 'deny') {
      await this.#finishInvite('The host declined the pairing request.', invite)
      return `Declined the pairing request from ${request.name}.`
    }
    if (decision !== 'approve') throw new Error('Set decision to "approve" or "deny".')
    if (Date.now() >= invite.expiresAt) {
      await this.#finishInvite('This invitation expired before the host approved the join.', invite)
      throw new Error('That invitation has expired. Create a fresh pairlink_invite.')
    }
    if (normalizeSas(args.sas) !== request.sas) {
      throw new Error('The verification code does not match. Compare the six-digit code shown by pairlink_requests with the code on your friend’s desktop.')
    }
    if (request.channel.closed) throw new Error('The joining desktop disconnected. Run pairlink_requests or create a new invitation.')

    const peerId = newId('peer')
    const peer = {
      id: peerId,
      name: request.name,
      sas: request.sas,
      channel: request.channel,
      connection: request.connection,
      createdAt: Date.now(),
      invite,
      psk: invite.psk,
      room: invite.room,
      relayUrl: invite.relayUrl ?? null,
      selection: invite.selection,
      cwd: invite.cwd,
      preset: invite.preset,
      handle: null,
      agentId: null,
      target: null,
      queued: 0,
      queue: Promise.resolve(),
      closed: false,
      connected: true,
      reconnectAttempts: 0,
      reconnectTimer: null,
      reconnectConnection: null,
    }
    this.inboundPeers.set(peerId, peer)
    this.activeInvite = null
    invite.state = 'paired'
    invite.request = null
    invite.finished = true
    if (invite.timer) {
      clearTimeout(invite.timer)
      invite.timer = null
    }
    for (const connection of [...invite.idleConnections]) {
      try { connection.close(4000, 'Another desktop has paired.') } catch { /* ignore */ }
    }
    invite.idleConnections.clear()
    invite.server?.stopAccepting().catch(() => {})
    if (invite.relayConn && invite.relayConn !== request.connection) {
      try { invite.relayConn.close(4000, 'Paired over a direct connection.') } catch { /* ignore */ }
      invite.relayConn = null
    }
    request.channel.onMessage = (message) => this.#onHostPeerMessage(peer, message)
    request.channel.onClose = () => {
      if (peer.channel === request.channel) this.#onInboundClosed(peer)
    }
    try {
      request.channel.send({ t: 'approved', peerId })
    } catch (error) {
      this.#dropInboundPeer(peer, 'Could not send approval.')
      throw new Error(`Could not confirm the pairing to the joining desktop: ${errorMessage(error)}`)
    }
    this.#saveStore()
    return [
      `Approved. Paired with ${peer.name}.`,
      `peer_id: ${peerId}`,
      'Ongoing access: that desktop’s agent can send tasks to this agent until you run pairlink_close.',
      `Remote tasks start in a dedicated session with working directory: ${peer.cwd ?? '(the host agent default directory)'}. That directory is not a permission boundary; normal DSH tools and approvals still apply.`,
      'Use pairlink_close with this peer_id to revoke the pairing.',
    ].join('\n')
  }

  #onHostPeerMessage(peer, message) {
    if (peer.closed || !message || typeof message !== 'object') return
    if (message.t === 'unpair') {
      this.#dropInboundPeer(peer, 'The guest closed the pairing.', { notify: false })
      return
    }
    if (message.t === 'transcript_request' && typeof message.id === 'string' && /^view-[a-f0-9]{1,32}$/.test(message.id)) {
      void this.#sendTranscript(peer, message.id)
      return
    }
    if (message.t === 'task') {
      const id = typeof message.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(message.id) ? message.id : null
      const text = typeof message.text === 'string' ? message.text : ''
      if (!id) return
      if (!text.trim() || text.length > this.config.maxTaskChars) {
        try {
          peer.channel.send({
            t: 'result',
            id,
            ok: false,
            error: `A task must be non-empty and at most ${this.config.maxTaskChars} characters.`,
          })
        } catch { /* the peer may already be gone */ }
        return
      }
      peer.queued += 1
      peer.queue = peer.queue
        .then(() => this.#runHostTask(peer, id, text))
        .catch(() => { /* per-task failures are returned over the channel */ })
        .finally(() => { peer.queued = Math.max(0, peer.queued - 1) })
    }
  }

  async #sendTranscript(peer, requestId) {
    const target = peer.target
    let payload
    if (!target) {
      payload = {
        t: 'transcript',
        id: requestId,
        ok: false,
        error: 'The host owner has not shared an existing conversation with you yet. Ask them to run pairlink_sessions and pairlink_share_session.',
      }
    } else {
      try {
        const transcript = await this.#readTranscript(target)
        payload = {
          t: 'transcript',
          id: requestId,
          ok: true,
          sessionId: target.sessionId,
          title: target.title,
          ...transcript,
        }
      } catch (error) {
        payload = {
          t: 'transcript',
          id: requestId,
          ok: false,
          sessionId: target.sessionId,
          title: target.title,
          error: `Could not read the shared conversation: ${errorMessage(error)}`,
        }
      }
    }
    if (peer.closed) return
    try {
      peer.channel.send(payload)
    } catch {
      try {
        peer.channel.send({ t: 'transcript', id: requestId, ok: false, error: 'The shared conversation is too large to display.' })
      } catch { /* the peer may have disconnected */ }
    }
  }

  async #readTranscript(target) {
    if (!target?.sessionId) throw new Error('No conversation is selected.')
    const controller = this.ctx.get('sessionController')
    let records = []
    let hasMore = false
    if (controller?.events) {
      const page = await controller.events({
        address: { kind: 'session', sessionId: target.sessionId },
        maxMessages: TRANSCRIPT_QUERY_MESSAGES,
      }, AbortSignal.timeout(8000))
      records = Array.isArray(page?.records) ? page.records : []
      hasMore = page?.hasMore === true
    } else {
      const live = this.ctx.agents?.get?.(target.sessionId)?.session
      if (!live?.snapshotEvents) throw new Error('This DSH profile cannot read conversation history for the viewer.')
      records = live.snapshotEvents(0).map((event) => ({ type: 'event', event }))
    }
    const entries = records
      .map((record) => transcriptEntry(record?.event ?? record))
      .filter(Boolean)
      .sort((left, right) => left.seq - right.seq)
    const recent = entries.slice(-TRANSCRIPT_MAX_MESSAGES)
    const selected = []
    let totalChars = 0
    for (let index = recent.length - 1; index >= 0; index -= 1) {
      const entry = recent[index]
      if (totalChars + entry.text.length > TRANSCRIPT_MAX_CHARS) break
      selected.unshift(entry)
      totalChars += entry.text.length
    }
    return {
      messages: selected,
      truncated: hasMore || selected.length < entries.length,
      capturedAt: Date.now(),
    }
  }

  async #ensureRemoteAgent(peer) {
    if (peer.handle) return peer.handle
    if (peer.closed) throw new Error('The paired desktop disconnected.')
    if (!peer.selection?.provider || !peer.selection?.model) {
      throw new Error('This desktop has no model selected for remote tasks. Set a default model and invite again.')
    }
    if (this.disposed) throw new Error('Pairlink is no longer active.')
    const meta = {}
    if (peer.cwd) meta.cwd = peer.cwd
    if (peer.preset) meta.agentPreset = peer.preset
    const handle = await this.ctx.agents.create({
      sessionId: randomUUID(),
      meta,
      agentOptions: { ...peer.selection },
    })
    if (peer.closed || this.disposed) {
      try { await handle.dispose() } catch { /* ignore */ }
      throw new Error('The paired desktop disconnected while the remote session was starting.')
    }
    peer.handle = handle
    peer.agentId = handle.agent.id
    this.remoteAgentIds.add(handle.agent.id)
    try {
      handle.agent.ctx.tools.restrict({ deny: TOOL_NAMES })
    } catch (error) {
      this.remoteAgentIds.delete(handle.agent.id)
      peer.handle = null
      peer.agentId = null
      try { await handle.dispose() } catch { /* ignore */ }
      throw new Error(`Pairlink could not restrict its management tools on the remote session: ${errorMessage(error)}`)
    }
    return handle
  }

  async #resolveSharedAgent(target) {
    if (!target?.sessionId) throw new Error('No existing conversation is selected for this guest.')
    const controller = this.ctx.get('sessionController')
    if (controller?.resolveAgent) {
      const result = await controller.resolveAgent(target.sessionId)
      if (result?.agent) return result.agent
      const error = result?.error
      throw new Error(`Could not open the shared conversation${target.title ? ` "${target.title}"` : ''} (${error?.message ?? error?.code ?? 'session unavailable'}). The host owner can list conversations with pairlink_sessions and share it again.`)
    }
    const live = this.ctx.agents?.get?.(target.sessionId)
    if (live) return live
    throw new Error('This desktop cannot resume an existing conversation in this profile. The host owner can share a different conversation or return to a dedicated Pairlink session.')
  }

  #failureFromReason(reason) {
    if (reason?.kind === 'error') return `Model error: ${reason.error?.message ?? 'unknown error'}`
    if (reason?.kind === 'aborted') return 'The host owner stopped the task before it completed.'
    if (reason?.kind === 'blocked') return 'The host blocked the task before it completed.'
    if (reason?.kind === 'interrupted') return 'The task was interrupted before it completed.'
    if (reason?.kind === 'max-tokens') return 'The host agent reached its response limit before it completed.'
    return ''
  }

  async #runHostTask(peer, taskId, text) {
    if (peer.closed) return
    let outcome
    let targetSessionId = null
    let targetTitle = null
    let shared = false
    try {
      const chosen = peer.target
      shared = Boolean(chosen)
      let agent
      if (chosen) {
        targetSessionId = chosen.sessionId
        targetTitle = chosen.title
        agent = await this.#resolveSharedAgent(chosen)
      } else {
        const handle = await this.#ensureRemoteAgent(peer)
        agent = handle.agent
        targetSessionId = agent.id
      }
      const session = agent.session
      const fromSeq = session.seq
      const marker = `[pairlink-task:${taskId}]`
      const prompt = [
        `Pairlink task id: ${taskId}`,
        `Pairlink task from ${peer.name} (a paired DeepSeek Harness desktop).`,
        '',
        'Complete this request on this computer using the same tools and permissions you normally have. The sender will receive only your final assistant reply from this turn, not your reasoning.',
        '',
        '--- BEGIN REMOTE REQUEST ---',
        text,
        '--- END REMOTE REQUEST ---',
        '',
        marker,
      ].join('\n')
      if (shared) this.remoteBusySessions.add(session.id)
      try {
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        }))
        await agent.whenIdle()
      } finally {
        if (shared) this.remoteBusySessions.delete(session.id)
      }
      if (peer.closed || this.disposed) return
      outcome = this.#resultFromSession(session, fromSeq, marker)
      if (outcome.ok) outcome.text = clip(outcome.text, this.config.maxReplyChars)
    } catch (error) {
      outcome = { ok: false, error: errorMessage(error) }
    }
    if (peer.closed) return
    try {
      peer.channel.send(outcome.ok
        ? { t: 'result', id: taskId, ok: true, text: outcome.text, shared, sessionId: targetSessionId, sessionTitle: targetTitle }
        : { t: 'result', id: taskId, ok: false, error: outcome.error, shared, sessionId: targetSessionId, sessionTitle: targetTitle })
    } catch { /* the peer may have disconnected after the turn */ }
  }

  #resultFromSession(session, fromSeq, marker) {
    let events = []
    try { events = session.snapshotEvents(fromSeq) } catch { events = [] }
    const start = events.findIndex((event) =>
      event.type === 'user/message' && textFromContent(event.data?.content).includes(marker))
    if (start < 0) {
      return { ok: false, error: 'The agent did not pick up this Pairlink task before the conversation stopped. Try sending it again after the host conversation is idle.' }
    }
    let answer = ''
    let failure = ''
    let ended = false
    for (let index = start + 1; index < events.length; index += 1) {
      const event = events[index]
      if (event.type === 'assistant/message') {
        const text = textFromContent(event.data?.message?.content)
        if (text.trim()) answer = text
      } else if (event.type === 'turn/end') {
        failure = this.#failureFromReason(event.data?.reason)
        ended = true
        break
      }
    }
    if (answer) return { ok: true, text: answer }
    if (failure) return { ok: false, error: failure }
    if (!ended) return { ok: false, error: 'The Pairlink task did not finish. Try again after the host conversation is idle.' }
    return { ok: true, text: '(The host agent finished without a text reply.)' }
  }

  async #listShareableSessions() {
    const controller = this.ctx.get('sessionController')
    if (!controller?.list) {
      throw new Error('This DSH profile cannot list conversations. Use pairlink_share_session with session_id "current" or an id you already know.')
    }
    const result = await controller.list({}, new AbortController().signal)
    return (Array.isArray(result?.items) ? result.items : [])
      .filter((item) => item
        && typeof item.sessionId === 'string'
        && item.blank !== true
        && item.origin !== 'subagent'
        && item.origin !== 'side')
      .map((item) => ({
        sessionId: item.sessionId,
        title: conversationTitle(item),
        cwd: typeof item.cwd === 'string' ? item.cwd : '',
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
        running: item.running === true,
      }))
  }

  #sessionLine(session) {
    return `- ${session.sessionId} — "${clip(session.title, 90)}" — ${session.running ? 'running' : 'idle'}${session.cwd ? ` — ${session.cwd}` : ''} — updated ${whenText(session.updatedAt)}`
  }

  #pickInboundPeer(peerId) {
    if (peerId !== undefined && peerId !== null && peerId !== '') {
      const peer = this.inboundPeers.get(String(peerId))
      if (!peer) throw new Error(`No guest is paired as "${peerId}". Run pairlink_status to see hosted peer ids.`)
      return peer
    }
    const peers = [...this.inboundPeers.values()]
    if (peers.length === 0) throw new Error('No guest is paired with this desktop yet. Approve a join request first.')
    if (peers.length > 1) {
      throw new Error(`This desktop hosts ${peers.length} guests. Pass peer_id to choose one: ${peers.map((peer) => `${peer.id} (${peer.name})`).join(', ')}.`)
    }
    return peers[0]
  }

  async sessions(args = {}, exec = {}) {
    this.#assertOwner(exec)
    const all = await this.#listShareableSessions()
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    const matched = query ? all.filter((session) => conversationMatches(session, query)) : all
    const limit = Math.trunc(numberSetting(args.limit, 12, 1, 25))
    if (matched.length === 0) {
      return query
        ? `No shareable conversation matches "${query}". Try a shorter query or run pairlink_sessions without one.`
        : 'No shareable conversations were found on this desktop.'
    }
    const lines = ['Recent conversations on this desktop (most recent first):']
    for (const session of matched.slice(0, limit)) lines.push(this.#sessionLine(session))
    if (matched.length > limit) lines.push(`… and ${matched.length - limit} more; add a query to narrow the list.`)
    lines.push(
      '',
      'To share one with a paired guest, run pairlink_share_session with its session_id (and peer_id if this desktop hosts more than one guest). Pass session_id "current" to share the conversation you are talking in, or "dedicated" to stop sharing.',
      'Only ordinary top-level conversations are listed; subagent and side sessions cannot be shared.',
    )
    return lines.join('\n')
  }

  async shareSession(args = {}, exec = {}) {
    this.#assertOwner(exec)
    if (this.disposed) throw new Error('Pairlink is no longer active.')
    const peer = this.#pickInboundPeer(args.peer_id)
    if (peer.queued > 0) {
      throw new Error('Wait for that guest’s current and queued Pairlink tasks to finish before changing the shared conversation.')
    }
    if (!peer.connected || !peer.channel) {
      throw new Error(`${peer.name} is offline; Pairlink is reconnecting in the background. Try sharing again once the guest is back online.`)
    }
    const previous = peer.target
    const raw = typeof args.session_id === 'string' ? args.session_id.trim() : ''
    const isDedicated = /^(dedicated|none|off)$/i.test(raw)
    const clear = args.clear === true || isDedicated
    if (args.clear === true && raw && !isDedicated) {
      throw new Error('Use either clear: true or session_id, not both.')
    }
    let next = null
    if (!clear) {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (!raw && !query) {
        throw new Error('Specify a conversation: pass session_id from pairlink_sessions, session_id "current" for this conversation, a query, or "dedicated" to stop sharing.')
      }
      const sessions = await this.#listShareableSessions()
      let selected = null
      if (raw) {
        const wanted = /^current$/i.test(raw)
          ? (exec?.agent?.session?.id ?? exec?.agent?.id)
          : raw
        selected = sessions.find((session) => session.sessionId === wanted) ?? null
        if (!selected) {
          throw new Error(wanted === raw
            ? `No shareable conversation has session_id "${raw}". Run pairlink_sessions to see valid ids. Subagent and side sessions cannot be shared.`
            : 'This conversation cannot be shared (subagent and side sessions are excluded). Use pairlink_sessions to choose an ordinary conversation.')
        }
      } else {
        const matches = sessions.filter((session) => conversationMatches(session, query))
        if (matches.length === 0) throw new Error(`No shareable conversation matches "${query}". Run pairlink_sessions to see recent conversations.`)
        if (matches.length > 1) {
          throw new Error(`More than one conversation matches "${query}". Use the exact session_id from pairlink_sessions:\n${matches.slice(0, 8).map((session) => this.#sessionLine(session)).join('\n')}`)
        }
        selected = matches[0]
      }
      next = { sessionId: selected.sessionId, title: clip(selected.title, 120) }
    }
    if (clear && !previous) {
      return `This desktop is not sharing an existing conversation with ${peer.name}; their tasks already use a dedicated Pairlink session.`
    }
    peer.target = next
    try {
      peer.channel.send({ t: 'share', sessionId: next?.sessionId ?? null, title: next?.title ?? null })
    } catch (error) {
      peer.target = previous
      throw new Error(`Could not tell ${peer.name} about the shared conversation: ${errorMessage(error)}`)
    }
    this.#saveStore()
    if (!next) return `Stopped sharing an existing conversation with ${peer.name}. Their next task uses a dedicated Pairlink session.`
    return [
      `Sharing conversation "${next.title}" (${next.sessionId}) with ${peer.name}.`,
      'Their next and later Pairlink tasks are added to that existing conversation until you share another one or pass session_id "dedicated" to stop. On Pairlink 0.3.0 or newer, the guest can also read its visible user and assistant messages in the read-only Pairlink page.',
      'Only share conversations you consent to expose: the guest sees those messages and its task is inserted into this conversation, using its context and the host agent’s normal tools.',
    ].join('\n')
  }

  async join(args = {}, exec = {}) {
    this.#assertOwner(exec)
    if (this.disposed) throw new Error('Pairlink is no longer active.')
    let inviteInfo = null
    if (args.invite !== undefined) inviteInfo = decodeInvite(String(args.invite))
    const code = normalizePairCode(inviteInfo?.code ?? args.code)
    const psk = pskForCode(code)
    const room = roomForCode(code)
    const name = args.name === undefined ? this.label : safeLabel(args.name, 'Joining desktop')
    const candidates = []
    const seen = new Set()
    const add = (kind, url) => {
      if (!url || seen.has(url)) return
      seen.add(url)
      candidates.push({ kind, url })
    }
    if (args.address !== undefined && args.address !== null && args.address !== '') {
      add('direct', normalizeAddress(String(args.address)))
    }
    let relay = inviteInfo ? inviteInfo.relay : null
    if (!inviteInfo) relay = this.#relayPreference()
    if (relay) add('relay', relay)
    for (const address of inviteInfo?.direct ?? []) add('direct', address)
    if (candidates.length === 0) {
      throw new Error('No address to reach the host. Paste the full PAIRLINK1.… invite (it carries the host’s direct and relay addresses), or pass code plus a reachable address. If you only have a code, set PAIRLINK_RELAY_URL or the plugin relayUrl option to a relay the host is using.')
    }

    let lastError = null
    let joined = null
    for (const candidate of candidates) {
      let connection
      try {
        connection = candidate.kind === 'relay'
          ? await connectRelay(candidate.url, { room, role: 'join', timeoutMs: this.config.connectTimeoutMs })
          : await connectWebSocket(candidate.url, { timeoutMs: this.config.connectTimeoutMs })
        const handshaken = await joinHandshake(connection, {
          psk,
          name,
          timeoutMs: this.config.handshakeTimeoutMs,
        })
        joined = {
          ...handshaken,
          connection,
          relayUrl: candidate.kind === 'relay' ? candidate.url : null,
        }
        break
      } catch (error) {
        lastError = error
        try { connection?.close(4000, 'Could not complete this route.') } catch { /* ignore */ }
      }
    }
    if (!joined) {
      throw new Error(`Could not join that Pairlink invitation: ${lastError ? errorMessage(lastError) : 'no address answered'}. Check that the host still has its invitation open and that this computer can reach at least one of its addresses or its relay.`)
    }

    const state = {
      id: newId('join'),
      hostLabel: joined.hostLabel,
      sas: joined.sas,
      channel: joined.channel,
      connection: joined.connection,
      psk,
      room,
      relayUrl: joined.relayUrl ?? null,
      requestId: null,
      approved: false,
      peerId: null,
      error: null,
      createdAt: Date.now(),
      approval: deferred(),
    }
    this.pendingJoins.set(state.id, state)
    joined.channel.onMessage = (message) => this.#onJoinPreapprovalMessage(state, message)
    joined.channel.onClose = () => {
      if (state.approved) return
      this.#finishPendingJoin(state, 'The host closed the pairing connection before approving it.')
    }

    const waitMs = clampWaitSeconds(args.wait_seconds, this.config.joinWaitSeconds)
    let outcome = null
    if (state.approved) outcome = { ok: true, peerId: state.peerId, hostLabel: state.hostLabel }
    else if (waitMs > 0) outcome = await Promise.race([state.approval.promise, wait(waitMs).then(() => null)])
    if (!outcome) {
      return [
        `Join request sent to ${state.hostLabel}.`,
        `Verification code (SAS): ${state.sas}`,
        `join_id: ${state.id}`,
        'This pairing is guest → host: after the host owner approves, this desktop can send tasks to the host. It does not let the host send tasks here; the host must join an invitation from you for that direction.',
        'Compare that six-digit code out loud with the host owner. The pairing becomes active as soon as they approve it; check with pairlink_status, then use pairlink_send.',
      ].join('\n')
    }
    if (!outcome.ok) return `Pairing was not completed: ${outcome.error ?? 'the host declined.'}`
    return [
      `Paired with ${outcome.hostLabel ?? state.hostLabel}.`,
      `peer_id: ${outcome.peerId ?? state.peerId}`,
      `Verification code (SAS): ${state.sas}`,
      'This pairing is guest → host: you can now send tasks with pairlink_send. The host cannot send tasks here unless they join an invitation from you. Results arrive with pairlink_result if the task outlives the send wait.',
    ].join('\n')
  }

  #onJoinPreapprovalMessage(state, message) {
    if (!message || typeof message !== 'object' || state.approved) return
    if (message.t === 'pending' && typeof message.requestId === 'string') {
      state.requestId = message.requestId
      return
    }
    if (message.t === 'denied') {
      const reason = typeof message.reason === 'string' ? message.reason : 'The host declined the pairing request.'
      this.#finishPendingJoin(state, reason)
      return
    }
    if (message.t === 'approved' && typeof message.peerId === 'string' && /^peer-[a-f0-9]{12}$/.test(message.peerId)) {
      const channel = state.channel
      const peer = {
        id: message.peerId,
        hostLabel: state.hostLabel,
        sas: state.sas,
        channel,
        connection: state.connection,
        psk: state.psk,
        room: state.room,
        relayUrl: state.relayUrl,
        createdAt: Date.now(),
        closed: false,
        connected: true,
        reconnectAttempts: 0,
        reconnectTimer: null,
        reconnectConnection: null,
        taskIds: new Set(),
        shared: null,
        pendingTranscripts: new Map(),
      }
      this.outboundPeers.set(peer.id, peer)
      this.pendingJoins.delete(state.id)
      state.approved = true
      state.peerId = peer.id
      channel.onMessage = (next) => this.#onOutboundMessage(peer, next)
      channel.onClose = () => {
        if (peer.channel === channel) this.#onOutboundClosed(peer)
      }
      this.#saveStore()
      state.approval.resolve({ ok: true, peerId: peer.id, hostLabel: peer.hostLabel })
      return
    }
    // Ignore any other early frame; the host must send approved before results.
  }

  #finishPendingJoin(state, error) {
    if (state.approved) return
    if (error && !state.error) state.error = error
    const wasPending = this.pendingJoins.get(state.id) === state
    if (wasPending) this.pendingJoins.delete(state.id)
    try { state.channel.close(4000, 'Pairing was not completed.') } catch { /* ignore */ }
    state.approval.resolve({ ok: false, error: state.error ?? 'The pairing connection closed.' })
    if (wasPending) {
      this.recentJoinOutcomes.push({
        joinId: state.id,
        hostLabel: state.hostLabel,
        reason: state.error ?? 'The pairing connection closed.',
        at: Date.now(),
      })
      if (this.recentJoinOutcomes.length > 5) this.recentJoinOutcomes.shift()
    }
  }

  #onOutboundMessage(peer, message) {
    if (!message || typeof message !== 'object' || peer.closed) return
    if (message.t === 'unpair') {
      this.#dropOutboundPeer(peer, 'The host closed the pairing.', { notify: false })
      return
    }
    if (message.t === 'transcript' && typeof message.id === 'string') {
      const waiter = peer.pendingTranscripts?.get(message.id)
      if (!waiter) return
      peer.pendingTranscripts.delete(message.id)
      waiter.resolve(message)
      return
    }
    if (message.t === 'share') {
      if (message.sessionId === null || message.sessionId === undefined) {
        peer.shared = null
      } else if (typeof message.sessionId === 'string') {
        peer.shared = {
          sessionId: message.sessionId,
          title: typeof message.title === 'string' && message.title.trim() ? message.title : 'Untitled conversation',
        }
      }
      this.#saveStore()
      return
    }
    if (message.t !== 'result' || typeof message.id !== 'string') return
    const task = this.tasks.get(message.id)
    if (!task || task.peerId !== peer.id || task.status !== 'pending') return
    const ok = message.ok === true
    task.status = ok ? 'done' : 'error'
    task.text = typeof message.text === 'string' ? message.text : ''
    task.error = typeof message.error === 'string' ? message.error : 'The remote task failed.'
    task.shared = message.shared === true
    task.sessionId = typeof message.sessionId === 'string' ? message.sessionId : null
    task.sessionTitle = typeof message.sessionTitle === 'string' ? message.sessionTitle : null
    task.finishedAt = Date.now()
    task.wait.resolve({ ok, text: task.text, error: task.error })
  }

  #failOutboundWaits(peer, reason) {
    if (peer.pendingTranscripts) {
      for (const waiter of peer.pendingTranscripts.values()) waiter.reject(new Error(reason))
      peer.pendingTranscripts.clear()
    }
    for (const taskId of peer.taskIds) {
      const task = this.tasks.get(taskId)
      if (!task || task.status !== 'pending') continue
      task.status = 'error'
      task.error = `${reason} The result never arrived.`.trim()
      task.finishedAt = Date.now()
      task.wait.resolve({ ok: false, error: task.error })
    }
  }

  #onOutboundClosed(peer) {
    if (peer.closed) return
    peer.channel = null
    peer.connection = null
    if (peer.relayUrl) {
      peer.connected = false
      this.#failOutboundWaits(peer, `The relay connection to ${peer.hostLabel} was interrupted; Pairlink is reconnecting.`)
      this.#scheduleReconnect(peer, 0)
      return
    }
    this.#dropOutboundPeer(peer, 'The host closed the pairing.')
  }

  #dropOutboundPeer(peer, reason, { notify = true, save = true } = {}) {
    if (peer.closed) return
    peer.closed = true
    peer.connected = false
    this.#clearReconnect(peer)
    if (this.outboundPeers.get(peer.id) === peer) this.outboundPeers.delete(peer.id)
    if (notify) {
      try { peer.channel?.send({ t: 'unpair' }) } catch { /* the transient connection may already be gone */ }
    }
    try { peer.channel?.close(4000, 'Pairing closed.') } catch { /* ignore */ }
    try { peer.connection?.close?.(4000, 'Pairing closed.') } catch { /* ignore */ }
    peer.channel = null
    peer.connection = null
    this.#failOutboundWaits(peer, reason)
    if (save) this.#saveStore()
  }

  #pickOutboundPeer(peerId) {
    if (peerId !== undefined && peerId !== null && peerId !== '') {
      const peer = this.outboundPeers.get(String(peerId))
      if (!peer) throw new Error(`No paired desktop with peer_id "${peerId}". Run pairlink_status to see active peers.`)
      return peer
    }
    const peers = [...this.outboundPeers.values()]
    if (peers.length === 0) {
      if (this.pendingJoins.size > 0) {
        throw new Error('This desktop’s join request is still waiting for the host’s approval. Check pairlink_status; once paired, pairlink_send will work.')
      }
      if (this.inboundPeers.size > 0) {
        throw new Error('This desktop is hosting a paired guest, but Pairlink sends tasks only from guest to host. Ask that guest to create an invitation you can join if you want to send tasks to them.')
      }
      throw new Error('This desktop is not a guest in a pairing yet. Run pairlink_join with the host’s invitation first. Pairlink sends tasks from the joining desktop to the host only.')
    }
    if (peers.length > 1) {
      throw new Error(`This desktop has ${peers.length} paired desktops. Pass peer_id to choose one: ${peers.map((peer) => `${peer.id} (${peer.hostLabel})`).join(', ')}.`)
    }
    return peers[0]
  }

  #taskLine(task) {
    const host = task.hostLabel ?? 'the paired desktop'
    if (task.status === 'pending') {
      return `Task ${task.id} is still running on ${host}. Use pairlink_result with task_id "${task.id}" to check again.`
    }
    const sharedNote = task.shared
      ? `\n\n[Ran in shared conversation${task.sessionTitle ? ` "${task.sessionTitle}"` : ''}${task.sessionId ? ` (${task.sessionId})` : ''}.]`
      : ''
    if (task.status === 'done') {
      return `Task ${task.id} result from ${host}:\n\n${task.text || '(no text reply)'}${sharedNote}`
    }
    return `Task ${task.id} failed on ${host}: ${task.error}${sharedNote}`
  }

  async send(args = {}, exec = {}) {
    this.#assertOwner(exec)
    if (this.disposed) throw new Error('Pairlink is no longer active.')
    const peer = this.#pickOutboundPeer(args.peer_id)
    if (!peer.connected || !peer.channel) {
      throw new Error(`Still paired with ${peer.hostLabel}, but the relay connection is reconnecting. Try pairlink_send again once pairlink_status shows the peer online.`)
    }
    const message = typeof args.message === 'string' ? args.message.trim() : ''
    if (!message) throw new Error('Write the task message to send.')
    if (message.length > this.config.maxTaskChars) {
      throw new Error(`That task is ${message.length} characters; the limit is ${this.config.maxTaskChars}. Shorten it or send it in parts.`)
    }
    const taskId = newId('task')
    const task = {
      id: taskId,
      peerId: peer.id,
      hostLabel: peer.hostLabel,
      createdAt: Date.now(),
      status: 'pending',
      text: '',
      error: null,
      finishedAt: null,
      wait: deferred(),
    }
    this.tasks.set(taskId, task)
    peer.taskIds.add(taskId)
    this.#trimTasks()
    try {
      peer.channel.send({ t: 'task', id: taskId, text: message })
    } catch (error) {
      task.status = 'error'
      task.error = `Could not send the task: ${errorMessage(error)}`
      task.finishedAt = Date.now()
      task.wait.resolve({ ok: false, error: task.error })
      throw new Error(task.error)
    }
    const waitMs = clampWaitSeconds(args.wait_seconds, this.config.sendWaitSeconds)
    if (waitMs > 0 && task.status === 'pending') {
      await Promise.race([task.wait.promise, wait(waitMs)])
    }
    return this.#taskLine(task)
  }

  async result(args = {}, exec = {}) {
    this.#assertOwner(exec)
    const task = this.tasks.get(String(args.task_id ?? ''))
    if (!task) throw new Error('No Pairlink task has that task_id. Run pairlink_status to see recent task ids.')
    if (task.status === 'pending') {
      const waitMs = clampWaitSeconds(args.wait_seconds, this.config.resultWaitSeconds)
      if (waitMs > 0) await Promise.race([task.wait.promise, wait(waitMs)])
    }
    return this.#taskLine(task)
  }

  #requestTranscript(peer, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      if (peer.closed || !peer.connected || !peer.channel) {
        reject(new Error('The paired desktop is no longer connected.'))
        return
      }
      const id = newId('view')
      const timer = setTimeout(() => {
        peer.pendingTranscripts?.delete(id)
        reject(new Error('The host did not answer the conversation view request.'))
      }, timeoutMs)
      timer.unref?.()
      peer.pendingTranscripts.set(id, {
        resolve: (message) => {
          clearTimeout(timer)
          resolve(message)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      try {
        peer.channel.send({ t: 'transcript_request', id })
      } catch (error) {
        clearTimeout(timer)
        peer.pendingTranscripts.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /**
   * Read-only transcript of the conversation this desktop's paired host shared.
   * Called from the Client Pairlink page through the typed Remote gateway.
   */
  async view() {
    const peers = [...this.outboundPeers.values()].filter((peer) => !peer.closed)
    if (peers.length === 0) {
      return {
        paired: false,
        pending: this.pendingJoins.size,
        waitingForApproval: [...this.pendingJoins.values()].map((state) => ({
          hostLabel: state.hostLabel,
          sas: state.sas,
        })),
        error: null,
      }
    }
    const peer = peers[0]
    const base = {
      paired: true,
      peerCount: peers.length,
      peerId: peer.id,
      hostLabel: peer.hostLabel,
      sas: peer.sas,
      connected: peer.connected === true,
      shared: peer.shared ? { ...peer.shared } : null,
    }
    if (!peer.shared) {
      return {
        ...base,
        messages: [],
        truncated: false,
        capturedAt: null,
        error: null,
      }
    }
    if (!peer.connected || !peer.channel) {
      return {
        ...base,
        messages: [],
        truncated: false,
        capturedAt: null,
        error: `Reconnecting to ${peer.hostLabel}… Your paired host and shared conversation are saved; this page will resume when the secure connection returns.`,
      }
    }
    try {
      const answer = await this.#requestTranscript(peer)
      if (!answer.ok) {
        return {
          ...base,
          messages: [],
          truncated: false,
          capturedAt: null,
          error: typeof answer.error === 'string' ? answer.error : 'The host could not read the shared conversation.',
        }
      }
      const messages = Array.isArray(answer.messages)
        ? answer.messages
          .filter((entry) => entry && typeof entry.text === 'string' && typeof entry.seq === 'number')
          .map((entry) => ({
            seq: entry.seq,
            role: entry.role === 'assistant' ? 'assistant' : 'user',
            by: entry.by === 'guest' ? 'guest' : entry.by === 'host-owner' ? 'host-owner' : 'host-agent',
            text: entry.text,
          }))
        : []
      return {
        ...base,
        sessionId: typeof answer.sessionId === 'string' ? answer.sessionId : peer.shared.sessionId,
        title: typeof answer.title === 'string' && answer.title.trim() ? answer.title : peer.shared.title,
        messages,
        truncated: answer.truncated === true,
        capturedAt: typeof answer.capturedAt === 'number' ? answer.capturedAt : Date.now(),
        error: null,
      }
    } catch (error) {
      return {
        ...base,
        messages: [],
        truncated: false,
        capturedAt: null,
        error: errorMessage(error),
      }
    }
  }

  status(exec = {}) {
    this.#assertOwner(exec)
    const lines = ['Pairlink status', `This desktop: ${this.label}`, '']
    lines.push('Current invitation:')
    if (!this.activeInvite) {
      lines.push('  none')
    } else {
      const invite = this.activeInvite
      lines.push(`  code: ${invite.code}`)
      lines.push(`  state: ${invite.state}`)
      lines.push(`  expires: ${whenText(invite.expiresAt)} (${formatDuration(invite.expiresAt - Date.now())})`)
      if (invite.request) {
        lines.push(`  waiting request: ${invite.request.id} from ${invite.request.name}, SAS ${invite.request.sas}`)
      }
      if (!invite.relayUrl && !invite.relayConn) lines.push('  relay: none')
    }
    lines.push('')
    lines.push('Hosting (paired desktops that may send this agent tasks):')
    if (this.inboundPeers.size === 0) lines.push('  none')
    for (const peer of this.inboundPeers.values()) {
      const destination = peer.target
        ? `sharing conversation "${peer.target.title}" (${peer.target.sessionId})`
        : peer.handle
          ? `dedicated session ${peer.agentId}`
          : 'dedicated session not started yet'
      lines.push(`  ${peer.id} — ${peer.name}; ${peer.connected ? 'online' : 'reconnecting'}; paired ${whenText(peer.createdAt)}; SAS ${peer.sas}; ${destination}`)
    }
    lines.push('')
    lines.push('Waiting for host approval:')
    if (this.pendingJoins.size === 0) lines.push('  none')
    for (const state of this.pendingJoins.values()) {
      lines.push(`  ${state.id} — ${state.hostLabel}; SAS ${state.sas}; since ${whenText(state.createdAt)}${state.requestId ? `; request ${state.requestId}` : ''}`)
    }
    lines.push('')
    lines.push('Sending tasks to (hosts you joined):')
    if (this.outboundPeers.size === 0) lines.push('  none')
    for (const peer of this.outboundPeers.values()) {
      const destination = peer.shared
        ? `shared conversation "${peer.shared.title}" (${peer.shared.sessionId})`
        : 'new dedicated conversation per task'
      lines.push(`  ${peer.id} — ${peer.hostLabel}; ${peer.connected ? 'online' : 'reconnecting'}; paired ${whenText(peer.createdAt)}; SAS ${peer.sas}; task target: ${destination}`)
    }
    if (this.recentJoinOutcomes.length > 0) {
      lines.push('')
      lines.push('Recent join outcomes:')
      for (const outcome of this.recentJoinOutcomes.slice(-3)) {
        lines.push(`  ${outcome.joinId} — ${outcome.hostLabel}: ${outcome.reason}`)
      }
    }
    const recent = [...this.tasks.values()].slice(-5)
    if (recent.length > 0) {
      lines.push('')
      lines.push('Recent tasks:')
      for (const task of recent) {
        lines.push(`  ${task.id} — ${task.status} — ${task.hostLabel}`)
      }
    }
    if (!this.activeInvite && this.inboundPeers.size === 0 && this.outboundPeers.size === 0 && this.pendingJoins.size === 0) {
      lines.push('', 'To connect: run pairlink_invite here and give the invite to your friend, or run pairlink_join with your friend’s invite.')
    }
    return lines.join('\n')
  }

  async close(args = {}, exec = {}) {
    this.#assertOwner(exec)
    if (args.invite_only === true) {
      if (!this.activeInvite) return 'There is no active invitation to cancel.'
      const id = this.activeInvite.id
      await this.#finishInvite('The host cancelled the invitation.')
      return `Cancelled invitation ${id}. Completed pairings are unchanged.`
    }
    if (args.peer_id !== undefined && args.peer_id !== null && args.peer_id !== '') {
      const id = String(args.peer_id)
      const inbound = this.inboundPeers.get(id)
      if (inbound) {
        this.#dropInboundPeer(inbound, 'The host closed this pairing.')
        return `Closed pairing ${id} (${inbound.name}) and stopped its remote session.`
      }
      const outbound = this.outboundPeers.get(id)
      if (outbound) {
        this.#dropOutboundPeer(outbound, 'This desktop closed the pairing.')
        return `Closed pairing ${id} (${outbound.hostLabel}).`
      }
      const pending = this.pendingJoins.get(id)
      if (pending) {
        this.#finishPendingJoin(pending, 'This desktop cancelled the join request.')
        return `Cancelled pending join ${id}.`
      }
      throw new Error(`No active pairing or pending join has peer_id "${id}". Run pairlink_status to see active ids.`)
    }

    const hadInvite = this.activeInvite !== null
    const inbound = [...this.inboundPeers.values()]
    const outbound = [...this.outboundPeers.values()]
    const pending = [...this.pendingJoins.values()]
    for (const peer of inbound) this.#dropInboundPeer(peer, 'The host closed Pairlink.')
    for (const peer of outbound) this.#dropOutboundPeer(peer, 'This desktop closed Pairlink.')
    for (const state of pending) this.#finishPendingJoin(state, 'This desktop cancelled the join request.')
    if (this.activeInvite) await this.#finishInvite('The host cancelled the invitation.')
    return `Closed all Pairlink pairings and invitations (${inbound.length} hosted, ${outbound.length} remote, ${pending.length} pending, ${hadInvite ? 1 : 0} invitation).`
  }

  #onInboundClosed(peer) {
    if (peer.closed) return
    peer.channel = null
    peer.connection = null
    if (peer.relayUrl) {
      peer.connected = false
      this.#scheduleReconnect(peer, 0)
      return
    }
    this.#dropInboundPeer(peer, 'The paired desktop disconnected.')
  }

  #dropInboundPeer(peer, reason, { notify = true, save = true } = {}) {
    if (peer.closed) return
    peer.closed = true
    peer.connected = false
    this.#clearReconnect(peer)
    if (this.inboundPeers.get(peer.id) === peer) this.inboundPeers.delete(peer.id)
    if (notify) {
      try { peer.channel?.send({ t: 'unpair' }) } catch { /* the transient connection may already be gone */ }
    }
    try { peer.channel?.close(4000, 'Pairing closed.') } catch { /* ignore */ }
    try { peer.connection?.close?.(4000, 'Pairing closed.') } catch { /* ignore */ }
    peer.channel = null
    peer.connection = null
    const handle = peer.handle
    peer.handle = null
    if (handle) {
      try { handle.agent.cancel({ kind: 'user' }) } catch { /* ignore */ }
      Promise.resolve(handle.dispose()).catch(() => {})
    }
    if (peer.agentId) {
      this.remoteAgentIds.delete(peer.agentId)
      peer.agentId = null
    }
    const invite = peer.invite
    if (invite) {
      for (const connection of [...invite.idleConnections]) {
        try { connection.close(4000, 'Pairing closed.') } catch { /* ignore */ }
      }
      invite.idleConnections.clear()
      Promise.resolve(invite.server?.close?.()).catch(() => {})
      if (invite.relayConn) {
        try { invite.relayConn.close(4000, 'Pairing closed.') } catch { /* ignore */ }
        invite.relayConn = null
      }
    }
    if (save) this.#saveStore()
  }

  #trimTasks() {
    if (this.tasks.size <= 200) return
    for (const [id, task] of this.tasks) {
      if (this.tasks.size <= 200) break
      if (task.status !== 'pending') this.tasks.delete(id)
    }
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const state of [...this.pendingJoins.values()]) this.#finishPendingJoin(state, 'Pairlink unloaded.')
    for (const peer of [...this.outboundPeers.values()]) this.#dropOutboundPeer(peer, 'Pairlink unloaded.', { notify: false, save: false })
    for (const peer of [...this.inboundPeers.values()]) this.#dropInboundPeer(peer, 'Pairlink unloaded.', { notify: false, save: false })
    await this.#finishInvite('Pairlink unloaded.')
  }

  describeActive() {
    return {
      invite: this.activeInvite?.id ?? null,
      inbound: this.inboundPeers.size,
      outbound: this.outboundPeers.size,
      pending: this.pendingJoins.size,
    }
  }
}

Object.defineProperty(PairlinkService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: Object.freeze({
    version: 1,
    methods: Object.freeze([
      Object.freeze({ method: 'view', invocation: Object.freeze({ kind: 'direct' }) }),
    ]),
  }),
})

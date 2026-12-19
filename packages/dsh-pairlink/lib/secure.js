import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from 'node:crypto'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const CODE_BYTES = 10
const CODE_LENGTH = 16
const HELLO_AAD = 'dsh-pairlink-v1 hello '
const FRAME_AAD = 'dsh-pairlink-v1 frame '

function base32Encode(buffer) {
  let bits = 0
  let value = 0
  let output = ''
  for (const byte of buffer) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) output += ALPHABET[(value << (5 - bits)) & 31]
  return output
}

function base32Decode(text) {
  let bits = 0
  let value = 0
  const output = []
  for (const char of text) {
    const index = ALPHABET.indexOf(char)
    if (index < 0) throw new Error('Invalid pairing code character')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(output)
}

/** Generate an 80-bit, human-copied pairing code in PAIR-XXXX-XXXX-XXXX-XXXX form. */
export function generatePairCode() {
  const raw = base32Encode(randomBytes(CODE_BYTES))
  return `PAIR-${raw.match(/.{4}/g).join('-')}`
}

/** Accept the usual copied forms and return one canonical pairing code. */
export function normalizePairCode(input) {
  if (typeof input !== 'string') throw new Error('A pairing code must be text.')
  let raw = input.trim().toUpperCase()
  if (raw.startsWith('PAIR-')) raw = raw.slice(5)
  else if (raw.startsWith('PAIR')) raw = raw.slice(4)
  raw = raw.replace(/[^A-Z2-7]/g, '')
  if (raw.length !== CODE_LENGTH) {
    throw new Error('That pairing code is incomplete. Paste the whole code, for example PAIR-ABCD-EFGH-IJKL-MNPQ.')
  }
  if (base32Decode(raw).length !== CODE_BYTES) throw new Error('That pairing code is not valid.')
  return `PAIR-${raw.match(/.{4}/g).join('-')}`
}

function codeMaterial(code) {
  return createHash('sha256').update('dsh-pairlink-v1 code\0').update(normalizePairCode(code)).digest()
}

/** Pre-shared key derived from the pairing code; the relay never receives the code or this key. */
export function pskForCode(code) {
  return createHash('sha256').update('dsh-pairlink-v1 psk\0').update(codeMaterial(code)).digest()
}

/** Opaque room identifier for a relay. It does not reveal the pairing code. */
export function roomForCode(code) {
  return createHash('sha256').update('dsh-pairlink-v1 room\0').update(codeMaterial(code)).digest('hex')
}

function helloKey(psk, role) {
  return Buffer.from(hkdfSync('sha256', psk, Buffer.from('dsh-pairlink-v1 hello'), Buffer.from(`hello ${role}`), 32))
}

function sealHello(psk, role, payload) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', helloKey(psk, role), iv)
  cipher.setAAD(Buffer.from(HELLO_AAD + role))
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()])
  return {
    t: 'hello',
    v: 1,
    role,
    iv: iv.toString('base64'),
    box: Buffer.concat([encrypted, cipher.getAuthTag()]).toString('base64'),
  }
}

function openHello(psk, expectedRole, frame) {
  if (frame?.t !== 'hello' || frame.v !== 1 || frame.role !== expectedRole) {
    throw new Error('Unexpected pairing handshake')
  }
  let iv
  let sealed
  try {
    iv = Buffer.from(frame.iv, 'base64')
    sealed = Buffer.from(frame.box, 'base64')
  } catch {
    throw new Error('Malformed pairing handshake')
  }
  if (iv.length !== 12 || sealed.length < 17) throw new Error('Malformed pairing handshake')
  const decipher = createDecipheriv('aes-256-gcm', helloKey(psk, expectedRole), iv)
  decipher.setAAD(Buffer.from(HELLO_AAD + expectedRole))
  decipher.setAuthTag(sealed.subarray(sealed.length - 16))
  try {
    const clear = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()])
    const payload = JSON.parse(clear.toString('utf8'))
    if (payload?.role !== expectedRole) throw new Error('Unexpected pairing handshake role')
    return payload
  } catch (error) {
    throw new Error('Pairing code did not match this invitation', { cause: error })
  }
}

function deriveSession(psk, joinNonce, hostNonce) {
  return Buffer.from(hkdfSync(
    'sha256',
    psk,
    Buffer.concat([joinNonce, hostNonce]),
    Buffer.from('dsh-pairlink-v1 session'),
    32,
  ))
}

function deriveDirectionKey(sessionKey, direction) {
  return Buffer.from(hkdfSync('sha256', sessionKey, Buffer.alloc(0), Buffer.from(`dsh-pairlink-v1 ${direction}`), 32))
}

function sasFor(sessionKey) {
  const digest = createHmac('sha256', sessionKey).update('dsh-pairlink-v1 sas').digest()
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0')
}

function frameIv(seq) {
  const iv = Buffer.alloc(12)
  iv.writeBigUInt64BE(BigInt(seq), 4)
  return iv
}

function parseText(value) {
  try {
    return JSON.parse(value)
  } catch {
    throw new Error('Malformed pairing frame')
  }
}

/**
 * Authenticated, ordered, encrypted JSON channel over a WebSocket connection.
 * `connection` is the tiny { sendText, close, onMessage, onClose } facade from ws.js.
 */
export class SecureChannel {
  #onMessage = null
  #queuedMessages = []

  constructor(connection, { sessionKey, role, maxFrameChars = 524288 }) {
    if (role !== 'host' && role !== 'join') throw new Error('A channel role is required')
    this.connection = connection
    this.role = role
    this.closed = false
    this.sendSeq = 0
    this.receiveSeq = 0
    this.sendKey = deriveDirectionKey(sessionKey, role === 'join' ? 'c2h' : 'h2c')
    this.receiveKey = deriveDirectionKey(sessionKey, role === 'join' ? 'h2c' : 'c2h')
    this.sendDirection = role === 'join' ? 'c2h' : 'h2c'
    this.receiveDirection = role === 'join' ? 'h2c' : 'c2h'
    this.sas = sasFor(sessionKey)
    this.maxFrameChars = maxFrameChars
    this.#onMessage = null
    this.#queuedMessages = []
    this.onClose = null
    this.connection.onMessage = (raw) => this.#receive(raw)
    this.connection.onClose = (code, reason) => {
      if (this.closed) return
      this.closed = true
      try { this.onClose?.(code, reason) } catch { /* the connection is already gone */ }
    }
  }

  #receive(raw) {
    if (this.closed) return
    try {
      if (typeof raw !== 'string' || raw.length > this.maxFrameChars) throw new Error('Pairing frame is too large')
      const frame = parseText(raw)
      if (frame?.t !== 'e' || !Number.isSafeInteger(frame.n) || frame.n !== this.receiveSeq || typeof frame.c !== 'string') {
        throw new Error('Out-of-order pairing frame')
      }
      const sealed = Buffer.from(frame.c, 'base64')
      if (sealed.length < 17) throw new Error('Malformed pairing frame')
      const decipher = createDecipheriv('aes-256-gcm', this.receiveKey, frameIv(this.receiveSeq))
      decipher.setAAD(Buffer.from(`${FRAME_AAD}${this.receiveDirection} ${this.receiveSeq}`))
      decipher.setAuthTag(sealed.subarray(sealed.length - 16))
      let message
      try {
        const clear = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()])
        message = JSON.parse(clear.toString('utf8'))
      } catch {
        throw new Error('Pairing frame failed authentication')
      }
      this.receiveSeq += 1
      if (this.#onMessage) this.#onMessage(message)
      else if (this.#queuedMessages.length < 100) this.#queuedMessages.push(message)
      else throw new Error('Too many unread pairing messages')
    } catch {
      this.close(4003, 'Pairing channel authentication failed')
    }
  }

  get onMessage() {
    return this.#onMessage
  }

  set onMessage(handler) {
    this.#onMessage = typeof handler === 'function' ? handler : null
    if (!this.#onMessage || this.#queuedMessages.length === 0) return
    const queued = this.#queuedMessages
    this.#queuedMessages = []
    for (const message of queued) this.#onMessage(message)
  }

  send(message) {
    if (this.closed) throw new Error('The pairing connection is closed.')
    const clear = JSON.stringify(message)
    if (clear.length > this.maxFrameChars) throw new Error('That message is too large for Pairlink.')
    const seq = this.sendSeq
    const cipher = createCipheriv('aes-256-gcm', this.sendKey, frameIv(seq))
    cipher.setAAD(Buffer.from(`${FRAME_AAD}${this.sendDirection} ${seq}`))
    const encrypted = Buffer.concat([cipher.update(clear, 'utf8'), cipher.final()])
    const sealed = Buffer.concat([encrypted, cipher.getAuthTag()])
    const raw = JSON.stringify({ t: 'e', n: seq, c: sealed.toString('base64') })
    this.sendSeq += 1
    this.connection.sendText(raw)
  }

  close(code = 1000, reason = 'Closed by Pairlink') {
    if (this.closed) return
    this.closed = true
    try { this.connection.close(code, reason) } catch { /* already closed */ }
    try { this.onClose?.(code, reason) } catch { /* ignore */ }
  }
}

function withTimeout(promise, timeoutMs, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Client side of the handshake: send the encrypted join hello, wait for the
 * encrypted host hello, then return an encrypted channel and the short SAS.
 */
export function joinHandshake(connection, { psk, name, peerId, timeoutMs = 8000 }) {
  return withTimeout(new Promise((resolve, reject) => {
    const joinNonce = randomBytes(16).toString('base64')
    let finished = false
    const fail = (error) => {
      if (finished) return
      finished = true
      try { connection.close(4003, 'Pairing handshake failed') } catch { /* ignore */ }
      reject(error)
    }
    connection.onClose = (code, reason) => fail(new Error(`The host closed the pairing connection (${code}${reason ? `: ${reason}` : ''}).`))
    connection.onMessage = (raw) => {
      if (finished) return
      try {
        const frame = JSON.parse(raw)
        const payload = openHello(psk, 'host', frame)
        if (typeof payload.label !== 'string' || typeof payload.nonce !== 'string') {
          throw new Error('Malformed host pairing hello')
        }
        if (peerId !== undefined && payload.peerId !== peerId) {
          throw new Error('The host at this pairing address is not the desktop this guest was paired with.')
        }
        const hostNonce = Buffer.from(payload.nonce, 'base64')
        const joinNonceBuffer = Buffer.from(joinNonce, 'base64')
        if (hostNonce.length !== 16) throw new Error('Malformed host pairing nonce')
        const sessionKey = deriveSession(psk, joinNonceBuffer, hostNonce)
        const channel = new SecureChannel(connection, { sessionKey, role: 'join' })
        finished = true
        resolve({
          channel,
          hostLabel: payload.label,
          sas: channel.sas,
          peerId: typeof payload.peerId === 'string' ? payload.peerId : null,
        })
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
      }
    }
    try {
      connection.sendText(JSON.stringify(sealHello(psk, 'join', {
        role: 'join',
        protocol: 1,
        name,
        nonce: joinNonce,
        ...(typeof peerId === 'string' ? { peerId } : {}),
      })))
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  }), timeoutMs, 'The host did not answer the pairing handshake in time.')
}

/**
 * Host side of the handshake. Resolves only after the client proves knowledge
 * of the pairing code. The caller must still obtain explicit owner approval.
 */
export function hostHandshake(connection, { psk, label, peerId, expectedPeerId, timeoutMs = 8000, firstFrame } = {}) {
  return withTimeout(new Promise((resolve, reject) => {
    let finished = false
    const fail = (error) => {
      if (finished) return
      finished = true
      try { connection.close(4003, 'Pairing handshake failed') } catch { /* ignore */ }
      reject(error)
    }
    connection.onClose = (code, reason) => fail(new Error(`The joining desktop closed the connection (${code}${reason ? `: ${reason}` : ''}).`))
    const receive = (raw) => {
      if (finished) return
      try {
        const frame = JSON.parse(raw)
        const payload = openHello(psk, 'join', frame)
        if (typeof payload.nonce !== 'string' || typeof payload.name !== 'string') {
          throw new Error('Malformed joining desktop hello')
        }
        if (expectedPeerId !== undefined && payload.peerId !== expectedPeerId) {
          throw new Error('The joining desktop is not the guest paired with this host.')
        }
        const joinNonce = Buffer.from(payload.nonce, 'base64')
        if (joinNonce.length !== 16) throw new Error('Malformed joining desktop nonce')
        const hostNonce = randomBytes(16)
        const sessionKey = deriveSession(psk, joinNonce, hostNonce)
        connection.sendText(JSON.stringify(sealHello(psk, 'host', {
          role: 'host',
          protocol: 1,
          label,
          nonce: hostNonce.toString('base64'),
          ...(typeof peerId === 'string' ? { peerId } : {}),
        })))
        const channel = new SecureChannel(connection, { sessionKey, role: 'host' })
        finished = true
        resolve({
          channel,
          joinerName: payload.name,
          sas: channel.sas,
          peerId: typeof payload.peerId === 'string' ? payload.peerId : null,
        })
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
      }
    }
    connection.onMessage = receive
    if (firstFrame !== undefined) queueMicrotask(() => receive(firstFrame))
  }), timeoutMs, 'The joining desktop did not answer the pairing handshake in time.')
}

export const __test = { sealHello, openHello, deriveSession, sasFor, base32Encode, base32Decode }

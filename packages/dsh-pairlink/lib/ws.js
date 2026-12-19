import http from 'node:http'
import { createHash } from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_WIRE_PAYLOAD = 1024 * 1024

function websocketAccept(key) {
  return createHash('sha1').update(key + WS_GUID).digest('base64')
}

function encodeServerFrame(opcode, payload) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length])
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

function closePayload(code, reason) {
  const text = Buffer.from(String(reason ?? ''), 'utf8').subarray(0, 123)
  const payload = Buffer.alloc(2 + text.length)
  payload.writeUInt16BE(Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000, 0)
  text.copy(payload, 2)
  return payload
}

/** A server-side RFC 6455 connection: text frames, ping/pong, close, and fragmentation. */
class ServerConnection {
  constructor(socket, initial = Buffer.alloc(0)) {
    this.socket = socket
    this.buffer = initial.length > 0 ? Buffer.from(initial) : Buffer.alloc(0)
    this.onMessage = null
    this.onClose = null
    this.closed = false
    this.closeSent = false
    this.fragments = null
    this.fragmentBytes = 0
    socket.on('data', (chunk) => this.#push(chunk))
    socket.on('error', () => this.#finish(1006, 'socket error'))
    socket.on('close', () => this.#finish(1006, 'connection closed'))
  }

  #finish(code, reason) {
    if (this.closed) return
    this.closed = true
    try { this.onClose?.(code, reason) } catch { /* ignore */ }
  }

  #protocolError(reason) {
    try { this.close(1002, reason) } catch { /* ignore */ }
  }

  #push(chunk) {
    if (this.closed) return
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk])
    if (this.buffer.length > MAX_WIRE_PAYLOAD * 2) {
      this.close(1009, 'message too large')
      return
    }
    this.#parse()
  }

  #parse() {
    while (!this.closed) {
      const buffer = this.buffer
      if (buffer.length < 2) return
      const first = buffer[0]
      const second = buffer[1]
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffer.length < 10) return
        const big = buffer.readBigUInt64BE(2)
        if (big > BigInt(MAX_WIRE_PAYLOAD)) {
          this.close(1009, 'message too large')
          return
        }
        length = Number(big)
        offset = 10
      }
      if (length > MAX_WIRE_PAYLOAD) {
        this.close(1009, 'message too large')
        return
      }
      if (!masked) {
        this.#protocolError('client frame must be masked')
        return
      }
      if (buffer.length < offset + 4) return
      const mask = buffer.subarray(offset, offset + 4)
      offset += 4
      if (buffer.length < offset + length) return
      const payload = Buffer.from(buffer.subarray(offset, offset + length))
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3]
      this.buffer = buffer.subarray(offset + length)

      const isControl = opcode >= 0x8
      if (isControl && (!fin || length > 125)) {
        this.#protocolError('invalid control frame')
        return
      }
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
        this.#receiveClose(code, reason)
        return
      }
      if (opcode === 0x9) {
        if (!this.closeSent) this.socket.write(encodeServerFrame(0xA, payload))
        continue
      }
      if (opcode === 0xA) continue
      if (opcode === 0x1) {
        if (this.fragments !== null) {
          this.#protocolError('interleaved data frames')
          return
        }
        if (fin) this.#deliver(payload.toString('utf8'))
        else {
          this.fragments = [payload]
          this.fragmentBytes = payload.length
        }
        continue
      }
      if (opcode === 0x0) {
        if (this.fragments === null) {
          this.#protocolError('unexpected continuation frame')
          return
        }
        this.fragments.push(payload)
        this.fragmentBytes += payload.length
        if (this.fragmentBytes > MAX_WIRE_PAYLOAD) {
          this.close(1009, 'message too large')
          return
        }
        if (fin) {
          const whole = Buffer.concat(this.fragments)
          this.fragments = null
          this.fragmentBytes = 0
          this.#deliver(whole.toString('utf8'))
        }
        continue
      }
      this.close(1003, 'only text frames are supported')
      return
    }
  }

  #deliver(text) {
    try {
      this.onMessage?.(text)
    } catch {
      this.close(1011, 'message handler failed')
    }
  }

  #receiveClose(code, reason) {
    if (!this.closeSent) {
      this.closeSent = true
      try { this.socket.write(encodeServerFrame(0x8, closePayload(code === 1005 ? 1000 : code, ''))) } catch { /* ignore */ }
    }
    try { this.socket.end() } catch { /* ignore */ }
    this.#finish(code, reason)
  }

  sendText(text) {
    if (this.closed || this.closeSent) throw new Error('The connection is closed.')
    const payload = Buffer.from(String(text), 'utf8')
    if (payload.length > MAX_WIRE_PAYLOAD) throw new Error('The message is too large for WebSocket.')
    if (!this.socket.write(encodeServerFrame(0x1, payload))) {
      // Node buffers the bytes; a false return is backpressure, not a lost message.
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return
    if (!this.closeSent) {
      this.closeSent = true
      try { this.socket.write(encodeServerFrame(0x8, closePayload(code, reason))) } catch { /* ignore */ }
    }
    try { this.socket.end() } catch { /* ignore */ }
    this.#finish(code, reason)
  }
}

/**
 * Start a tiny HTTP WebSocket server. The function is used both for a host's
 * direct listener and for the standalone/cloud relay scripts.
 */
export function startWsServer({ host = '0.0.0.0', port = 0, path = '/pairlink', onConnection } = {}) {
  return new Promise((resolve, reject) => {
    const clients = new Set()
    const server = http.createServer((request, response) => {
      response.writeHead(426, { 'content-type': 'text/plain; charset=utf-8', upgrade: 'websocket' })
      response.end('Pairlink uses a WebSocket connection.\n')
    })
    let closingPromise = null

    server.on('upgrade', (request, socket, head) => {
      try {
        const url = new URL(request.url ?? '/', 'http://localhost')
        const upgrade = String(request.headers.upgrade ?? '').toLowerCase()
        const key = request.headers['sec-websocket-key']
        if (url.pathname !== path || upgrade !== 'websocket' || typeof key !== 'string' || !key) {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        const accept = websocketAccept(key)
        socket.write([
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '',
          '',
        ].join('\r\n'))
        const connection = new ServerConnection(socket, head)
        clients.add(connection)
        socket.on('close', () => clients.delete(connection))
        onConnection?.(connection, request, url)
      } catch {
        try { socket.destroy() } catch { /* ignore */ }
      }
    })

    server.on('error', (error) => {
      if (!server.listening) reject(error)
    })
    server.listen(port, host, () => {
      const address = server.address()
      const listenPort = typeof address === 'object' && address !== null ? address.port : port
      const stopAccepting = () => {
        if (!closingPromise) closingPromise = new Promise((done) => server.close(() => done()))
        return closingPromise
      }
      resolve({
        port: listenPort,
        /** Stop accepting new connections while leaving accepted sockets open. */
        stopAccepting,
        /** Stop accepting and close every accepted socket (used at plugin unload). */
        async close() {
          for (const connection of [...clients]) connection.close(1001, 'Pairlink closed')
          await stopAccepting()
          await Promise.allSettled([...clients].map((connection) => new Promise((done) => {
            // ServerConnection has no public closed event; client sockets are already ending.
            done()
          })))
        },
      })
    })
  })
}

/**
 * Connect with the runtime's standard WebSocket client and return a minimal
 * connection facade with synchronous sendText/close and assignable callbacks.
 */
export function connectWebSocket(url, { timeoutMs = 8000 } = {}) {
  if (typeof globalThis.WebSocket !== 'function') {
    return Promise.reject(new Error('This desktop runtime has no WebSocket client.'))
  }
  let ws
  try {
    ws = new WebSocket(url)
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error('Could not open the WebSocket.'))
  }
  const connection = {
    onMessage: null,
    onClose: null,
    sendText(text) {
      if (ws.readyState !== 1) throw new Error('The connection is not open.')
      ws.send(String(text))
    },
    close(code = 1000, reason = '') {
      try {
        if (ws.readyState === 0 || ws.readyState === 1) ws.close(code, String(reason).slice(0, 120))
      } catch { /* already closed */ }
    },
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { ws.close() } catch { /* ignore */ }
      reject(new Error('The connection timed out.'))
    }, timeoutMs)
    timer.unref?.()
    ws.addEventListener('open', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(connection)
    })
    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      try { connection.onMessage?.(event.data) } catch { try { ws.close(1011, 'message handler failed') } catch { /* ignore */ } }
    })
    ws.addEventListener('close', (event) => {
      clearTimeout(timer)
      if (!settled) {
        settled = true
        reject(new Error(`Could not connect (${event.code}${event.reason ? `: ${event.reason}` : ''}).`))
        return
      }
      try { connection.onClose?.(event.code, event.reason) } catch { /* ignore */ }
    })
    ws.addEventListener('error', () => { /* a close event follows */ })
  })
}

/** Add relay query parameters (room hash and role) and connect. */
export function connectRelay(relayUrl, { room, role, timeoutMs = 8000 } = {}) {
  let url
  try {
    url = new URL(relayUrl)
  } catch {
    return Promise.reject(new Error('The relay URL is not valid.'))
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return Promise.reject(new Error('A relay URL must start with ws:// or wss://.'))
  }
  if (url.username || url.password) {
    return Promise.reject(new Error('Put relay credentials in the relay deployment, not in the URL.'))
  }
  url.hash = ''
  url.searchParams.set('room', room)
  url.searchParams.set('role', role)
  return connectWebSocket(url.toString(), { timeoutMs })
}

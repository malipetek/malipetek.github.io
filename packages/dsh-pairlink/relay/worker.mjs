// Cloudflare Worker relay with one Durable Object per pairing room.
// Deploy from this directory with:
//   npx wrangler deploy
// The resulting https://<worker>.<subdomain>.workers.dev/relay is a wss:// relay.
//
// This file stores no pairing codes or message contents. The Durable Object only
// forwards opaque, end-to-end-encrypted Pairlink frames between its two sockets.
export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname !== '/relay') return new Response('Pairlink relay. Connect over WebSocket at /relay.\n', { status: 404 })
    if (String(request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('Pairlink relay requires a WebSocket upgrade.\n', { status: 426 })
    }
    const room = url.searchParams.get('room')
    const role = url.searchParams.get('role')
    if (!/^[a-f0-9]{64}$/.test(room ?? '') || (role !== 'host' && role !== 'join')) {
      return new Response('Bad room or role.\n', { status: 400 })
    }
    const id = env.PAIRLINK_ROOMS.idFromName(room)
    return env.PAIRLINK_ROOMS.get(id).fetch(request)
  },
}

// Durable Object class. No imports are needed; WebSocketPair is a Workers global.
export class PairlinkRoom {
  constructor(ctx) {
    this.ctx = ctx
  }

  async fetch(request) {
    const url = new URL(request.url)
    const role = url.searchParams.get('role') === 'host' ? 'host' : 'join'
    const hosts = this.ctx.getWebSockets('host')
    const guests = this.ctx.getWebSockets('guest')
    if (role === 'host' && hosts.length > 0) return new Response('Room busy.\n', { status: 409 })
    if (role === 'join' && (hosts.length === 0 || guests.length > 0)) {
      return new Response(hosts.length === 0 ? 'No host waiting.\n' : 'Room busy.\n', { status: 404 })
    }
    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    this.ctx.acceptWebSocket(server, [role])
    return new Response(null, { status: 101, webSocket: client })
  }

  #tagOf(ws) {
    return this.ctx.getWebSockets('host').includes(ws) ? 'host' : 'guest'
  }

  webSocketMessage(ws, message) {
    const otherTag = this.#tagOf(ws) === 'host' ? 'guest' : 'host'
    for (const other of this.ctx.getWebSockets(otherTag)) {
      try { other.send(message) } catch { /* it closed at the same moment */ }
    }
  }

  webSocketClose(ws, code, reason) {
    const otherTag = this.#tagOf(ws) === 'host' ? 'guest' : 'host'
    for (const other of this.ctx.getWebSockets(otherTag)) {
      try { other.close(4000, 'The other desktop disconnected.') } catch { /* ignore */ }
    }
  }

  webSocketError(ws) {
    try { ws.close(1011, 'Relay WebSocket error.') } catch { /* ignore */ }
  }
}

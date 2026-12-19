#!/usr/bin/env node
// Tiny self-hosted Pairlink relay. It forwards encrypted frames between the two
// desktops in a room and cannot read their content or their pairing code.
//
//   node relay/server.mjs            # ws://<this-host>:8787/relay
//   HOST=127.0.0.1 PORT=9000 node relay/server.mjs
//
// Put an HTTPS reverse proxy in front for wss://. For a serverless deployment,
// use relay/worker.mjs with the wrangler.toml beside it.
import { pathToFileURL } from 'node:url'
import { startWsServer } from '../lib/ws.js'

export async function startRelayServer({ host = '0.0.0.0', port = 8787 } = {}) {
  const rooms = new Map()
  const relay = await startWsServer({
    host,
    port,
    path: '/relay',
    onConnection(connection, _request, url) {
      const room = url.searchParams.get('room')
      const role = url.searchParams.get('role')
      if (!/^[a-f0-9]{64}$/.test(room ?? '') || (role !== 'host' && role !== 'join')) {
        connection.close(1008, 'Use a valid room and role.')
        return
      }
      let state = rooms.get(room)
      if (role === 'host') {
        if (state) {
          connection.close(4009, 'A host is already waiting in this room.')
          return
        }
        state = { host: connection, guest: null }
        rooms.set(room, state)
        connection.onClose = () => {
          if (rooms.get(room) === state) rooms.delete(room)
          if (state.guest) {
            try { state.guest.close(4000, 'The host disconnected from the relay.') } catch { /* ignore */ }
          }
        }
        connection.onMessage = (message) => {
          if (state.guest) {
            try { state.guest.sendText(message) } catch { /* ignore */ }
          }
        }
        return
      }

      if (!state) {
        connection.close(4004, 'No host is waiting for that invitation.')
        return
      }
      if (state.guest) {
        connection.close(4009, 'This room already has a guest.')
        return
      }
      state.guest = connection
      connection.onMessage = (message) => {
        try { state.host.sendText(message) } catch { /* ignore */ }
      }
      connection.onClose = () => {
        if (rooms.get(room) === state) rooms.delete(room)
        try { state.host.close(4000, 'The guest disconnected from the relay.') } catch { /* ignore */ }
      }
      state.host.onMessage = (message) => {
        try { state.guest?.sendText(message) } catch { /* ignore */ }
      }
      state.host.onClose = () => {
        if (rooms.get(room) === state) rooms.delete(room)
        try { state.guest?.close(4000, 'The host disconnected from the relay.') } catch { /* ignore */ }
      }
    },
  })
  return relay
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.HOST || '0.0.0.0'
  const port = Number(process.env.PORT || 8787)
  try {
    const relay = await startRelayServer({ host, port })
    console.log(`[pairlink-relay] listening on ws://${host === '0.0.0.0' ? '<this-host>' : host}:${relay.port}/relay`)
    console.log('[pairlink-relay] share this URL with both Pairlink users; use wss:// behind TLS in production')
    const close = async () => { await relay.close(); process.exit(0) }
    process.on('SIGINT', () => { void close() })
    process.on('SIGTERM', () => { void close() })
  } catch (error) {
    console.error(`[pairlink-relay] could not start: ${error instanceof Error ? error.message : error}`)
    process.exit(1)
  }
}

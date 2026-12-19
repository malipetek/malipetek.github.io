import os from 'node:os'
import { networkInterfaces } from 'node:os'

export const INVITE_PREFIX = 'PAIRLINK1.'
export const TOOL_NAMES = [
  'pairlink_invite',
  'pairlink_join',
  'pairlink_requests',
  'pairlink_decide',
  'pairlink_send',
  'pairlink_result',
  'pairlink_sessions',
  'pairlink_share_session',
  'pairlink_status',
  'pairlink_close',
]

export function safeLabel(value, fallback = 'DeepSeek Harness desktop') {
  if (typeof value !== 'string') return fallback
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
  return cleaned || fallback
}

export function defaultLabel() {
  return safeLabel(process.env.PAIRLINK_LABEL || os.hostname(), 'DeepSeek Harness desktop')
}

export function normalizeRelayUrl(input) {
  if (input === undefined || input === null || input === '') return null
  if (typeof input !== 'string') throw new Error('The relay URL must be text.')
  let text = input.trim()
  if (text === '') return null
  if (text.startsWith('https://')) text = `wss://${text.slice(8)}`
  else if (text.startsWith('http://')) text = `ws://${text.slice(7)}`
  let url
  try {
    url = new URL(text)
  } catch {
    throw new Error('That relay URL is not valid. Use a ws:// or wss:// URL including its path, such as wss://relay.example/relay.')
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('A relay URL must use ws:// or wss://.')
  }
  if (url.username || url.password) {
    throw new Error('Remove credentials from the relay URL; the included relay code needs none.')
  }
  url.hash = ''
  return url.toString()
}

export function normalizeAddress(input) {
  if (typeof input !== 'string' || input.trim() === '') throw new Error('An address is required.')
  let text = input.trim()
  if (text.startsWith('https://')) text = `wss://${text.slice(8)}`
  else if (text.startsWith('http://')) text = `ws://${text.slice(7)}`
  else if (!/^wss?:\/\//i.test(text)) {
    if (/^[^/\s]+:\d+(?:\/.*)?$/.test(text)) text = `ws://${text}`
    else throw new Error('Enter the host address as ws://HOST:PORT/pairlink, wss://…, or HOST:PORT.')
  }
  let url
  try {
    url = new URL(text)
  } catch {
    throw new Error('That host address is not valid.')
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error('The address must use ws:// or wss://.')
  if (!url.pathname || url.pathname === '/') url.pathname = '/pairlink'
  url.hash = ''
  return url.toString()
}

export function localDirectUrls(port, max = 6) {
  const interfaces = networkInterfaces()
  const ipv4 = []
  const ipv6 = []
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue
      if (entry.family === 'IPv4' && !entry.address.startsWith('169.254.')) ipv4.push(entry.address)
      else if (entry.family === 'IPv6' && !/^fe80:/i.test(entry.address)) ipv6.push(entry.address)
    }
  }
  const urls = []
  for (const address of [...new Set(ipv4)]) urls.push(`ws://${address}:${port}/pairlink`)
  for (const address of [...new Set(ipv6)]) urls.push(`ws://[${address}]:${port}/pairlink`)
  urls.push(`ws://127.0.0.1:${port}/pairlink`)
  return urls.slice(0, max)
}

export function encodeInvite({ code, direct = [], relay = null }) {
  const payload = { v: 1, code, direct, relay }
  return `${INVITE_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
}

export function decodeInvite(input) {
  if (typeof input !== 'string') throw new Error('Paste the Pairlink invite text.')
  const match = input.match(/PAIRLINK1\.[A-Za-z0-9_-]+/)
  if (!match) throw new Error('That is not a Pairlink invite. Paste the whole PAIRLINK1.… string from pairlink_invite.')
  let payload
  try {
    payload = JSON.parse(Buffer.from(match[0].slice(INVITE_PREFIX.length), 'base64url').toString('utf8'))
  } catch {
    throw new Error('That Pairlink invite is malformed. Ask your friend for a fresh one.')
  }
  if (payload?.v !== 1 || typeof payload.code !== 'string' || !Array.isArray(payload.direct)) {
    throw new Error('That Pairlink invite is from an unsupported version.')
  }
  if (payload.direct.length > 12) throw new Error('That Pairlink invite has too many addresses.')
  return {
    code: payload.code,
    direct: payload.direct.filter((value) => typeof value === 'string').map(normalizeAddress),
    relay: payload.relay === null || payload.relay === undefined ? null : normalizeRelayUrl(String(payload.relay)),
  }
}

export function clampWaitSeconds(value, fallback, max = 60) {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.max(0, Math.min(max, Math.round(number))) * 1000
}

export function clip(text, limit) {
  if (typeof text !== 'string') text = String(text ?? '')
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 70))}\n\n[truncated ${text.length - Math.max(0, limit - 70)} characters]`
}

export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m ${seconds % 60}s`
}

export function whenText(value) {
  return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

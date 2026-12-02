/*
 * The versioned secret vault: one master key ring (SECRETS_MASTER_KEY) seals
 * project secrets and OAuth tokens, decoupled from SESSION_SECRET so rotating
 * session signing never bricks credentials at rest.
 *
 * Sealed format: `v2.<keyId>.<b64url iv>.<b64url ct>` — AES-GCM under a key
 * HKDF-derived per (keyId, scope, owner, name) with matching AAD. While the
 * ring is unset the vault writes the exact legacy formats (projectAccess.ts
 * `v1.<b64>.<b64>`, cfaccess.ts `<b64url>.<b64url>`), and it opens those
 * forever after so existing rows keep working; `needsRewrap` marks anything
 * sealed under an old key or the session fallback, ready to be re-sealed.
 */
import { decoder, encoder, fromBase64Url, toBase64Url, type Env } from './shared.ts';

export type VaultScope = 'project-secret' | 'oauth-token';

export interface VaultKeyEntry {
  id: string;
  secret: string;
}

export interface OpenedSecret {
  plaintext: string;
  keyId: string;
  version: 'v2' | 'v1-legacy' | 'cfaccess-legacy';
  needsRewrap: boolean;
}

const KEY_ID = /^[a-zA-Z0-9_-]{1,32}$/;

// Standard base64 — the projectAccess.ts v1 format predates b64url.
function b64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
const unb64 = (value: string) => Uint8Array.from(atob(value), (x) => x.charCodeAt(0));

/**
 * SECRETS_MASTER_KEY as a ring: "k2:<secret>,k1:<secret>" — the first key
 * seals new values, every key opens its own; a secret may itself contain
 * colons (only the first splits). A lone secret with no colon anywhere is a
 * single key named 'k1'. Blank entries, invalid key ids and repeats (first
 * wins) are dropped.
 */
export function parseKeyRing(raw: string | undefined): VaultKeyEntry[] {
  const items = (raw ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  if (items.length === 0) return [];
  if (items.length === 1 && !items[0].includes(':')) return [{ id: 'k1', secret: items[0] }];
  const ring: VaultKeyEntry[] = [];
  const seen = new Set<string>();
  for (const entry of items) {
    const colon = entry.indexOf(':');
    if (colon < 0) continue;
    const id = entry.slice(0, colon).trim();
    const secret = entry.slice(colon + 1).trim();
    if (!KEY_ID.test(id) || !secret || seen.has(id)) continue;
    seen.add(id);
    ring.push({ id, secret });
  }
  return ring;
}

/** Whether anything can seal at all — a ring key, or the session fallback. */
export function hasVaultKey(env: Env): boolean {
  return parseKeyRing(env.SECRETS_MASTER_KEY).length > 0 || Boolean(env.SESSION_SECRET?.trim());
}

async function vaultKey(secret: string, salt: string, info: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(salt), info: encoder.encode(info) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

// The two derivations below must stay byte-identical to the legacy sealers in
// projectAccess.ts and cfaccess.ts so rows they wrote still open.
const projectKey = (env: Env) =>
  vaultKey(env.SESSION_SECRET ?? '', 'ptech-project-secrets-v1', 'project-value-at-rest');
const projectAad = (ownerId: string, name: string) =>
  encoder.encode(JSON.stringify(['project-secret-v1', ownerId, name]));
const tokenKey = (env: Env) =>
  vaultKey(env.SESSION_SECRET ?? '', 'malipetek-cloudflare-connections', 'token-at-rest');

const vaultAad = (keyId: string, scope: VaultScope, ownerId: string, name: string) =>
  encoder.encode(JSON.stringify(['vault-v2', keyId, scope, ownerId, name]));

export async function sealSecret(
  env: Env,
  scope: VaultScope,
  ownerId: string,
  name: string,
  plaintext: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ring = parseKeyRing(env.SECRETS_MASTER_KEY);
  if (ring.length > 0) {
    const { id, secret } = ring[0];
    const box = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: vaultAad(id, scope, ownerId, name) },
      await vaultKey(secret, `ptech-vault-v2:${id}:${scope}`, `vault-v2:${ownerId}:${name}`),
      encoder.encode(plaintext),
    );
    return `v2.${id}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(box))}`;
  }
  // No ring yet: write the format the matching legacy reader already knows.
  if (!env.SESSION_SECRET?.trim()) throw new Error('Vault encryption key is unavailable');
  if (scope === 'project-secret') {
    const box = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: projectAad(ownerId, name) },
      await projectKey(env),
      encoder.encode(plaintext),
    );
    return `v1.${b64(iv)}.${b64(new Uint8Array(box))}`;
  }
  const box = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await tokenKey(env), encoder.encode(plaintext));
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(box))}`;
}

export async function openSecret(
  env: Env,
  scope: VaultScope,
  ownerId: string,
  name: string,
  sealed: string,
): Promise<OpenedSecret> {
  const ring = parseKeyRing(env.SECRETS_MASTER_KEY);
  const parts = sealed.split('.');
  if (parts[0] === 'v2') {
    const [, keyId, ivB64, ctB64] = parts;
    if (parts.length !== 4 || !keyId || !ivB64 || !ctB64) throw new Error('Invalid sealed secret');
    const entry = ring.find((k) => k.id === keyId);
    if (!entry) throw new Error(`Vault key '${keyId}' is not in the ring`);
    const plaintext = decoder.decode(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64Url(ivB64), additionalData: vaultAad(keyId, scope, ownerId, name) },
      await vaultKey(entry.secret, `ptech-vault-v2:${keyId}:${scope}`, `vault-v2:${ownerId}:${name}`),
      fromBase64Url(ctB64),
    ));
    return { plaintext, keyId, version: 'v2', needsRewrap: keyId !== ring[0].id };
  }
  if (parts[0] === 'v1' && parts.length === 3 && scope === 'project-secret') {
    if (!env.SESSION_SECRET?.trim()) throw new Error('Vault encryption key is unavailable');
    const plaintext = decoder.decode(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(parts[1]), additionalData: projectAad(ownerId, name) },
      await projectKey(env),
      unb64(parts[2]),
    ));
    return { plaintext, keyId: 'legacy-session', version: 'v1-legacy', needsRewrap: ring.length > 0 };
  }
  if (parts.length === 2 && scope === 'oauth-token') {
    if (!env.SESSION_SECRET?.trim()) throw new Error('Vault encryption key is unavailable');
    const plaintext = decoder.decode(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64Url(parts[0]) },
      await tokenKey(env),
      fromBase64Url(parts[1]),
    ));
    return { plaintext, keyId: 'legacy-session', version: 'cfaccess-legacy', needsRewrap: ring.length > 0 };
  }
  throw new Error('Invalid sealed secret');
}

export interface VaultRewrapReport {
  scanned: number;
  rewrapped: number;
  alreadyCurrent: number;
  failed: number;
}

type RewrapEnv = Pick<Env, 'DB' | 'SESSION_SECRET' | 'SECRETS_MASTER_KEY'>;

async function rewrapOne(
  env: RewrapEnv,
  scope: VaultScope,
  ownerId: string,
  name: string,
  ciphertext: string,
  update: (sealed: string) => Promise<void>,
): Promise<'rewrapped' | 'alreadyCurrent' | 'failed'> {
  try {
    const opened = await openSecret(env as Env, scope, ownerId, name, ciphertext);
    if (!opened.needsRewrap) return 'alreadyCurrent';
    await update(await sealSecret(env as Env, scope, ownerId, name, opened.plaintext));
    return 'rewrapped';
  } catch {
    return 'failed';
  }
}

/**
 * Bulk maintenance pass over every vault ciphertext stored directly in D1.
 * Counts are per ciphertext (`access_enc` and `refresh_enc` are independent
 * values), never per row, so a connection whose two tokens are in different
 * states is reported accurately. Plaintext never leaves this function; rows
 * that fail to decrypt or update are counted and the scan continues.
 */
export async function rewrapLegacySecrets(db: Env['DB'], env: RewrapEnv): Promise<VaultRewrapReport> {
  if (parseKeyRing(env.SECRETS_MASTER_KEY).length === 0) {
    throw new Error('SECRETS_MASTER_KEY key ring is required for vault rewrap');
  }
  const report: VaultRewrapReport = { scanned: 0, rewrapped: 0, alreadyCurrent: 0, failed: 0 };
  const record = (outcome: 'rewrapped' | 'alreadyCurrent' | 'failed') => {
    if (outcome === 'rewrapped') report.rewrapped += 1;
    else if (outcome === 'alreadyCurrent') report.alreadyCurrent += 1;
    else report.failed += 1;
  };

  const projectRows = await db
    .prepare(`SELECT project_id, name, value_enc FROM project_secrets`)
    .all<{ project_id: string; name: string; value_enc: string }>();
  for (const row of projectRows.results ?? []) {
    if (!row.value_enc) continue;
    report.scanned += 1;
    record(
      await rewrapOne(env, 'project-secret', row.project_id, row.name, row.value_enc, async (sealed) => {
        await db.prepare(`UPDATE project_secrets SET value_enc = ?, updated_at = ? WHERE project_id = ? AND name = ?`)
          .bind(sealed, Math.floor(Date.now() / 1000), row.project_id, row.name)
          .run();
      }),
    );
  }

  const connectionRows = await db
    .prepare(`SELECT id, access_enc, refresh_enc FROM cloudflare_connections`)
    .all<{ id: number; access_enc: string | null; refresh_enc: string | null }>();
  for (const row of connectionRows.results ?? []) {
    for (const column of ['access_enc', 'refresh_enc'] as const) {
      const ciphertext = row[column];
      if (!ciphertext) continue;
      report.scanned += 1;
      record(
        await rewrapOne(env, 'oauth-token', 'global', 'cloudflare', ciphertext, async (sealed) => {
          await db.prepare(`UPDATE cloudflare_connections SET ${column} = ?, updated_at = ? WHERE id = ?`)
            .bind(sealed, Math.floor(Date.now() / 1000), row.id)
            .run();
        }),
      );
    }
  }

  return report;
}

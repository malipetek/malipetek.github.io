/*
 * Varlock guard for client-supplied credentials during a fleet run.
 *
 * Client credentials still live only in the Worker's encrypted vault
 * (`project_secrets` + owner OAuth grants) and are fetched once in memory via
 * `/node/runs/:id/credentials`. This module adds three runtime protections
 * around those values without ever writing plaintext secrets to disk:
 *
 *   1. Per-run `.env.schema` in a private out-of-tree temp folder (0700/0600,
 *      removed in `finally`) describing each credential's name, integration and
 *      `@sensitive` flag. Keeping the schema outside the worktree means an
 *      agent cannot edit it or commit it into the client's repository.
 *   2. Executor wrapping via `varlock run -p <schemaDir>/ --inject vars
 *      --redact-stdout --skip-cache -- <cmd> ...`, plus an in-process redactor
 *      covering JSON-escaped multiline keys and nodes without `varlock`.
 *   3. Pre-commit / pre-push leak scanning via `varlock scan -p <schemaDir>/`
 *      across both the worktree and any commits the agent already made since
 *      `base`, blocking commit and push if any sensitive value appears.
 */
import { accessSync, chmodSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './executors.mjs';

/** Minimum secret length eligible for substring redaction and leak scanning. */
export const MIN_SECRET_LENGTH = 8;

/** Minimum length for derived lines of multiline secrets (PEM / JSON keys). */
const MIN_GUARD_LINE_LENGTH = 16;

/** Max derived lines per multiline secret so large keys do not bloat env. */
const MAX_GUARD_LINES_PER_KEY = 24;

/** Fallback max file size (bytes) scanned by the built-in scanner when varlock is absent. */
const FALLBACK_MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Always sensitive whenever present in a run's environment. */
const ALWAYS_SENSITIVE_NAMES = new Set(['PTECH_RUN_TOKEN', 'CLOUDFLARE_API_TOKEN']);

/**
 * Known non-secret run metadata: excluded from default-sensitive fallback when
 * talking to an older Worker that does not send `sensitive`.
 */
const NON_SECRET_DEFAULT_NAMES = new Set([
  'CLOUDFLARE_ACCOUNT_ID',
  'PTECH_CONNECTOR_PROXY_URL',
  'PTECH_DEPLOY_PROVIDER',
  'PTECH_DEPLOY_KIND',
  'PTECH_DEPLOY_NAME',
  'PTECH_DEPLOY_PRODUCTION_BRANCH',
  'PTECH_DEPLOY_BUILDS',
]);

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const PEM_BOUNDARY_RE = /^-----+(?:BEGIN|END) [A-Z0-9 ]+-----+$/;
const JSON_SECRET_KEY_RE = /(?:key|secret|token|pass|cred|auth|cert)/i;
const URL_VALUE_RE = /^https?:\/\//i;

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_VARLOCK = join(HERE, '..', 'node_modules', '.bin', 'varlock');

function isExecutable(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the `varlock` CLI binary on this machine.
 * Returns an absolute path when available, or `null` when not installed.
 */
export function resolveVarlockBin(config = {}) {
  if (config?.varlockBin === false) return null;
  if (typeof config?.varlockBin === 'string' && config.varlockBin) {
    return isExecutable(config.varlockBin) ? config.varlockBin : null;
  }
  if (typeof process.env.VARLOCK_BIN === 'string' && process.env.VARLOCK_BIN) {
    return isExecutable(process.env.VARLOCK_BIN) ? process.env.VARLOCK_BIN : null;
  }

  const home = homedir();
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const candidates = [
    ...pathDirs.map((dir) => join(dir, 'varlock')),
    join(home, 'Library', 'pnpm', 'varlock'),
    join(home, '.local', 'bin', 'varlock'),
    '/opt/homebrew/bin/varlock',
    '/usr/local/bin/varlock',
    join(home, '.npm-global', 'bin', 'varlock'),
    REPO_VARLOCK,
  ];

  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * Decide which keys in `credentials.env` should be treated as sensitive.
 *
 * When the Worker provides `credentials.sensitive`, trust that exact catalog
 * classification (plus `ALWAYS_SENSITIVE_NAMES`). Otherwise fail closed:
 * every credential var except known non-secret deploy/proxy metadata is
 * treated as sensitive.
 */
export function resolveSensitiveNames(credentials = {}) {
  const env = credentials?.env ?? {};
  const keys = Object.keys(env).filter((name) => ENV_NAME_RE.test(name) && typeof env[name] === 'string');
  const explicit = Array.isArray(credentials?.sensitive)
    ? new Set(credentials.sensitive.filter((name) => typeof name === 'string' && ENV_NAME_RE.test(name)))
    : null;

  const sensitive = [];
  for (const name of keys) {
    const value = env[name];
    if (value.length < MIN_SECRET_LENGTH) continue;
    const isSensitive = explicit
      ? explicit.has(name) || ALWAYS_SENSITIVE_NAMES.has(name)
      : ALWAYS_SENSITIVE_NAMES.has(name) || !NON_SECRET_DEFAULT_NAMES.has(name);
    if (isSensitive) sensitive.push(name);
  }
  return sensitive;
}

/**
 * Extract high-signal single-line substrings from a multiline secret (PEM
 * private keys, pretty-printed GCP/Google Play service account JSON).
 *
 * `varlock scan` matches line-by-line, and JSONL agent logs escape newlines as
 * `\n`. Registering these derived body lines as `@internal @sensitive` guards
 * catches multiline secrets pasted into files without false-positiving on
 * generic PEM headers or public Google OAuth URLs.
 */
export function extractGuardLines(value) {
  if (typeof value !== 'string' || (!value.includes('\n') && !value.includes('\r'))) return [];

  const collected = new Set();
  const pushBodyLines = (text) => {
    for (const rawLine of String(text).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length < MIN_GUARD_LINE_LENGTH) continue;
      if (PEM_BOUNDARY_RE.test(line)) continue;
      if (URL_VALUE_RE.test(line)) continue;
      collected.add(line);
      if (collected.size >= MAX_GUARD_LINES_PER_KEY) return;
    }
  };

  const trimmed = value.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const visit = (obj) => {
          for (const [k, v] of Object.entries(obj)) {
            if (collected.size >= MAX_GUARD_LINES_PER_KEY) return;
            if (typeof v === 'string' && JSON_SECRET_KEY_RE.test(k) && !URL_VALUE_RE.test(v.trim())) {
              pushBodyLines(v);
            } else if (v && typeof v === 'object' && !Array.isArray(v)) {
              visit(v);
            }
          }
        };
        visit(parsed);
        return [...collected];
      }
    } catch {
      /* not valid JSON — fall through to general multiline line extraction */
    }
  }

  pushBodyLines(value);
  return [...collected];
}

function sanitizeComment(text) {
  return String(text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 120);
}

/**
 * Generate a Varlock `.env.schema` for one run. Contains ONLY metadata,
 * variable names and `@sensitive` decorators — never secret values.
 */
export function buildSchemaText(credentials = {}, { sensitiveNames = [], guardNames = [] } = {}) {
  const env = credentials?.env ?? {};
  const integrations = Array.isArray(credentials?.integrations) ? credentials.integrations : [];
  const sensitiveSet = new Set(sensitiveNames);

  const metaByName = new Map();
  for (const integration of integrations) {
    const label = sanitizeComment(integration?.label || integration?.id || 'Integration');
    const fields = Array.isArray(integration?.fields) ? integration.fields : [];
    for (const field of fields) {
      if (field?.name) metaByName.set(field.name, `${label} — ${sanitizeComment(field.label || field.name)}`);
    }
    for (const name of integration?.names ?? []) {
      if (!metaByName.has(name)) metaByName.set(name, label);
    }
  }

  const lines = [
    '# Generated per-run by malipetek fleet node. Schema only — never secret values.',
    '# @defaultSensitive=false',
    '# @defaultRequired=false',
    '# ---',
  ];

  const envNames = Object.keys(env).filter((name) => ENV_NAME_RE.test(name));
  for (const name of envNames) {
    const comment = metaByName.get(name);
    if (comment) lines.push(`# ${comment}`);
    lines.push(sensitiveSet.has(name) ? '# @sensitive' : '# @sensitive=false');
    lines.push(`${name}=`);
    lines.push('');
  }

  for (const guardName of guardNames) {
    lines.push('# Derived multiline secret guard (never injected into child env)');
    lines.push('# @internal @sensitive');
    lines.push(`${guardName}=`);
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function buildRedactor(needles) {
  const unique = [...new Set(needles.filter((s) => typeof s === 'string' && s.length >= MIN_SECRET_LENGTH))];
  unique.sort((a, b) => b.length - a.length);
  if (!unique.length) return (text) => text;
  return (text) => {
    if (typeof text !== 'string' || !text) return text;
    let out = text;
    for (const needle of unique) {
      if (out.includes(needle)) out = out.split(needle).join('[REDACTED]');
    }
    return out;
  };
}

/**
 * Built-in leak scanner used when the `varlock` binary is not installed on a
 * fleet node. Scans tracked + untracked non-ignored files and any git patch.
 */
async function fallbackScan(dir, { base, needles, runImpl, redact }) {
  const hits = [];
  const listRes = await runImpl('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: dir });
  if (listRes.code === 0 && listRes.stdout) {
    for (const rel of listRes.stdout.split('\0')) {
      if (!rel) continue;
      const full = join(dir, rel);
      try {
        const st = statSync(full);
        if (!st.isFile() || st.size === 0 || st.size > FALLBACK_MAX_FILE_BYTES) continue;
        const buf = readFileSync(full);
        if (buf.includes(0)) continue; // skip binary files
        const content = buf.toString('utf8');
        for (const entry of needles) {
          if (content.includes(entry.value)) {
            hits.push(`${rel} (${entry.name})`);
            break;
          }
        }
      } catch {
        /* unreadable or vanished file */
      }
    }
  }

  if (base) {
    const patchRes = await runImpl('git', ['log', '-p', `${base}..HEAD`], { cwd: dir });
    if (patchRes.code === 0 && patchRes.stdout) {
      for (const entry of needles) {
        if (patchRes.stdout.includes(entry.value)) {
          hits.push(`git history ${base.slice(0, 8)}..HEAD (${entry.name})`);
          break;
        }
      }
    }
  }

  if (!hits.length) return { ok: true, engine: 'fallback', detail: '' };
  return {
    ok: false,
    engine: 'fallback',
    detail: redact(`Found ${hits.length} leaked client credential(s): ${hits.slice(0, 10).join(', ')}`),
  };
}

/**
 * Create a per-run Varlock credential guard.
 *
 * Always call `guard.dispose()` in a `finally` block so the temporary schema
 * directory is removed once the run finishes.
 */
export function createCredentialGuard(credentials = {}, { baseDir, varlockBin, config } = {}) {
  const env = credentials?.env ?? {};
  const sensitiveNames = resolveSensitiveNames(credentials);

  if (!sensitiveNames.length) {
    return {
      active: false,
      mode: 'none',
      schemaDir: null,
      sensitiveNames: [],
      wrapSpawn: (cmd, args, childEnv) => ({ cmd, args, env: childEnv }),
      redact: (text) => text,
      scanWorktree: async () => ({ ok: true, engine: 'none', detail: '' }),
      dispose: () => {},
    };
  }

  const resolvedBin = varlockBin === undefined ? resolveVarlockBin(config) : varlockBin || null;

  // Derived single-line guards for multiline secrets + JSON-escaped forms for
  // in-process redaction of JSONL streams (`dsh --json`, `claude stream-json`).
  const guardEnv = {};
  const guardNames = [];
  const namedNeedles = [];
  const redactionNeedles = [];

  for (const name of sensitiveNames) {
    const value = env[name];
    namedNeedles.push({ name, value });
    redactionNeedles.push(value);

    const jsonEscaped = JSON.stringify(value).slice(1, -1);
    if (jsonEscaped !== value && jsonEscaped.length >= MIN_SECRET_LENGTH) {
      redactionNeedles.push(jsonEscaped);
      namedNeedles.push({ name, value: jsonEscaped });
    }

    const lines = extractGuardLines(value);
    lines.forEach((line, index) => {
      const guardName = `PTECH_GUARD_${name}_${index + 1}`.slice(0, 64);
      guardEnv[guardName] = line;
      guardNames.push(guardName);
      namedNeedles.push({ name, value: line });
      redactionNeedles.push(line);
      const escapedLine = JSON.stringify(line).slice(1, -1);
      if (escapedLine !== line && escapedLine.length >= MIN_GUARD_LINE_LENGTH) {
        redactionNeedles.push(escapedLine);
      }
    });
  }

  const redact = buildRedactor(redactionNeedles);
  const schemaText = buildSchemaText(credentials, { sensitiveNames, guardNames });

  let schemaDir = null;
  if (resolvedBin) {
    const parent = baseDir && existsSync(baseDir) ? baseDir : tmpdir();
    schemaDir = mkdtempSync(join(parent, '.varlock-'));
    chmodSync(schemaDir, 0o700);
    const schemaPath = join(schemaDir, '.env.schema');
    writeFileSync(schemaPath, schemaText, { mode: 0o600 });
  }

  const mode = resolvedBin && schemaDir ? 'varlock' : 'fallback';
  const scanBaseEnv = {
    ...process.env,
    ...env,
    ...guardEnv,
    VARLOCK_TELEMETRY_DISABLED: '1',
  };

  return {
    active: true,
    mode,
    schemaDir,
    schemaText,
    sensitiveNames,
    wrapSpawn(cmd, args, childEnv = process.env) {
      if (mode !== 'varlock') return { cmd, args, env: childEnv };
      return {
        cmd: resolvedBin,
        args: ['run', '-p', `${schemaDir}/`, '--inject', 'vars', '--redact-stdout', '--skip-cache', '--', cmd, ...args],
        env: {
          ...childEnv,
          ...guardEnv,
          VARLOCK_TELEMETRY_DISABLED: '1',
        },
      };
    },
    redact,
    async scanWorktree(dir, { base, runImpl = run } = {}) {
      if (mode !== 'varlock') {
        return fallbackScan(dir, { base, needles: namedNeedles, runImpl, redact });
      }

      // 1. Scan all non-gitignored files in the worktree (tracked + untracked).
      const treeRes = await runImpl(resolvedBin, ['scan', '-p', `${schemaDir}/`], {
        cwd: dir,
        env: scanBaseEnv,
      });
      if (treeRes.code !== 0) {
        const detail = redact(`${treeRes.stdout}\n${treeRes.stderr}`.trim()).slice(0, 1500);
        return { ok: false, engine: 'varlock', detail: detail || `varlock scan exited with code ${treeRes.code}` };
      }

      // 2. Scan commits the agent already made since `base`, catching a
      //    commit-then-delete secret leak that would no longer sit in the tree.
      if (base) {
        const patchRes = await runImpl('git', ['log', '-p', `${base}..HEAD`], { cwd: dir });
        if (patchRes.code === 0 && patchRes.stdout.trim()) {
          const patchFile = join(schemaDir, '.commit-history.patch');
          try {
            writeFileSync(patchFile, patchRes.stdout, { mode: 0o600 });
            const histRes = await runImpl(resolvedBin, ['scan', '-p', `${schemaDir}/`, patchFile], {
              cwd: dir,
              env: scanBaseEnv,
            });
            if (histRes.code !== 0) {
              const detail = redact(`${histRes.stdout}\n${histRes.stderr}`.trim()).slice(0, 1500);
              return {
                ok: false,
                engine: 'varlock',
                detail: `Leaked credential in commit history (${base.slice(0, 8)}..HEAD):\n${detail}`,
              };
            }
          } finally {
            rmSync(patchFile, { force: true });
          }
        }
      }

      return { ok: true, engine: 'varlock', detail: '' };
    },
    dispose() {
      if (schemaDir) rmSync(schemaDir, { recursive: true, force: true });
    },
  };
}

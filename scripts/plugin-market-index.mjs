#!/usr/bin/env node
/*
 * Rebuilds public/plugins/index.json — the format-1 plugin market index that
 * DeepSeek Harness reads in Plugins → Index sources (the Discover tab).
 *
 *   pnpm plugin-index
 *
 * The index always comes from the npm registry, not the version in this repo's
 * working copy: every non-deprecated version that declares dsh.bundle is
 * listed, with its real publication time. The repo manifests supply the copy
 * the shelf shows. Re-run this after publishing a plugin or a new release.
 */
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES = join(ROOT, 'packages');
const OUT = join(ROOT, 'public', 'plugins', 'index.json');
const REGISTRY = 'https://registry.npmjs.org';
const SITE = 'https://malipetek.dev';
const REPOSITORY = 'https://github.com/malipetek/malipetek.github.io';

// The same display order as the /plugins shelf (ORDER in src/lib/plugins.ts).
// Packages not named here follow in alphabetical order.
const ORDER = [
  'dsh-projects-panel',
  'dsh-projects-manager',
  'dsh-ai-workspace',
  'dsh-git-graph',
  'dsh-file-editor',
  'dsh-action-cards',
];

function compareSemver(left, right) {
  const parse = (text) => {
    const [core, ...pre] = text.split('+')[0].split('-');
    const [major, minor, patch] = core.split('.').map(Number);
    return { major, minor, patch, pre: pre.length === 0 ? null : pre.join('-') };
  };
  const a = parse(left);
  const b = parse(right);
  for (const part of ['major', 'minor', 'patch']) {
    if (a[part] !== b[part]) return a[part] - b[part];
  }
  if (a.pre === null || b.pre === null) {
    if (a.pre === b.pre) return 0;
    return a.pre === null ? 1 : -1;
  }
  const as = a.pre.split('.');
  const bs = b.pre.split('.');
  for (let i = 0; i < Math.max(as.length, bs.length); i += 1) {
    if (as[i] === undefined) return -1;
    if (bs[i] === undefined) return 1;
    const an = /^\d+$/.test(as[i]);
    const bn = /^\d+$/.test(bs[i]);
    if (an && bn) {
      if (Number(as[i]) !== Number(bs[i])) return Number(as[i]) - Number(bs[i]);
    } else if (an !== bn) {
      return an ? -1 : 1;
    } else if (as[i] !== bs[i]) {
      return as[i] < bs[i] ? -1 : 1;
    }
  }
  return 0;
}

async function fetchJson(url) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { accept: 'application/json' } });
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
  throw new Error(`could not read ${url}: ${lastError?.message ?? lastError}`);
}

function titleOf(slug) {
  return slug
    .replace(/^dsh-/, '')
    .split('-')
    .map((part) => (part === 'ai' ? 'AI' : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

async function buildPlugin(directory, manifest) {
  const slug = manifest.name.replace(/^@malipetek\//, '');
  const doc = await fetchJson(`${REGISTRY}/${encodeURIComponent(manifest.name)}`);
  const versions = Object.entries(doc.versions ?? {})
    .filter(([, version]) => version?.dsh?.bundle && !version.deprecated && version.private !== true)
    .map(([version, detail]) => {
      const published = Date.parse(doc.time?.[version] ?? '');
      if (!Number.isFinite(published)) throw new Error(`${manifest.name}@${version} has no publish time in the npm registry`);
      return {
        version,
        publishTimestamp: Math.floor(published / 1000),
        source: { type: 'npm' },
        ...(detail.engines?.dsh ? { engines: { dsh: detail.engines.dsh } } : {}),
      };
    })
    .sort((a, b) => compareSemver(b.version, a.version));
  if (versions.length === 0) throw new Error(`${manifest.name} has no published bundle versions on npm — publish it first`);

  const iconPath = manifest.icon ? join(PACKAGES, directory, manifest.icon) : undefined;
  let icon;
  if (iconPath) {
    try {
      const iconBytes = await readFile(iconPath);
      if (iconBytes.length <= 32 * 1024) {
        icon = `data:image/svg+xml;base64,${iconBytes.toString('base64')}`;
      }
    } catch {
      /* a package without an icon is still a valid index entry */
    }
  }

  const author = typeof manifest.author === 'string' ? manifest.author : manifest.author?.name;
  const meta = manifest.dsh?.meta ?? {};
  return {
    name: manifest.name,
    title: meta.title ?? titleOf(slug),
    description: meta.description ?? manifest.description ?? '',
    ...(icon === undefined ? {} : { icon }),
    ...(author === undefined ? {} : { author }),
    homepage: manifest.homepage ?? `${SITE}/plugins/${slug}`,
    repository: {
      url: (manifest.repository?.url ?? REPOSITORY).replace(/^git\+/, '').replace(/\.git$/, ''),
      directory: manifest.repository?.directory ?? `packages/${directory}`,
    },
    metadata: { keywords: manifest.keywords ?? [] },
    versions,
  };
}

async function main() {
  const directories = (await readdir(PACKAGES, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('dsh-'))
    .map((entry) => entry.name);
  const plugins = [];
  for (const directory of directories) {
    const manifest = JSON.parse(await readFile(join(PACKAGES, directory, 'package.json'), 'utf8'));
    if (!manifest.dsh?.bundle || manifest.private === true) continue;
    plugins.push({ directory, manifest });
  }
  plugins.sort((a, b) => {
    const rank = (item) => {
      const index = ORDER.indexOf(item.directory);
      return index === -1 ? ORDER.length : index;
    };
    return rank(a) - rank(b) || a.directory.localeCompare(b.directory);
  });

  const index = {
    format: 1,
    title: { en: "M. Ali Petek's DeepSeek Harness plugins", tr: "M. Ali Petek'in DeepSeek Harness eklentileri" },
    description: {
      en: 'DeepSeek Harness plugins by M. Ali Petek, from malipetek.dev.',
      tr: "malipetek.dev'den M. Ali Petek'in DeepSeek Harness eklentileri.",
    },
    metadata: { categories: {}, labels: {}, sortKeys: {} },
    plugins: [],
  };
  for (const { directory, manifest } of plugins) {
    index.plugins.push(await buildPlugin(directory, manifest));
    console.log(`  ${manifest.name}: ${index.plugins.at(-1).versions.length} version(s)`);
  }
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, `${JSON.stringify(index, null, 2)}\n`);
  console.log(`wrote ${OUT} (${index.plugins.length} plugins)`);
}

await main();

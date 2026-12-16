import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { landTicket } from './node.mjs';

/** A portal double that mints a fresh installation token for one project. */
async function tokenServer({ token = 'fresh-installation-token' } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ path: req.url, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ token, expiresAt: Math.floor(Date.now() / 1000) + 3600 }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    seen,
    endpoint: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('a land request refreshes the GitHub App token on the repo remote before fetching', async (t) => {
  const portal = await tokenServer();
  t.after(() => portal.close());
  const dir = mkdtempSync(join(tmpdir(), 'land-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'https://x-access-token:expired-token@github.com/example/private.git'], { cwd: repo });

  // The slug is unique: ghToken caches per slug for the life of the process.
  let landed = null;
  const result = await landTicket({ endpoint: portal.endpoint, token: 'ntk_test' }, {
    slug: 'land-auth-refresh-test', githubApp: true, repo: 'https://github.com/example/private.git',
  }, {
    ticketId: 910099, slug: 'land-auth-refresh-test', shared: 'malipetek/ticket-910099',
    repo: 'https://github.com/example/private.git', githubApp: true,
  }, repo, (config, gotRepo, args) => {
    landed = {
      endpoint: config.endpoint,
      repo: gotRepo,
      shared: args.shared,
      url: execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repo, encoding: 'utf8' }).trim(),
    };
    return { ok: true, ref: 'main', sha: '0'.repeat(40) };
  });

  assert.deepEqual(portal.seen, [{ path: '/node/git-token', body: { slug: 'land-auth-refresh-test' } }]);
  assert.deepEqual(result, { ok: true, ref: 'main', sha: '0'.repeat(40) });
  assert.equal(landed.endpoint, portal.endpoint);
  assert.equal(landed.repo, repo);
  assert.equal(landed.shared, 'malipetek/ticket-910099');
  assert.equal(landed.url, 'https://x-access-token:fresh-installation-token@github.com/example/private.git');
});

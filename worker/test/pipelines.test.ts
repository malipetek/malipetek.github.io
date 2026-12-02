import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createXcodeCloudWorkflow, inspectProjectPipelines } from '../src/pipelines.ts';
import { sealProjectSecret } from '../src/projectAccess.ts';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function ecPrivatePem(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const b64 = Buffer.from(pkcs8).toString('base64');
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)?.join('\n') ?? b64}\n-----END PRIVATE KEY-----\n`;
}

function fakeEnv(project: any, secrets: Array<{ name: string; value_enc: string }> = []) {
  return {
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    DB: {
      prepare(sql: string) {
        return {
          bind(..._args: any[]) {
            return {
              async first() {
                if (sql.includes('FROM projects')) return project;
                return null;
              },
              async all() {
                if (sql.includes('FROM project_secrets')) return { results: secrets };
                return { results: [] };
              },
            };
          },
        };
      },
    },
  } as any;
}

test('inspectProjectPipelines detects GitHub Actions, EAS, Xcode containers and Xcode Cloud via Individual Key', async () => {
  const pem = await ecPrivatePem();
  const baseEnv = { SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as any;
  const secrets = [
    { name: 'ASC_KEY_ID', value_enc: await sealProjectSecret(baseEnv, 'p-shipfit', 'ASC_KEY_ID', 'INDIV99') },
    { name: 'ASC_PRIVATE_KEY', value_enc: await sealProjectSecret(baseEnv, 'p-shipfit', 'ASC_PRIVATE_KEY', pem) },
  ];
  const env = fakeEnv(
    { id: 'p-shipfit', name: 'ShipFit', slug: 'shipfit', repo: 'https://github.com/acme/shipfit', solutions: '["mobile-ios"]', github_installation_id: 42 },
    secrets,
  );

  const fetchImpl = (async (input: any) => {
    const url = String(input);
    if (url.endsWith('/contents/.github/workflows')) {
      return json([{ type: 'file', name: 'ios-testflight.yml' }, { type: 'file', name: 'README.md' }]);
    }
    if (url.endsWith('/contents')) {
      return json([
        { type: 'dir', name: 'ShipFit.xcodeproj' },
        { type: 'dir', name: 'ShipFit.xcworkspace' },
        { type: 'file', name: 'eas.json' },
      ]);
    }
    if (url.includes('/v1/ciProducts?include=app,primaryRepositories')) {
      return json({
        data: [{
          id: 'prod-1',
          type: 'ciProducts',
          attributes: { name: 'ShipFit' },
          relationships: {
            app: { data: { type: 'apps', id: 'app-1' } },
            primaryRepositories: { data: [{ type: 'scmRepositories', id: 'repo-1' }] },
          },
        }],
        included: [
          { type: 'apps', id: 'app-1', attributes: { name: 'ShipFit', bundleId: 'com.acme.shipfit' } },
          { type: 'scmRepositories', id: 'repo-1', attributes: { ownerName: 'acme', repositoryName: 'shipfit' } },
        ],
      });
    }
    if (url.includes('/v1/ciProducts/prod-1/workflows')) {
      return json({ data: [{ id: 'wf-1', type: 'ciWorkflows', attributes: { name: 'TestFlight', isEnabled: true } }] });
    }
    if (url.includes('/v1/ciProducts/prod-1/buildRuns')) {
      return json({
        data: [{
          id: 'run-9',
          type: 'ciBuildRuns',
          attributes: { number: 9, executionProgress: 'COMPLETE', completionStatus: 'SUCCEEDED', createdDate: '2026-12-01T10:00:00Z' },
        }],
      });
    }
    return json({}, 404);
  }) as typeof fetch;

  const view = await inspectProjectPipelines(env, 'p-shipfit', {
    fetchImpl,
    getGitHubToken: async () => ({ token: 'ghs_test' }),
  });

  assert.ok(view);
  assert.equal(view.githubConnected, true);
  assert.deepEqual(view.xcodeContainers, ['ShipFit.xcworkspace', 'ShipFit.xcodeproj']);
  assert.deepEqual(view.githubActions, { detected: true, workflows: ['ios-testflight.yml'], error: null });
  assert.deepEqual(view.eas, { detected: true, tokenConnected: false });
  assert.equal(view.xcodeCloud.ascConnected, true);
  assert.equal(view.xcodeCloud.keyType, 'individual');
  assert.equal(view.xcodeCloud.linked, true);
  assert.equal(view.xcodeCloud.workflows.length, 1);
  assert.equal(view.xcodeCloud.latestBuild?.number, 9);
  assert.equal(view.xcodeCloud.latestBuild?.completionStatus, 'SUCCEEDED');
  assert.deepEqual(view.active, ['xcode-cloud', 'github-actions', 'eas']);
  assert.equal(view.hasCloudBuilds, true);
  assert.equal(view.recommended, 'xcode-cloud');
});

test('createXcodeCloudWorkflow creates an iOS TestFlight workflow and auto-detects container path', async () => {
  const pem = await ecPrivatePem();
  const baseEnv = { SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as any;
  const secrets = [
    { name: 'ASC_KEY_ID', value_enc: await sealProjectSecret(baseEnv, 'p-shipfit', 'ASC_KEY_ID', 'TEAMKEY1') },
    { name: 'ASC_ISSUER_ID', value_enc: await sealProjectSecret(baseEnv, 'p-shipfit', 'ASC_ISSUER_ID', '69a6de70-0000-4000-8000-000000000000') },
    { name: 'ASC_PRIVATE_KEY', value_enc: await sealProjectSecret(baseEnv, 'p-shipfit', 'ASC_PRIVATE_KEY', pem) },
  ];
  const env = fakeEnv(
    { id: 'p-shipfit', name: 'ShipFit', slug: 'shipfit', repo: 'https://github.com/acme/shipfit', solutions: '["mobile-ios"]', github_installation_id: 42 },
    secrets,
  );

  let postedBody: any = null;
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = String(input);
    if (url.includes('/v1/ciProducts?include=app,primaryRepositories')) {
      return json({
        data: [{
          id: 'prod-1',
          type: 'ciProducts',
          attributes: { name: 'ShipFit' },
          relationships: {
            app: { data: { type: 'apps', id: 'app-1' } },
            primaryRepositories: { data: [{ type: 'scmRepositories', id: 'repo-1' }] },
          },
        }],
        included: [
          { type: 'apps', id: 'app-1', attributes: { name: 'ShipFit', bundleId: 'com.acme.shipfit' } },
          { type: 'scmRepositories', id: 'repo-1', attributes: { ownerName: 'acme', repositoryName: 'shipfit' } },
        ],
      });
    }
    if (url.endsWith('/contents/.github/workflows')) return json({}, 404);
    if (url.endsWith('/contents')) return json([{ type: 'dir', name: 'ShipFit.xcodeproj' }]);
    if (url.includes('/v1/ciXcodeVersions')) return json({ data: [{ id: 'xc-16' }] });
    if (url.includes('/v1/ciMacOsVersions')) return json({ data: [{ id: 'mac-15' }] });
    if (url.endsWith('/v1/ciWorkflows') && init.method === 'POST') {
      postedBody = JSON.parse(String(init.body));
      return json({ data: { id: 'wf-new', attributes: { name: postedBody.data.attributes.name } } }, 201);
    }
    return json({}, 404);
  }) as typeof fetch;

  const out = await createXcodeCloudWorkflow(env, 'p-shipfit', { branch: 'main', scheme: 'ShipFit' }, {
    fetchImpl,
    getGitHubToken: async () => ({ token: 'ghs_test' }),
  });

  assert.equal(out.ok, true);
  if (out.ok) {
    assert.equal(out.workflow.id, 'wf-new');
    assert.equal(out.workflow.containerFilePath, 'ShipFit.xcodeproj');
    assert.equal(out.workflow.branch, 'main');
    assert.equal(out.workflow.scheme, 'ShipFit');
  }
  assert.equal(postedBody.data.attributes.containerFilePath, 'ShipFit.xcodeproj');
  assert.equal(postedBody.data.attributes.actions[0].buildDistributionAudience, 'APP_STORE_ELIGIBLE');
  assert.equal(postedBody.data.relationships.product.data.id, 'prod-1');
  assert.equal(postedBody.data.relationships.repository.data.id, 'repo-1');
  assert.equal(postedBody.data.relationships.xcodeVersion.data.id, 'xc-16');
  assert.equal(postedBody.data.relationships.macOsVersion.data.id, 'mac-15');
});

test('createXcodeCloudWorkflow returns 409 guidance when Xcode Cloud is not linked to GitHub yet', async () => {
  const pem = await ecPrivatePem();
  const baseEnv = { SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as any;
  const secrets = [
    { name: 'ASC_KEY_ID', value_enc: await sealProjectSecret(baseEnv, 'p-shipfit', 'ASC_KEY_ID', 'INDIV99') },
    { name: 'ASC_PRIVATE_KEY', value_enc: await sealProjectSecret(baseEnv, 'p-shipfit', 'ASC_PRIVATE_KEY', pem) },
  ];
  const env = fakeEnv(
    { id: 'p-shipfit', name: 'ShipFit', slug: 'shipfit', repo: null, solutions: '["mobile-ios"]', github_installation_id: null },
    secrets,
  );
  const fetchImpl = (async () => json({ data: [] })) as typeof fetch;
  const out = await createXcodeCloudWorkflow(env, 'p-shipfit', {}, { fetchImpl });
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.status, 409);
    assert.match(out.error, /Xcode Cloud is not linked/);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';

import { writeApproval } from './admin-approval.mjs';

test('reads pass without a card', () => {
  for (const [name, args] of [
    ['admin_tickets', { action: 'list' }],
    ['admin_tickets', { action: 'get', ticketId: 214 }],
    ['admin_directory', { action: 'clients' }],
    ['admin_project_local', { action: 'info', projectId: 'p2' }],
    ['admin_project_operations', { operation: 'project.read', projectId: 'p2' }],
    ['admin_fleet', { action: 'queue' }],
    ['admin_fleet', { action: 'factory_node_tokens_list', nodeId: 'n1' }],
    ['admin_work', { action: 'claim', ticketId: 214 }],
    ['admin_superagent_inbox', { action: 'list' }],
    ['admin_superagent_inbox', { action: 'reply', id: 1, body: 'ok' }],
    ['some_other_tool', { action: 'set_status' }],
  ]) assert.equal(writeApproval(name, args), null, `${name} ${JSON.stringify(args)}`);
});

test('routine writes run on the agent\'s own judgement', () => {
  for (const [name, args] of [
    ['admin_tickets', { action: 'reply', ticketId: 212 }],
    ['admin_tickets', { action: 'note', ticketId: 212 }],
    ['admin_tickets', { action: 'set_status', ticketId: 214, status: 'in_progress' }],
    ['admin_tickets', { action: 'set_status', ticketId: 214, status: 'done' }],
    ['admin_directory', { action: 'create_project', name: 'Bakery' }],
    ['admin_directory', { action: 'set_folder', slug: 'p2', folder: '/tmp/x' }],
    ['admin_directory', { action: 'set_deploy_target', project: 'p', kind: 'pages', target: 'p' }],
    ['admin_directory', { action: 'set_repo', project: 'p', repo: 'https://github.com/a/b' }],
    ['admin_directory', { action: 'adopt_hosting', project: 'p' }],
    ['admin_project_local', { action: 'configure', projectId: 'p2', path: '/tmp/y' }],
    ['admin_project_local', { action: 'clone', projectId: 'p2' }],
    ['admin_project_operations', { operation: 'project.update', projectId: 'p2', name: 'New name' }],
    ['admin_project_operations', { operation: 'mentions.send', projectId: 'p2' }],
    ['admin_project_operations', { operation: 'work.draft', projectId: 'p2', title: 'Tidy' }],
    ['admin_fleet', { action: 'route', ticketId: 214 }],
    ['admin_fleet', { action: 'cancel', runId: 902 }],
    ['admin_fleet', { action: 'drain', nodeId: 'n1' }],
    ['admin_fleet', { action: 'undrain', nodeId: 'n1' }],
    ['admin_fleet', { action: 'node_control' }],
    ['admin_superagent_inbox', { action: 'claim', id: 1 }],
    ['admin_superagent_inbox', { action: 'update', id: 1, status: 'done' }],
  ]) assert.equal(writeApproval(name, args), null, `${name} ${JSON.stringify(args)}`);
});

test('money and access writes ask, and name the object', () => {
  const cases = [
    ['admin_tickets', { action: 'set_status', ticketId: 214, status: 'approved' }, /Approve ticket #214\? It starts paid work\./],
    ['admin_directory', { action: 'create_project', name: 'Bakery', slug: 'bakery', owner: 'it@petekkoleji.com' }, /Create the project “Bakery” owned by it@petekkoleji\.com\? Deploys and repo access on it will use that person's own Cloudflare and GitHub connections\./],
    ['admin_directory', { action: 'link', clientId: 'c1', projectId: 'p2' }, /Give client c1 access to project p2/],
    ['admin_directory', { action: 'unlink', clientId: 'c1', projectId: 'p2' }, /Remove client c1 from project p2/],
    ['admin_directory', { action: 'invite', email: 'it@petekkoleji.com', projects: ['petekkoleji'] }, /Invite it@petekkoleji\.com to petekkoleji\? They are emailed a sign-in link\. They are copied on every request email/],
    ['admin_directory', { action: 'invite', email: 'a@b.co', projects: ['x'], copy: false }, /Invite a@b\.co to x\? They are emailed a sign-in link\.$/],
    ['admin_project_operations', { operation: 'project.update', projectId: 'p2', ownerUserId: 'owner@example.com' }, /Make owner@example\.com the owner of project p2\? Deploys and repo access on it will use that person's own Cloudflare and GitHub connections\./],
    ['admin_project_operations', { operation: 'project.update', projectId: 'p2', ownerUserId: null }, /Clear the owner of project p2\? Deploys lose their credentials until a new owner is set\./],
    ['admin_project_operations', { operation: 'work.queue', projectId: 'p2', title: 'Tidy' }, /approved task “Tidy” on p2/],
    ['admin_fleet', { action: 'file_task', title: 'Fix', slug: 'bakery' }, /“Fix” on bakery/],
    ['admin_fleet', { action: 'factory_breaker_reset', tenantId: 'tenant-a', scopeType: 'project', scopeId: 'project-a' }, /Reset the project circuit breaker for project-a in tenant tenant-a/],
    ['admin_fleet', { action: 'factory_node_token_mint', nodeId: 'n1' }, /Mint a new operational ntk token for node n1/],
    ['admin_fleet', { action: 'factory_node_token_revoke', nodeId: 'n1', tokenId: 'nt_1' }, /Revoke token nt_1 on node n1/],
    ['admin_fleet', { action: 'factory_vault_rewrap' }, /Rewrap legacy vault secrets/],
  ];
  for (const [name, args, pattern] of cases) {
    const ask = writeApproval(name, args);
    assert.equal(ask?.kind, 'ask', `${name} ${args.action ?? args.operation}`);
    assert.match(ask.reason, pattern);
    assert.deepEqual(ask.displayReason, { en: ask.reason });
  }
});

test('an unreadable call still asks rather than running', () => {
  assert.match(writeApproval('admin_tickets', undefined).reason, /Run admin_tickets/);
  assert.match(writeApproval('admin_project_operations', null).reason, /Run admin_project_operations/);
});

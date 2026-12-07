import assert from 'node:assert/strict';
import test from 'node:test';

import { errorText } from './format.js';
import { canSwitchFactory, governingTenantChoices, moveCandidates, moveTargets, productForProject, productRows, projectOwnerLabel, tenantLabel } from './products-model.mjs';

const projects = [
  { id: 'p1', name: 'Storefront', slug: 'storefront', owner_user_id: 'u1', owner_email: 'lena@example.test' },
  { id: 'p2', name: 'Inventory', slug: 'inventory', owner_user_id: 'u2', owner_email: 'sam@example.test' },
  { id: 'p3', name: 'Solo site', slug: 'solo', owner_user_id: 'u1', owner_email: 'lena@example.test' },
  { id: 'p4', name: 'Unclaimed', slug: 'unclaimed' },
];

test('a default product renders as its single project, never as a product row', () => {
  const rows = productRows([
    { id: 'd1', slug: 'solo', name: null, isDefault: true, factoryEnabled: false, ownerTenantId: 'ten_u1', projectIds: ['p3'] },
  ], [projects[2]]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'project');
  assert.equal(rows[0].name, 'Solo site');
  assert.equal(rows[0].product.id, 'd1');
  assert.equal(rows[0].ownerTenantId, 'ten_u1');
});

test('a malformed multi-project default still never becomes a visible product group', () => {
  const rows = productRows([
    { id: 'd1', name: null, isDefault: true, projectIds: ['p1', 'p2'] },
  ], projects);
  assert.equal(rows.filter((row) => row.product?.id === 'd1').length, 2);
  assert.equal(rows.some((row) => row.kind === 'product' && row.product?.id === 'd1'), false);
});

test('a named product groups its projects and exposes its governing tenant', () => {
  const rows = productRows([
    { id: 'prod', slug: 'acme', name: 'Acme suite', isDefault: false, factoryEnabled: true, ownerTenantId: 'ten_u1', projectIds: ['p1', 'p2'] },
  ], projects);
  const row = rows.find((r) => r.key === 'product:prod');
  assert.equal(row.kind, 'product');
  assert.equal(row.factoryEnabled, true);
  assert.equal(row.ownerTenantId, 'ten_u1');
  assert.equal(tenantLabel(row.product), 'ten_u1');
  assert.deepEqual(row.projects.map((p) => p.id), ['p1', 'p2']);
  assert.equal(rows.some((r) => r.projects[0]?.id === 'p4' && r.kind === 'project'), true);
});

test('governing tenants are picked as owner people, while the tenant reference stays hidden data', () => {
  const rows = [
    { id: 'p1', name: 'Storefront', owner_user_id: 'u1', owner_email: 'lena@example.test' },
    { id: 'p2', name: 'Inventory', owner_user_id: 'u2', owner_email: 'sam@example.test', tenant_id: 'ten_custom' },
    { id: 'p3', name: 'No owner' },
  ];
  const clients = [{ id: 'u1', name: 'Lena Novak', email: 'lena@example.test' }, { id: 'u2', name: 'Sam Ortega', email: 'sam@example.test' }];
  assert.deepEqual(governingTenantChoices(rows, clients).map((tenant) => [tenant.tenantId, tenant.label]), [
    ['ten_u1', 'Lena Novak'],
    ['ten_custom', 'Sam Ortega'],
  ]);
  assert.equal(tenantLabel({ ownerTenantId: 'ten_u1' }, rows, clients), 'Lena Novak');
  assert.equal(tenantLabel({ ownerTenantId: 'ten_unknown' }, rows, clients), 'ten_unknown');
});

test('move candidates show the project owner person and the product it leaves', () => {
  const products = [
    { id: 'target', name: 'Acme suite', isDefault: false, projectIds: ['p1'] },
    { id: 'd3', name: null, isDefault: true, projectIds: ['p3'] },
  ];
  const candidates = moveCandidates(products, projects, 'target');
  assert.deepEqual(candidates.map((c) => [c.project.id, c.ownerLabel, c.productLabel]), [
    ['p2', 'sam@example.test', 'No product yet'],
    ['p3', 'lena@example.test', 'Its own product'],
    ['p4', 'No owner', 'No product yet'],
  ]);
  assert.equal(projectOwnerLabel(projects[0], [{ id: 'u1', name: 'Lena Novak', email: 'lena@example.test' }]), 'Lena Novak');
});

test('move targets are named products only: default products and the current product are excluded', () => {
  const targets = moveTargets([
    { id: 'target', name: 'Acme suite', isDefault: false, projectIds: [] },
    { id: 'other', name: 'Operations', isDefault: false, projectIds: [] },
    { id: 'default', name: null, isDefault: true, projectIds: ['p3'] },
    { id: 'unnamed', name: null, isDefault: false, projectIds: [] },
  ], 'target');
  assert.deepEqual(targets.map((product) => product.id), ['other']);
});

test('productForProject finds the containing product and factory permission follows the spec', () => {
  const product = { id: 'd1', name: null, isDefault: true, projectIds: ['p3'] };
  assert.equal(productForProject([product], 'p3')?.id, 'd1');
  assert.equal(canSwitchFactory(product, projects[2], { id: 'admin', role: 'admin' }), true);
  assert.equal(canSwitchFactory(product, projects[2], { id: 'u1', role: 'client', advanced: true }), true);
  assert.equal(canSwitchFactory(product, projects[2], { id: 'u1', role: 'client', advanced: false }), false);
  assert.equal(canSwitchFactory({ ...product, isDefault: false, name: 'Named' }, projects[2], { id: 'u1', role: 'client', advanced: true }), false);
});

test('product conflict errors read as the recovery, not the code', () => {
  assert.equal(errorText({ code: 'product_is_default' }), 'A default product cannot receive projects. Name it first.');
  assert.equal(errorText({ code: 'product_not_empty' }), 'This product still has projects. Move them to another product first.');
});

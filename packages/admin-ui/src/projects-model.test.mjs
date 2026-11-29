import assert from 'node:assert/strict';
import test from 'node:test';

import { clientsLabel, projectRows } from './projects-model.mjs';

const projects = [
  { id: 'p1', name: 'Sugar Wolf Bakery', slug: 'sugarwolf' },
  { id: 'p2', name: 'Petek Koleji', slug: 'petekkoleji' },
  { id: 'p3', name: 'Harbor Pest Control', slug: 'harbor' },
];
const clients = [
  { id: 'c1', name: 'Lena Novak', email: 'lena@sugarwolf.com', projectIds: ['p1', 'p3'] },
  { id: 'c2', name: null, email: 'sam@harbor.com', projectIds: ['p3'] },
];

test('every project is a row, with or without a client', () => {
  const rows = projectRows(projects, clients);
  assert.deepEqual(rows.map((r) => r.project.id), ['p3', 'p2', 'p1']);
  assert.equal(rows.find((r) => r.project.id === 'p2').clients.length, 0);
});

test('the scope keeps projects with clients, or only the ones nobody can file against', () => {
  assert.deepEqual(projectRows(projects, clients, { scope: 'none' }).map((r) => r.project.id), ['p2']);
  assert.deepEqual(projectRows(projects, clients, { scope: 'clients' }).map((r) => r.project.id), ['p3', 'p1']);
});

test('search matches the project name, its slug, or a client', () => {
  assert.deepEqual(projectRows(projects, clients, { query: 'koleji' }).map((r) => r.project.id), ['p2']);
  assert.deepEqual(projectRows(projects, clients, { query: 'sam@' }).map((r) => r.project.id), ['p3']);
});

test('the clients cell names the first and counts the rest', () => {
  assert.equal(clientsLabel([]), 'No client');
  assert.equal(clientsLabel([clients[0]]), 'Lena Novak');
  assert.equal(clientsLabel([clients[0], clients[1]]), 'Lena Novak +1');
});

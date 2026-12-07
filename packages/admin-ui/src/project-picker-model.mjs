/*
 * The project picker's list: projects grouped under the client they belong
 * to, the ticket's own client first, projects with no client last, narrowed
 * by a search over project name, slug and client. A project shared by several
 * clients is listed once, under the first group it falls in, with a hint
 * naming how many other clients share it. Pure, so it is tested on its own.
 */

const norm = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const clientLabel = (client) => client?.name || client?.email || 'Unnamed client';

/**
 * @param projects - `{ id, name, slug, clients: [{ id, email, name }] }[]`
 * @param options - `{ query, clientEmail }`: the search text, and the ticket's client
 * @returns `[{ key, label, own, items: [{ id, name, slug, hint }] }]`
 */
const sortByName = (list) => [...list].sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')));
const sortByLabel = (clients) => [...clients].sort((a, b) => clientLabel(a).localeCompare(clientLabel(b)));

const clientsOf = (project) => (Array.isArray(project.clients) ? project.clients.filter(Boolean) : []);

const haystackOf = (project, clients) =>
  [project.name, project.slug, ...clients.flatMap((c) => [c.email, c.name])].map(norm).join(' ');

/** Every word of the query must appear somewhere in the project's line. */
const matchesQuery = (haystack, q) => !q || q.split(/\s+/).every((word) => haystack.includes(word));

const groupFor = (groups, key, label, isOwn) => {
  if (!groups.has(key)) groups.set(key, { key, label, own: isOwn, items: [] });
  return groups.get(key);
};

/** The hint names the clients a shared project is also listed under. */
const itemOf = (project, others) => ({
  id: project.id,
  name: project.name || project.slug || 'Untitled project',
  slug: project.slug ?? null,
  hint: others > 0 ? `+${others} client${others === 1 ? '' : 's'}` : null,
});

const clientGroupKey = (client) => `c:${norm(client.email) || client.id}`;

function addProject(groups, project, clients, own) {
  const mine = clients.find((c) => own && norm(c.email) === own);
  const first = mine ?? sortByLabel(clients)[0];
  const item = itemOf(project, clients.length - (first ? 1 : 0));
  if (!first) {
    groupFor(groups, 'none', 'No client', false).items.push(item);
    return;
  }
  groupFor(groups, clientGroupKey(first), clientLabel(first), Boolean(mine)).items.push(item);
}

/** The ticket's own client first, then the rest, with no-client last. */
const byGroupOrder = (a, b) => {
  if (a.own !== b.own) return a.own ? -1 : 1;
  if ((a.key === 'none') !== (b.key === 'none')) return a.key === 'none' ? 1 : -1;
  return a.label.localeCompare(b.label);
};

/**
 * @param projects - `{ id, name, slug, clients: [{ id, email, name }] }[]`
 * @param options - `{ query, clientEmail }`: the search text, and the ticket's client
 * @returns `[{ key, label, own, items: [{ id, name, slug, hint }] }]`
 */
export function groupProjects(projects = [], { query = '', clientEmail = null } = {}) {
  const q = norm(query);
  const own = norm(clientEmail);
  const groups = new Map();
  for (const project of sortByName(projects)) {
    const clients = clientsOf(project);
    if (!matchesQuery(haystackOf(project, clients), q)) continue;
    addProject(groups, project, clients, own);
  }
  return [...groups.values()].sort(byGroupOrder);
}

/** The groups' items in display order, for keyboard movement. */
export const flatItems = (groups) => groups.flatMap((g) => g.items);

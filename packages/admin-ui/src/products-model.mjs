/*
 * Products group the projects that build them and carry the factory mode
 * (docs/software-factory/products.md). Named products are product rows. A
 * default product is never a product in the UI: its single project is the row.
 * There is no product membership; visibility stays on project membership.
 */

const first = (...values) => values.find((value) => value !== undefined && value !== null && value !== '');
const idString = (value) => (value === undefined || value === null ? '' : String(value));
const cleanName = (value) => {
  const name = typeof value === 'string' ? value.trim() : '';
  return name || null;
};

/** Normalize the API shape (camelCase, per the contract) and tolerate snake_case while the Worker lands it. */
const boolish = (value, fallback = false) => {
  const v = value === undefined || value === null || value === '' ? fallback : value;
  return v === true || v === 1 || v === '1';
};
export const normalizeProduct = (product) => ({
  ...product,
  id: idString(product?.id),
  slug: product?.slug ?? '',
  name: cleanName(product?.name),
  isDefault: boolish(first(product?.isDefault, product?.is_default), true),
  factoryEnabled: boolish(first(product?.factoryEnabled, product?.factory_enabled), false),
  ownerTenantId: idString(first(product?.ownerTenantId, product?.owner_tenant_id, '')),
  projectIds: Array.isArray(product?.projectIds) ? product.projectIds.map(idString) : Array.isArray(product?.project_ids) ? product.project_ids.map(idString) : [],
});

/** What a product is called in lists: its name, else 'Unnamed product'. */
export const productName = (product) => cleanName(product?.name) ?? 'Unnamed product';

/** A target the move action may legally use: a named product, never a default product. */
export const isNamedProduct = (product) => Boolean(product && product.isDefault === false && cleanName(product.name));

const tenantIdOf = (project, ownerId) => idString(first(project?.tenantId, project?.tenant_id, `ten_${ownerId}`));

const ownerEmailOf = (project, people, ownerId) =>
  first(project?.ownerEmail, project?.owner_email, people.find((client) => idString(client?.id) === ownerId)?.email, '');

/** One row per owner's personal tenant, from the project that names it. */
function governingRow(project, people) {
  const ownerId = projectOwnerId(project);
  if (!ownerId) return null;
  const tenantId = tenantIdOf(project, ownerId);
  if (!tenantId) return null;
  return {
    tenantId,
    ownerId,
    label: projectOwnerLabel(project, people),
    email: ownerEmailOf(project, people, ownerId),
    projectName: project?.name ?? project?.slug ?? '',
  };
}

const byLabelThenProject = (a, b) => a.label.localeCompare(b.label) || a.projectName.localeCompare(b.projectName);

/**
 * The tenants an admin can meaningfully pick in step 1: the personal tenant
 * behind each project owner. The Worker names that tenant `ten_<user id>`
 * (`ensureTenantForOwner`); `tenant_id` on a project wins when a payload
 * already carries it. The tenant reference itself stays data, not UI copy.
 */
export function governingTenantChoices(projects = [], clients = []) {
  const people = clients ?? [];
  const seen = new Set();
  const rows = [];
  for (const project of projects ?? []) {
    const row = governingRow(project, people);
    if (!row || seen.has(row.tenantId)) continue;
    seen.add(row.tenantId);
    rows.push(row);
  }
  return rows.sort(byLabelThenProject);
}

/** The governing tenant as a person when the directory knows them, else the stored reference. */
export function tenantLabel(product, projects = [], clients = []) {
  const tenantId = first(product?.ownerTenantId, product?.owner_tenant_id, '');
  if (!tenantId) return product?.ownerTenantName ?? 'No governing tenant';
  const choice = governingTenantChoices(projects, clients).find((row) => row.tenantId === tenantId);
  if (choice) return choice.label;
  const suffix = tenantId.startsWith('ten_') ? tenantId.slice(4) : tenantId;
  const person = (clients ?? []).find((client) => idString(client?.id) === suffix || idString(client?.email) === suffix);
  return first(product?.ownerTenantName, person?.name, person?.email, tenantId);
}

/** The project's owner person, from whichever shape the directory payload already carries. */
export function projectOwnerLabel(project, clients = []) {
  const ownerId = projectOwnerId(project);
  const person = (clients ?? []).find((client) => idString(client?.id) === ownerId);
  return first(
    project?.ownerName,
    project?.owner_name,
    person?.name,
    project?.ownerEmail,
    project?.owner_email,
    person?.email,
    ownerId ? `User ${ownerId}` : 'No owner',
  );
}

export const projectOwnerId = (project) => idString(first(project?.ownerUserId, project?.owner_user_id, project?.owner?.id, ''));

/**
 * The directory's rows. A named product is one row, even while empty. Every
 * project claimed by a default product is its own ungrouped project row (the
 * multi-project default shape is invalid by contract, but still never becomes
 * a visible product). A project no product claims still appears as a project
 * row so the directory cannot lose it. Named products come first, sorted by
 * name, then single projects sorted by name.
 * Row: { key, kind: 'product'|'project', product, name, factoryEnabled,
 * ownerTenantId, projectCount, projects[] }.
 */
export function productRows(products = [], projects = []) {
  const byId = new Map((projects ?? []).map((project) => [idString(project.id), project]));
  const claimed = new Set();
  const rows = [];
  for (const raw of products ?? []) {
    const product = normalizeProduct(raw);
    if (!product.id) continue;
    const list = product.projectIds.map((id) => {
      claimed.add(id);
      return byId.get(id) ?? { id, name: id, slug: '' };
    });
    const base = {
      product,
      factoryEnabled: product.factoryEnabled,
      ownerTenantId: product.ownerTenantId,
      projectCount: product.projectIds.length,
      projects: list,
    };
    if (isNamedProduct(product)) {
      rows.push({ ...base, key: `product:${product.id}`, kind: 'product', name: productName(product) });
    } else {
      for (const project of list) rows.push({ ...base, key: `project:${idString(project.id)}`, kind: 'project', name: project.name, projects: [project] });
    }
  }
  for (const project of projects ?? []) {
    const id = idString(project.id);
    if (!claimed.has(id)) {
      rows.push({ key: `project:${id}`, kind: 'project', product: null, name: project.name, factoryEnabled: false, ownerTenantId: '', projectCount: 1, projects: [project] });
    }
  }
  const label = (row) => (row.name ?? '').toLowerCase();
  const named = rows.filter((row) => row.kind === 'product').sort((a, b) => label(a).localeCompare(label(b)));
  const singles = rows.filter((row) => row.kind === 'project').sort((a, b) => label(a).localeCompare(label(b)));
  return [...named, ...singles];
}

const ownerProductByProject = (products = []) => {
  const byProject = new Map();
  for (const raw of products ?? []) {
    const product = normalizeProduct(raw);
    for (const id of product.projectIds) byProject.set(id, product);
  }
  return byProject;
};

/** The product a project belongs to, or null when the products payload does not claim it. */
export function productForProject(products = [], projectId) {
  return ownerProductByProject(products).get(idString(projectId)) ?? null;
}

/**
 * Candidates for "move a project here": every project not already in this
 * product. `ownerLabel` is the project owner person (credentials and billing
 * stay with them); `productLabel` is only context about where it is now.
 */
export function moveCandidates(products = [], projects = [], intoId = null, clients = []) {
  const byProject = ownerProductByProject(products);
  const target = idString(intoId);
  return (projects ?? [])
    .filter((project) => byProject.get(idString(project.id))?.id !== target)
    .map((project) => {
      const current = byProject.get(idString(project.id)) ?? null;
      return {
        project,
        ownerLabel: projectOwnerLabel(project, clients),
        productLabel: current ? (current.isDefault !== false ? 'Its own product' : productName(current)) : 'No product yet',
        currentProduct: current,
      };
    });
}

/** Valid destinations for a project move: named products only, never default products or its current product. */
export function moveTargets(products = [], currentProductId = null) {
  const current = idString(currentProductId);
  return (products ?? []).map(normalizeProduct).filter((product) => product.id && product.id !== current && isNamedProduct(product));
}

/** Who may switch factory mode (docs/software-factory/products.md): admins anywhere; otherwise only the advanced owner of a default product's single project. */
export function canSwitchFactory(product, project, user) {
  if (!product) return false;
  if (user?.role === 'admin') return true;
  const ownerId = projectOwnerId(project);
  return Boolean(
    product.isDefault !== false
      && product.projectIds.length === 1
      && ownerId
      && ownerId === idString(user?.id)
      && user?.advanced,
  );
}

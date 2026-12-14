/** Objectives: an owner's measurable goal over projects they still own; ownership is checked live. */
import { now, randomToken, type Env } from './shared.ts';

export interface ObjectiveMeasurement { value: number; createdAt: number }
export interface ObjectiveSummary {
  id: string; ownerId: string; title: string; metric: string; target: number; createdAt: number;
  projects: string[]; latestMeasurement: ObjectiveMeasurement | null;
}

type Row = Record<string, unknown>;

function finite(name: string, value: number): void {
  if (!Number.isFinite(value)) throw new RangeError(`${name} must be a finite number`);
}

function cleanIds(projectIds: string[]): string[] {
  const ids = [...new Set(projectIds)].sort();
  if (!ids.length || ids.length > 50 || ids.some((id) => typeof id !== 'string' || !id.trim() || id.length > 200)) {
    throw new RangeError('project_ids must contain 1..50 distinct project ids');
  }
  return ids;
}

function cleanText(name: string, value: string): string {
  const text = value.trim();
  if (!text || text.length > 200) throw new RangeError(`${name} is required`);
  return text;
}

/** Every attached project is still owned by the objective's owner. */
const OWNED = `NOT EXISTS (
  SELECT 1 FROM json_each(o.project_ids) j
   WHERE NOT EXISTS (
     SELECT 1 FROM projects p WHERE p.id = j.value AND p.owner_user_id = o.owner_id
   )
)`;

export async function createObjective(
  env: Env,
  ownerId: string,
  projectIds: string[],
  title: string,
  metric: string,
  target: number,
): Promise<string> {
  const ids = cleanIds(projectIds);
  const cleanTitle = cleanText('title', title);
  const cleanMetric = cleanText('metric', metric);
  finite('target', target);
  if (!ownerId.trim()) throw new RangeError('owner is required');

  const id = `obj_${randomToken().slice(0, 24)}`;
  const json = JSON.stringify(ids);
  const inserted = await env.DB.prepare(
    `INSERT INTO objectives (id, owner_id, title, metric, target, created_at, project_ids)
     SELECT ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM projects
             WHERE owner_user_id = ? AND id IN (SELECT value FROM json_each(?))) = ?`,
  )
    .bind(id, ownerId, cleanTitle, cleanMetric, target, now(), json, ownerId, json, ids.length)
    .run();
  if (Number(inserted.meta?.changes ?? 0) !== 1) throw new Error('every project must belong to the owner');
  return id;
}

/** Append a measurement, refusing an objective whose projects left the owner. */
export async function measureObjective(env: Env, ownerId: string, id: string, value: number): Promise<void> {
  finite('value', value);
  const written = await env.DB.prepare(
    `INSERT INTO objective_measurements (objective_id, value, created_at)
     SELECT o.id, ?, ? FROM objectives o WHERE o.id = ? AND o.owner_id = ? AND ${OWNED}`,
  )
    .bind(value, now(), id, ownerId)
    .run();
  if (!Number(written.meta?.changes ?? 0)) throw new Error('objective not found or ownership revoked');
}

/** The owner's live objectives, their projects and their newest measurement. */
export async function listObjectives(env: Env, ownerId: string): Promise<ObjectiveSummary[]> {
  const { results } = await env.DB.prepare(
    `SELECT o.id, o.owner_id, o.title, o.metric, o.target, o.created_at, o.project_ids,
            (SELECT json_group_array(value) FROM (SELECT value FROM json_each(o.project_ids) ORDER BY value)) AS projects,
            m.value AS measured_value, m.created_at AS measured_at
       FROM objectives o
       LEFT JOIN objective_measurements m ON m.objective_id = o.id
         AND m.id = (SELECT MAX(mm.id) FROM objective_measurements mm WHERE mm.objective_id = o.id)
      WHERE o.owner_id = ? AND ${OWNED}
      ORDER BY o.created_at DESC, o.id
      LIMIT 100`,
  )
    .bind(ownerId)
    .all<Row>();
  return (results ?? []).map((row) => ({
    id: String(row.id),
    ownerId: String(row.owner_id),
    title: String(row.title),
    metric: String(row.metric),
    target: Number(row.target),
    createdAt: Number(row.created_at),
    projects: JSON.parse(String(row.projects ?? '[]')) as string[],
    latestMeasurement: row.measured_value == null
      ? null
      : { value: Number(row.measured_value), createdAt: Number(row.measured_at) },
  }));
}

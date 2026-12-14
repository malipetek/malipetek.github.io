/* Project mandates: append-only, owner-checked revisions of what a project is
 * responsible for. A revoked mandate is terminal; no update/delete helper. */
import { now, type Env } from './shared.ts';

export type MandateStatus = 'draft' | 'revoked';

export interface MandateInput {
  scope: string;
  exclusions: string;
  authority: string;
  handover: string;
  status: MandateStatus;
}

export interface Mandate extends MandateInput {
  projectId: string;
  version: number;
  ownerId: string;
  createdAt: number;
}
const MAX_TEXT = 4000;
function requiredText(value: unknown, field: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > MAX_TEXT) throw new Error(`invalid_${field}`);
  return text;
}

function requiredStatus(value: unknown): MandateStatus {
  if (value !== 'draft' && value !== 'revoked') throw new Error('invalid_status');
  return value;
}
interface MandateRow {
  project_id: string;
  version: number;
  owner_id: string;
  scope: string;
  exclusions: string;
  authority: string;
  handover: string;
  status: MandateStatus;
  created_at: number;
}

const COLUMNS = 'project_id, version, owner_id, scope, exclusions, authority, handover, status, created_at';
function toMandate(row: MandateRow): Mandate {
  return {
    projectId: row.project_id,
    version: Number(row.version),
    ownerId: row.owner_id,
    scope: row.scope,
    exclusions: row.exclusions,
    authority: row.authority,
    handover: row.handover,
    status: row.status,
    createdAt: Number(row.created_at),
  };
}

/** Append the next version when `expectedVersion` is current and `ownerId` owns
 * the project. Null for a stale version, a non-owner, or revoked (terminal). */
export async function reviseMandate(
  env: Env,
  projectId: string,
  ownerId: string,
  expectedVersion: number,
  input: MandateInput,
): Promise<Mandate | null> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) throw new Error('invalid_expected_version');
  const scope = requiredText(input.scope, 'scope');
  const exclusions = requiredText(input.exclusions, 'exclusions');
  const authority = requiredText(input.authority, 'authority');
  const handover = requiredText(input.handover, 'handover');
  const status = requiredStatus(input.status);
  if (expectedVersion === 0 && status === 'revoked') return null;

  // One statement: the project row supplies the owner, the MAX subquery is the
  // version CAS, and the (project_id, version) primary key settles a race.
  const result = await env.DB.prepare(
    `INSERT INTO project_mandates (${COLUMNS})
     SELECT p.id, COALESCE((SELECT MAX(version) FROM project_mandates WHERE project_id = p.id), 0) + 1,
            p.owner_user_id, ?, ?, ?, ?, ?, ?
       FROM projects p
      WHERE p.id = ? AND p.owner_user_id = ?
        AND NOT EXISTS (SELECT 1 FROM project_mandates WHERE project_id = p.id AND status = 'revoked')
        AND COALESCE((SELECT MAX(version) FROM project_mandates WHERE project_id = p.id), 0) = ?`,
  )
    .bind(scope, exclusions, authority, handover, status, now(), projectId, ownerId, expectedVersion)
    .run();
  if ((result.meta?.changes ?? 0) !== 1) return null;

  const row = await env.DB.prepare(
    `SELECT ${COLUMNS} FROM project_mandates WHERE project_id = ? AND version = ?`,
  )
    .bind(projectId, expectedVersion + 1)
    .first<MandateRow>();
  return row ? toMandate(row) : null;
}

/** Every version of a project's mandate, newest first. */
export async function mandateHistory(env: Env, projectId: string): Promise<Mandate[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${COLUMNS} FROM project_mandates WHERE project_id = ? ORDER BY version DESC`,
  )
    .bind(projectId)
    .all<MandateRow>();
  return (results ?? []).map(toMandate);
}

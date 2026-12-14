import type { Env } from './shared.ts';
import { websiteAssessment } from './websiteAssessment.ts';

type Assessment = NonNullable<Awaited<ReturnType<typeof websiteAssessment>>>;
export type AssessmentSnapshot = {
  id: number;
  projectId: string;
  actorId: string;
  capturedAt: number;
  assessment: Assessment;
};

type Row = {
  id: number;
  project_id: string;
  actor_id: string;
  captured_at: number;
  snapshot: string;
};

const toSnapshot = (row: Row): AssessmentSnapshot => ({
  id: row.id,
  projectId: row.project_id,
  actorId: row.actor_id,
  capturedAt: row.captured_at,
  assessment: JSON.parse(row.snapshot) as Assessment,
});

/**
 * Read the assessment now and append it to the project's history, attributed to
 * the actor. Reading never happens through this path: the GET assessment route
 * stays a pure read. A missing project records nothing and returns null.
 */
export async function captureAssessment(
  env: Env,
  projectId: string,
  actorId: string,
): Promise<AssessmentSnapshot | null> {
  const assessment = await websiteAssessment(env, projectId);
  if (!assessment) return null;
  const capturedAt = assessment.assessedAt;
  const result = await env.DB.prepare(
    'INSERT INTO assessment_history (project_id, actor_id, captured_at, snapshot) VALUES (?, ?, ?, ?)',
  )
    .bind(projectId, actorId, capturedAt, JSON.stringify(assessment))
    .run();
  return {
    id: Number(result.meta.last_row_id),
    projectId,
    actorId,
    capturedAt,
    assessment,
  };
}

/** The latest 20 captures for one project, newest first. */
export async function assessmentHistory(env: Env, projectId: string): Promise<AssessmentSnapshot[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, project_id, actor_id, captured_at, snapshot FROM assessment_history
     WHERE project_id = ? ORDER BY captured_at DESC, id DESC LIMIT 20`,
  )
    .bind(projectId)
    .all<Row>();
  return results.map(toSnapshot);
}

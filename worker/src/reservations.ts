/*
 * Internal budget reservations: hold project variable spend before a build,
 * then settle or cancel it. Holds only answer to enabled, total-period,
 * variable/all hard policies on the project; without one the call fails closed.
 */
import { now, type Env } from './shared.ts';

const MICRO_PER_CENT = 10000;
const KEY_MAX = 120;

interface ReservationRow {
  reserved_micro_usd: number;
  status: string;
}

async function find(env: Env, projectId: string, key: string): Promise<ReservationRow | null> {
  return (await env.DB.prepare(
    `SELECT reserved_micro_usd, status FROM budget_reservations
      WHERE project_id = ? AND reservation_key = ?`,
  ).bind(projectId, key).first()) as ReservationRow | null;
}

function cleanKey(key: string): string {
  if (typeof key !== 'string' || !key.trim() || key.length > KEY_MAX) throw new RangeError('invalid_reservation_key');
  return key;
}

function cleanHold(microUsd: number): void {
  if (!Number.isSafeInteger(microUsd) || microUsd <= 0) throw new RangeError('invalid_reservation_amount');
}

/**
 * Atomically reserve `microUsd` of a project's variable spend. Existing
 * billable, non-fault meter events plus open holds must stay under the
 * tightest enabled total project policy; an `all` policy also counts serving.
 * Exact key+amount retries are idempotent, anything else fails.
 */
export async function reserveBudget(
  env: Env,
  projectId: string,
  key: string,
  microUsd: number,
): Promise<boolean> {
  const reservationKey = cleanKey(key);
  cleanHold(microUsd);

  const existing = await find(env, projectId, reservationKey);
  if (existing) return existing.status === 'open' && Number(existing.reserved_micro_usd) === microUsd;

  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO budget_reservations
       (project_id, tenant_id, reservation_key, reserved_micro_usd, status, created_at)
     SELECT pr.id, pr.tenant_id, ?, ?, 'open', ?
       FROM projects pr
      WHERE pr.id = ? AND pr.tenant_id IS NOT NULL
        AND ? <= (
          SELECT MIN(p.limit_cents * ${MICRO_PER_CENT} - (
                   SELECT COALESCE(SUM(e.cost_micro_usd), 0) FROM meter_events e
                    WHERE e.project_id = pr.id AND e.billable = 1 AND e.platform_fault = 0
                      AND (p.cost_class = 'all' OR e.category != 'serving_compute'))
                 - (SELECT COALESCE(SUM(h.reserved_micro_usd), 0) FROM budget_reservations h
                     WHERE h.project_id = pr.id AND h.status = 'open'))
            FROM budget_policies p
           WHERE p.scope_type = 'project' AND p.scope_id = pr.id AND p.period = 'total'
             AND p.enabled = 1 AND p.cost_class IN ('variable', 'all')
             AND p.on_limit IN ('pause', 'require_approval'))`,
  ).bind(reservationKey, microUsd, now(), projectId, microUsd).run();
  if (Number(res.meta?.changes ?? 0) === 1) return true;

  // A concurrent exact retry may have inserted between our read and write.
  const raced = await find(env, projectId, reservationKey);
  return !!raced && raced.status === 'open' && Number(raced.reserved_micro_usd) === microUsd;
}

/**
 * Settle a hold: `null` cancels it, a number must exactly fit the reservation.
 * The migration's trigger meters the open -> settled transition exactly once.
 */
export async function settleBudget(
  env: Env,
  projectId: string,
  key: string,
  actualMicroUsd: number | null,
): Promise<void> {
  const reservationKey = cleanKey(key);
  const current = await find(env, projectId, reservationKey);
  if (!current || current.status !== 'open') return;

  if (actualMicroUsd === null) {
    await env.DB.prepare(
      `UPDATE budget_reservations SET status = 'cancelled', settled_at = ?
        WHERE project_id = ? AND reservation_key = ? AND status = 'open'`,
    ).bind(now(), projectId, reservationKey).run();
    return;
  }

  if (
    !Number.isSafeInteger(actualMicroUsd)
    || actualMicroUsd < 0
    || actualMicroUsd > current.reserved_micro_usd
  ) throw new RangeError('invalid_settlement');

  await env.DB.prepare(
    `UPDATE budget_reservations SET status = 'settled', settled_micro_usd = ?, settled_at = ?
      WHERE project_id = ? AND reservation_key = ? AND status = 'open'`,
  ).bind(actualMicroUsd, now(), projectId, reservationKey).run();
}

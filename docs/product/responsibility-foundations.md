# Responsibility foundations

These worker-only foundations record evidence for responsibility decisions. They do not create a
parallel operating model, expose new public APIs, activate autonomous operation, or enable real
billing. Existing read routes stay read-only.

## Integrated paths

- **Assessment evidence** (`captureAssessment`, `assessmentHistory`): assessments are immutable,
  timestamped snapshots. A capture runs only after an explicit successful manual admin watchmen run
  for the requested project that actually ran checks. Assessment reads and schedules never capture.
  History reads return the newest 20 snapshots.
- **Retry interventions** (`recordIntervention`): an actual manual requeue — moving an in-progress
  ticket back to approved — records one `retry` row for that ticket's project. Repeated no-op status
  updates do not duplicate it. `handoff` and `unblock` remain internal primitives; lists return the
  newest 50 rows.
- **Readiness signals** (`readSignals`): after live-release evidence is already recorded, the
  website assessment may replace registry-derived monitoring and recovery findings with exact-release
  readiness receipts. Authority, acceptance, measurement and operator findings are unchanged.
  `recordSignal` is internal and writes atomically only for the current ready, non-placeholder,
  mirrored primary production deploy.

## Internal-only primitives

- **Objectives** record owner-scoped multi-project outcomes (1–50 projects) and append-only
  measurements. Deleting any participating project hides the whole objective rather than leaking a
  partial one. Lists are capped at 100 and use the newest measurement.
- **Budget reservations** are a fail-closed project-total budget-hold primitive only. They consider
  enabled hard `pause` and `require_approval` policies whose cost class is `variable` or `all`; only `all` also counts
  serving spend. Each new hold checks existing holds and billable non-platform-fault spend against every applicable cap. Other spending paths do not yet reserve funds.
  Holds require a project tenant, positive safe-integer amounts and nonempty keys up to 120 chars.
  Exact open retries are idempotent. Settlement is exactly-once, never clamps, rejects invalid or
  over-reserved amounts while leaving the hold open, and writes a `build_compute` meter event through
  the reservation trigger. This is accounting groundwork, not active billing or enforcement.
- **Mandates** are owner-authored immutable draft versions using compare-and-swap expected versions.
  Revoking an existing draft is terminal; there is no active status or activation path.

## Readiness thresholds

Monitoring requires current successful `availability` and `alert` receipts for the exact release;
combined freshness starts at the older receipt. Recovery requires a current successful `restore`
receipt. A failed latest receipt is `failed`; a missing or future-dated receipt is `unknown`;
receipts older than 24 hours for monitoring or 30 days for recovery are `stale`.

## Migration order

Apply the real migrations in filename order. The foundation chain is:

1. `0069_evidenceHistory.sql`
2. `0070_interventions.sql`
3. `0071_objectives.sql`
4. `0072_reservations.sql`
5. `0073_readinessSignals.sql`
6. `0074_mandates.sql`

They depend on the existing projects, users, tickets, sites, deploy and budget/meter schema and add
no routes or scheduled work.

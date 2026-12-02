---
phase: quick-261202-rvs
plan: 01
subsystem: database
tags: [pg, postgres, neon, retry, resilience, jest]

# Dependency graph
requires:
  - phase: quick-260831-e0z
    provides: isTransientConnectionError + withConnectionRetry (maxRetries=2, [300,800]ms) applied at runInTransaction's pool.connect(), findBusinessByWebhookId, listAllBusinessIds
provides:
  - "withConnectionRetry defaults raised to maxRetries=4 / [300, 800, 1500, 3000]ms (~5.6s total across 5 attempts), automatically applied at all three existing call sites with zero caller changes"
  - "Test coverage proving the production default (no-override-args) code path, closing a gap where no test previously exercised the function's own defaults"
affects: [database, db-resilience, neon-cold-start]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Default-value-only parameter changes documented via jest.spyOn(global, setTimeout) mock-implementation pattern (mirrors tests/db-keepalive-poller.test.ts's setInterval default-assertion test) to assert production defaults without waiting out real delays"

key-files:
  created: []
  modified:
    - src/database/db.ts
    - tests/db-connection-retry.test.ts

key-decisions:
  - "Raised withConnectionRetry's own default parameters (maxRetries=4, retryDelaysMs=[300,800,1500,3000]) rather than changing any call site, since all three existing callers invoke it with no override args"
  - "New rationale comment placed directly above withConnectionRetry (not merged into the existing isTransientConnectionError comment block) to keep the two incidents (original 260831-e0z vs this 2026-12-02 recurrence) separately documented"

patterns-established:
  - "jest.spyOn(global, 'setTimeout').mockImplementation(...) that invokes the callback synchronously and returns a dummy handle, used to assert a function's default retry/backoff schedule without real wall-clock delay"

requirements-completed: []

coverage:
  - id: D1
    description: "withConnectionRetry's default retry budget raised from maxRetries=2/[300,800]ms to maxRetries=4/[300,800,1500,3000]ms, with a rationale comment explaining the 2026-12-02 incident recurrence"
    verification:
      - kind: unit
        ref: "tests/db-connection-retry.test.ts#uses the new production defaults (maxRetries=4, backoff [300, 800, 1500, 3000]ms) when called with no override args, retrying 5 total attempts before giving up"
        status: pass
      - kind: unit
        ref: "tests/db-connection-retry.test.ts#resolves on the first call with zero delay when fn always resolves, even using production defaults"
        status: pass
    human_judgment: false
  - id: D2
    description: "Non-transient errors still bypass the retry loop entirely with zero added delay (unchanged behavior)"
    verification:
      - kind: unit
        ref: "tests/db-connection-retry.test.ts#rejects immediately with a non-transient error, never retrying (fn called exactly 1 time)"
        status: pass
    human_judgment: false

duration: 10min
completed: 2026-12-02
status: complete
---

# Phase quick-261202-rvs: Increase DB Connection Retry Resilience Summary

**Raised withConnectionRetry's default retry budget from maxRetries=2/[300,800]ms (~1.1s) to maxRetries=4/[300,800,1500,3000]ms (~5.6s) to give Neon's free-tier compute cold-start resume window more headroom, with new jest.spyOn-based tests proving the exact new defaults.**

## Performance

- **Duration:** 10 min
- **Started:** 2026-12-02T (see git commit timestamps)
- **Completed:** 2026-12-02T
- **Tasks:** 2
- **Files modified:** 2

## Accomplishments
- `withConnectionRetry` in `src/database/db.ts` now defaults to `maxRetries=4` and `retryDelaysMs=[300, 800, 1500, 3000]` (5 total attempts, ~5.6s added delay), up from `maxRetries=2`/`[300, 800]` (~1.1s)
- New rationale comment above the function documents the 2026-12-02 recurrence of the 260831-e0z Neon cold-start incident and why the new numbers were chosen, without touching the existing `isTransientConnectionError` comment block
- All three existing call sites (`findBusinessByWebhookId`, `listAllBusinessIds` in `src/database/queries.ts`, and `runInTransaction`'s own `pool.connect()` call in `db.ts`) automatically pick up the new, larger retry budget with zero edits to `queries.ts`
- `tests/db-connection-retry.test.ts` gained 2 new tests (now 13 total in the file) that call `withConnectionRetry(fn)` with no override args and assert the exact new default attempt count (5) and backoff sequence (`[300, 800, 1500, 3000]`ms), plus confirm the happy path is unaffected

## Task Commits

Each task was committed atomically:

1. **Task 1: Raise withConnectionRetry's default retry budget + rationale comment** - `9c5b107` (fix)
2. **Task 2: Assert the new default retry budget in tests/db-connection-retry.test.ts** - `b6830cc` (test)

**Plan metadata:** pending (orchestrator handles final docs commit)

## Files Created/Modified
- `src/database/db.ts` - `withConnectionRetry`'s default params changed to `maxRetries=4`/`retryDelaysMs=[300,800,1500,3000]`; new rationale comment added above the function
- `tests/db-connection-retry.test.ts` - 2 new tests asserting the production defaults (no-override-args code path), using a `jest.spyOn(global, 'setTimeout')` mock to avoid real delay

## Decisions Made
- Changed only `withConnectionRetry`'s own default parameter values (not call sites) since all three callers invoke it with no overrides — this automatically raises the retry budget everywhere with a single, minimal diff
- Kept the new rationale comment separate from the existing `isTransientConnectionError` comment block to preserve a clean incident history (260831-e0z original vs 261202-rvs recurrence)

## Deviations from Plan

None - plan executed exactly as written. `isTransientConnectionError`, `runInTransaction`'s client-release logic, and the `Pool` constructor configs (`connectionTimeoutMillis`, `statement_timeout`, `query_timeout`, `idle_in_transaction_session_timeout`) were left completely unchanged, as required.

## Issues Encountered
None.

## User Setup Required
None - no external service configuration required.

## Next Phase Readiness
- No blockers. This is a self-contained resilience tuning change; no downstream phase depends on it.
- If the Neon cold-start incident recurs a third time despite this increase, consider a longer-term fix (e.g. a periodic keepalive ping, or explicitly warming the compute before the first webhook request) rather than a further retry-budget increase, since ~5.6s is already a meaningful fraction of a typical webhook response window.

---
*Phase: quick-261202-rvs*
*Completed: 2026-12-02*

## Self-Check: PASSED

- FOUND: src/database/db.ts
- FOUND: tests/db-connection-retry.test.ts
- FOUND: .planning/quick/261202-rvs-increase-db-connection-retry-resilience-/261202-rvs-SUMMARY.md
- FOUND commit: 9c5b107
- FOUND commit: b6830cc

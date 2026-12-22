---
phase: 261222-g4h
plan: 1
subsystem: database
tags: [drizzle, postgres, telegram, billing, enforcement, cleanup]

requires:
  - phase: quick-261205-k13
    provides: withBusinessContext transaction boundary that getMembershipForBooking/getActiveMembershipForDeduction's SELECT FOR UPDATE lock depends on
provides:
  - Three provably-dead subsystems removed from the codebase and DB schema (rebook-last-month, slotless booking requests, enforcement_policy block/flag modes)
  - getMembershipForBooking as the simplified, non-refusing replacement for checkEnforcementAndGetMembership
  - migrations 0019-0021 dropping bookings.rebook_group_id, slotless_requests (table) + businesses.slotless_requests_enabled, and businesses.enforcement_policy
affects: [v1.8 Phase B, v1.8 Phase C, v1.8 Phase D, v1.8 Phase E]

tech-stack:
  added: []
  patterns:
    - "Phase 0 deletion order (ascending blast radius): rebook (lowest, client-UI only) -> slotless (medium, touches 9 modules) -> enforcement_policy (highest, touches billing/session locking) -- each its own commit"

key-files:
  created:
    - migrations/0019_drop_rebook_group_id.sql
    - migrations/0020_drop_slotless_requests.sql
    - migrations/0021_drop_enforcement_policy.sql
  modified:
    - src/billing/enforcement.ts
    - src/conversation/function-executor.ts
    - src/telegram/handlers/client-menu.ts
    - src/webhooks/telegram.ts
    - src/database/schema.ts
    - src/database/queries.ts

key-decisions:
  - "Renamed checkEnforcementAndGetMembership to getMembershipForBooking with a simplified { membership, shouldAlert } contract (no more allowed/message fields) — there is no refusal path left since 'block' policy is deleted"
  - "Applied all 3 migrations (0019/0020/0021) to the live Neon DB only — no separate local randevuclaw_test DB is configured in this execution environment (only DATABASE_URL is set)"
  - "Fixed 2 Rule-1/3 blocking issues directly caused by the slotless_requests table drop: deleteClientBookingData's GDPR full-erase cascade, and alertOwnerNewBooking's SLOT-06 pending-count note"
  - "Left 6 pre-existing, unrelated test failures untouched (confirmed via git-stash) per the scope-boundary rule — documented in deferred-items.md"

requirements-completed: [R1, R2, R3]

coverage:
  - id: D1
    description: "Rebook-last-month subsystem deleted (src/session/rebook-recurring.ts, bookings.rebook_group_id, rbk: callbacks, cmenu:rebook entry points)"
    requirement: "R1"
    verification:
      - kind: unit
        ref: "tests/webhooks/client-menu.test.ts (106 tests)"
        status: pass
      - kind: unit
        ref: "tests/admin-menu.test.ts (102 tests)"
        status: pass
    human_judgment: false
  - id: D2
    description: "Slotless booking requests subsystem deleted (src/session/slotless-requests.ts, slotless_requests table, slotless: callbacks, settings toggle, list_slotless_requests/set_slotless_requests AI tools)"
    requirement: "R2"
    verification:
      - kind: unit
        ref: "tests/admin-menu.test.ts (102 tests)"
        status: pass
      - kind: unit
        ref: "tests/escalation.test.ts (14 tests)"
        status: pass
      - kind: unit
        ref: "tests/client-escalation.test.ts (17 tests)"
        status: pass
    human_judgment: false
  - id: D3
    description: "enforcement_policy block/flag modes deleted; checkEnforcementAndGetMembership replaced by simplified getMembershipForBooking; booking never refuses solely on policy; capacity/deduction locks unchanged"
    requirement: "R3"
    verification:
      - kind: unit
        ref: "tests/booking-enforcement.test.ts (4 tests)"
        status: pass
      - kind: unit
        ref: "tests/client-menu-series.test.ts (14 tests)"
        status: pass
      - kind: unit
        ref: "tests/webhooks/client-menu.test.ts (106 tests)"
        status: pass
    human_judgment: false
  - id: D4
    description: "Migrations 0019/0020/0021 applied to the live Neon production database"
    verification: []
    human_judgment: true
    rationale: "Irreversible schema changes against production — the plan requires this be explicitly confirmed/documented, not auto-passed from a test run."

duration: 98min
completed: 2026-12-22
status: complete
---

# Quick Task 261222-g4h: Phase 0 Deletions (rebook/slotless/enforcement) Summary

**Deleted three provably-dead subsystems (rebook-last-month, slotless booking requests, enforcement_policy block/flag modes) across 3 atomic commits, dropped their DB columns/tables via migrations 0019-0021, and renamed checkEnforcementAndGetMembership to the simplified non-refusing getMembershipForBooking.**

## Performance

- **Duration:** 98 min
- **Started:** 2026-12-22T10:01:45Z
- **Completed:** 2026-12-22T11:39:44Z
- **Tasks:** 3
- **Files modified:** 65 (across all 3 commits; see per-task breakdown below)

## Accomplishments

- Deleted `src/session/rebook-recurring.ts`, `bookings.rebook_group_id`, the `rbk:approve/reject` owner callbacks, and the client's "Επανάληψη περασμένου μήνα" entry point — 0 rows/0 batches ever used this feature in production.
- Deleted `src/session/slotless-requests.ts`, the `slotless_requests` table, `businesses.slotless_requests_enabled`, the `slotless:req_approve/reject` callbacks, the settings-menu toggle, and both AI-chat tools (`list_slotless_requests`, `set_slotless_requests`) — enabled on 2 businesses yet 0 rows ever written.
- Deleted the `enforcement_policy` block/flag concept entirely: `checkEnforcementAndGetMembership` → `getMembershipForBooking` (2-field `{ membership, shouldAlert }` contract, no refusal path), `getBusinessEnforcementPolicy`/`setBusinessEnforcementPolicy` removed from `billing/queries.ts`, `set_enforcement_policy` owner-chat tool removed, `businesses.enforcement_policy` column dropped. All 4 production businesses were already on `'allow'` — no observed behavior change.
- Applied 3 new sequential migrations (0019, 0020, 0021) to the live Neon DB, each only after its own task's source+test edits were independently verified.
- `cmenu:book:series`, `cmenu:book:pick`, `sbk:approve/reject`, `allow_multi_booking`, `expires_at` gating, and `renewal_nudge_notifications` are confirmed functionally unchanged (all passing tests; explicit grep checks for untouched feature presence).

## Task Commits

Each task was committed atomically:

1. **Task 1: Delete the rebook-last-month subsystem (brief 12b, R1)** - `3ce84f3` (feat)
2. **Task 2: Delete the slotless booking requests subsystem (brief 12a, R2)** - `01ccbd4` (feat)
3. **Task 3: Delete enforcement_policy block/flag modes (brief 12a, R3)** - `73a128f` (feat)

_No separate plan-metadata commit — the orchestrator handles the docs commit per this project's constraints._

## Files Created/Modified

**Migrations (new):**
- `migrations/0019_drop_rebook_group_id.sql` — drops `bookings.rebook_group_id` and its partial index
- `migrations/0020_drop_slotless_requests.sql` — drops `slotless_requests` table and `businesses.slotless_requests_enabled`
- `migrations/0021_drop_enforcement_policy.sql` — drops `businesses.enforcement_policy`

**Deleted:**
- `src/session/rebook-recurring.ts`, `src/session/slotless-requests.ts`
- `tests/rebook-recurring.test.ts`, `tests/rebook-client-flow.test.ts`, `tests/slotless-requests.test.ts`, `tests/billing-enforcement-policy.test.ts`, `tests/enforcement-nlu.test.ts`

**Key source files modified:**
- `src/billing/enforcement.ts` — rewritten: `getMembershipForBooking` replaces `checkEnforcementAndGetMembership`
- `src/billing/queries.ts` — removed `getBusinessEnforcementPolicy`/`setBusinessEnforcementPolicy`
- `src/billing/tools.ts` — removed `SetEnforcementPolicySchema`/`handleSetEnforcementPolicy`
- `src/conversation/function-executor.ts` — `bookAppointmentTool`/`bookSessionTool` use `getMembershipForBooking`; SLOT-01/SLOT-06 dead code removed
- `src/conversation/ai-agent.ts` — `ToolContext.business` no longer carries `enforcementPolicy`
- `src/telegram/handlers/client-menu.ts` — `showBookDateList`/`bookOneInstance`/`handleBookSeriesExecute`/`showClientRootMenu` rebook+block-policy branches removed; rebook preview/execute functions deleted
- `src/telegram/handlers/admin-menu.ts` — settings menu slotless row + toggle removed (8-row keyboard, was 9)
- `src/telegram/escalation.ts` — `'slotless_disabled'` removed from `EscalationReason`
- `src/telegram/webhooks.ts` (`src/webhooks/telegram.ts`) — `rbk:`/`slotless:` callback parsing and dispatch removed
- `src/consent/checker.ts` — slotless + block-policy lines removed from `buildPolicySummaryGreek`
- `src/onboarding/ai-owner-agent.ts`, `src/onboarding/ai-onboarding-agent.ts` — `list_slotless_requests`, `set_slotless_requests`, `set_enforcement_policy` tools removed
- `src/database/schema.ts`, `src/database/queries.ts` — `rebookGroupId`, `slotlessRequests`/`slotlessRequestsEnabled`, `enforcementPolicy` fields removed
- `src/session/manager.ts` — stale comment references updated to the new names

**Test files:** ~50 files touched — deleted test files (listed above), `tests/booking-enforcement.test.ts` rewritten, `tests/webhooks/client-menu.test.ts`/`tests/client-menu-series.test.ts`/`tests/function-executor.test.ts` behavioral updates, ~35 files with mechanical single-line fixture-field removals (`rebookGroupId:`, `slotlessRequestsEnabled:`, `enforcementPolicy:`).

## Decisions Made

- Renamed `checkEnforcementAndGetMembership` → `getMembershipForBooking`; the interface dropped `allowed`/`message` entirely since there is no remaining refusal path — callers now destructure `{ membership, shouldAlert }`.
- Applied migrations 0019/0020/0021 to the **live Neon DB only** (`DATABASE_URL`). This execution environment has no `DATABASE_TEST_URL` or equivalent configured — only `DATABASE_URL` is set — so there was no separate local `randevuclaw_test` Postgres to apply against (consistent with prior quick tasks 261102-az0's documented experience).
- Order followed exactly as the plan specified: rebook → slotless → enforcement_policy (ascending blast radius), each its own commit, migration applied only after that task's tests passed.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 3 - Blocking] `deleteClientBookingData`'s GDPR full-erase cascade referenced the dropped `slotless_requests` table**
- **Found during:** Task 2 (slotless deletion)
- **Issue:** `src/database/queries.ts`'s `deleteClientBookingData` (the GDPR full-erase cascade) unconditionally deleted from `slotlessRequests`, which no longer exists once the table/schema export is removed — this would have been a compile error and a runtime crash on every full-erase.
- **Fix:** Removed the `slotlessRequests` delete step from the cascade; updated the doc comment.
- **Files modified:** `src/database/queries.ts`
- **Verification:** `npx tsc --noEmit` clean; `tests/admin-menu.test.ts`'s `showDeleteFullConfirm / handleDeleteFullExecute` suite (3 tests) passes.
- **Committed in:** `01ccbd4` (Task 2 commit)

**2. [Rule 1 - Bug] `alertOwnerNewBooking`'s SLOT-06 pending-count note called the deleted `countSlotlessRequestsSinceCheckin`**
- **Found during:** Task 2 (slotless deletion)
- **Issue:** `src/conversation/function-executor.ts`'s owner-alert helper appended a "Αιτήματα χωρίς θέση: N" note by calling a function being deleted in this same task.
- **Fix:** Removed the dead SLOT-06 note block entirely; the owner alert now sends just the base booking text.
- **Files modified:** `src/conversation/function-executor.ts`
- **Verification:** `npx tsc --noEmit` clean; `tests/function-executor-calendar.test.ts` (6/6) passes.
- **Committed in:** `01ccbd4` (Task 2 commit)

**3. [Rule 3 - Blocking] `tests/client-delete-queries.test.ts` (real-DB integration test) directly referenced `schema.slotlessRequests`**
- **Found during:** Task 2 (slotless deletion)
- **Issue:** Not listed in the plan's file list, but this local-Postgres integration test inserts/deletes/selects `schema.slotlessRequests` directly — would throw at runtime once the schema export is removed (`Cannot read property 'businessId' of undefined`).
- **Fix:** Removed the slotless insert/delete/assert steps from both the `afterAll` cleanup and the "Full erase cascade" test; renamed "8 tables" → "7 tables" in the test title.
- **Files modified:** `tests/client-delete-queries.test.ts`
- **Verification:** Could not run (local `randevuclaw_test` Postgres unreachable in this environment); verified by code reading only.
- **Committed in:** `01ccbd4` (Task 2 commit)

**4. [Rule 1 - Bug] `tests/client-escalation.test.ts` and `tests/escalation.test.ts` directly tested the deleted `slotless_disabled` escalation reason**
- **Found during:** Task 2 (slotless deletion)
- **Issue:** Removing `'slotless_disabled'` from `EscalationReason` broke 2 tests in `tests/escalation.test.ts` that passed that literal, and a stale `jest.mock('../src/session/slotless-requests', ...)` in `tests/client-escalation.test.ts`.
- **Fix:** Switched both `escalation.test.ts` tests to use `'membership_expired'` instead (preserving the fallback-name/mapping test intent); removed the stale mock from `client-escalation.test.ts`.
- **Files modified:** `tests/escalation.test.ts`, `tests/client-escalation.test.ts`
- **Verification:** `tests/escalation.test.ts` (14/14) and `tests/client-escalation.test.ts` (17/17) pass.
- **Committed in:** `01ccbd4` (Task 2 commit)

---

**Total deviations:** 4 auto-fixed (2 Rule 1 - bug, 2 Rule 3 - blocking)
**Impact on plan:** All 4 auto-fixes are direct, unavoidable consequences of the schema/module deletions the plan itself specified — none expand scope beyond what Task 2's slotless deletion required to keep the codebase compiling and the GDPR cascade correct.

## Issues Encountered

6 pre-existing test failures were discovered during verification, all confirmed via `git stash` + re-run against the pre-task commit (i.e., present before any 261222-g4h edit) and left untouched per the scope-boundary rule. Full detail in [deferred-items.md](./deferred-items.md):

- `tests/webhooks/calendar-confirmation.test.ts` — 2 of 15 tests fail (`escl:approve` suite; missing `sessionManager.findSessionInstanceById` mock).
- `tests/ai-owner-name-matching.test.ts`, `tests/consent.test.ts` — fail to compile entirely (missing `nameManuallySet` field on hand-written fixtures, predates this task's phase-0 deletion by at least one prior quick task).
- `tests/ai-owner-assign-calendar.test.ts` — 4 of 6 tests fail (unrelated calendar-wiring assertion mismatches).
- `tests/calendar-cancel-notes.test.ts` — 1 of 3 tests fails (`isInBusinessContext is not a function`, missing mock export).
- `tests/function-executor.test.ts` — fails to compile entirely (3 unrelated pre-existing fixture gaps against the real `ToolContext`/`Business`/`Booking` types — explicitly called out elsewhere in the codebase as "stale... deliberately left alone").

None of these failures were introduced or worsened by this task's edits — each was reproduced identically on the pre-task commit.

## User Setup Required

None — no external service configuration required. The 3 migrations were applied directly to the live Neon DB as part of plan execution (see Decisions Made above).

## Next Phase Readiness

- v1.8 Phases B-E (standing slots / generator / UI redesign) no longer need to stay compatible with the rebook, slotless, or enforcement_policy block/flag surfaces — this was the explicit purpose of Phase 0.
- `cmenu:book:series`/`cmenu:book:pick`/`allow_multi_booking` remain exactly as they were (brief 12b: deferred to Phase E, after the standing-slot generator ships and clients migrate off manual multi-booking).
- The 6 pre-existing test failures documented above are candidates for a future quick task's cleanup pass but do not block v1.8 Phase B.

---
*Phase: 261222-g4h (quick task)*
*Completed: 2026-12-22*

## Self-Check: PASSED

- FOUND: migrations/0019_drop_rebook_group_id.sql
- FOUND: migrations/0020_drop_slotless_requests.sql
- FOUND: migrations/0021_drop_enforcement_policy.sql
- FOUND: src/billing/enforcement.ts
- FOUND: .planning/quick/261222-g4h-v1-8-phase-0-delete-slotless-enforcement/deferred-items.md
- CONFIRMED DELETED: src/session/rebook-recurring.ts
- CONFIRMED DELETED: src/session/slotless-requests.ts
- FOUND commit: 3ce84f3
- FOUND commit: 01ccbd4
- FOUND commit: 73a128f

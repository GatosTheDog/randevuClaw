---
phase: 261102-az0
plan: 1
subsystem: booking
tags: [telegram, greek-messages, drizzle, session-booking, membership-credits]

requires:
  - phase: 22-session-booking-approval-flow
    provides: bookSessionInstance, sbk:approve/reject owner approval flow, releaseSessionCapacity
  - phase: 18-client-menu
    provides: client-menu.ts dispatcher, showClientRootMenu, handleClientMenuCallback
provides:
  - "rebookGroupId column + 3 query helpers for batched-approval grouping"
  - "src/session/rebook-recurring.ts: weekly pattern derivation + availability/credit resolver"
  - "client-menu.ts: showRebookPreview / handleRebookExecute, wired into the client root menu"
  - "telegram.ts: approveSessionBooking/rejectSessionBooking shared helpers + rbk:approve/reject batched owner routing"
affects: [session-booking, owner-approval-flow, membership-billing]

tech-stack:
  added: []
  patterns:
    - "Shared-helper extraction for owner CAS/cascade/calendar/client-notify logic (approveSessionBooking/rejectSessionBooking), reused by both single-booking (sbk:) and batched-group (rbk:) owner approval paths"
    - "Server-side-only candidate recomputation on confirm (never trust callback_data for resolved state) — T-quick-02"

key-files:
  created:
    - migrations/0016_rebook_group_id.sql
    - src/session/rebook-recurring.ts
    - tests/rebook-recurring.test.ts
    - tests/rebook-client-flow.test.ts
  modified:
    - src/database/schema.ts
    - src/database/queries.ts
    - src/telegram/handlers/client-menu.ts
    - src/webhooks/telegram.ts
    - tests/webhooks/client-menu.test.ts

key-decisions:
  - "Applied migration 0016 to the live Neon DB only — local randevuclaw_test Postgres is unreachable in this execution environment (connection refused); documented as an environment gap, not silently skipped."
  - "bookOneInstance gained a 4th notifyOwner param (default true, all existing call sites unchanged) so handleRebookExecute can suppress the per-booking owner alert and send one aggregate message for the whole batch instead."
  - "approveSessionBooking/rejectSessionBooking are a pure extraction of the existing sbk: branch logic — message-sending stays the caller's job, which is what lets the new rbk: group path aggregate into one owner message instead of looping N sends."
  - "setRebookGroupIdForBookings is called unconditionally for every successful batch, including a 1-booking batch, so the owner-approval lookup always goes through the same rbk: group path."

requirements-completed: [R1, R2, R3, R4, R5, R6, R7, R8]

coverage:
  - id: D1
    description: "Client sees concrete resolved calendar dates (weekday abbrev + DD/MM + time) before confirming, with unavailable dates listed separately by reason (full / already_booked / after_membership_expiry / insufficient_credit)"
    requirement: "R1, R2, R3"
    verification:
      - kind: unit
        ref: "tests/rebook-recurring.test.ts#formatRebookDateLabel, #resolveRebookCandidates"
        status: pass
      - kind: unit
        ref: "tests/rebook-client-flow.test.ts#showRebookPreview"
        status: pass
    human_judgment: false
  - id: D2
    description: "Confirming never books more than the client's remaining finite membership credits allow; overflow is reported as insufficient_credit, not silently booked"
    requirement: "R4"
    verification:
      - kind: unit
        ref: "tests/rebook-recurring.test.ts#resolveRebookCandidates stops allocating to bookable once a finite membership budget is exhausted"
        status: pass
    human_judgment: false
  - id: D3
    description: "Regardless of batch size, the owner gets exactly ONE Telegram message with one Έγκριση/Απόρριψη button pair; tapping either resolves every booking in the batch"
    requirement: "R5"
    verification:
      - kind: unit
        ref: "tests/rebook-client-flow.test.ts#handleRebookExecute books every bookable candidate sequentially ... sends exactly ONE owner message"
        status: pass
      - kind: integration
        ref: "tests/webhooks/client-menu.test.ts#Suite H: rbk: batched rebook-group approval routing"
        status: pass
    human_judgment: false
  - id: D4
    description: "The pre-existing single-class sbk:approve/reject owner flow is behaviorally unchanged after the shared-helper extraction"
    requirement: "R5"
    verification:
      - kind: integration
        ref: "tests/webhooks/client-menu.test.ts (sbk: filter, 17 tests, all pre-existing)"
        status: pass
    human_judgment: false
  - id: D5
    description: "Live end-to-end Telegram UX (actual bot conversation, actual owner device tap) was not run — only unit/integration mocks"
    human_judgment: true
    rationale: "No live Telegram bot/device available in this execution environment; the 5 targeted jest filters plus tsc --noEmit are the full verification surface specified by the plan."

duration: 15min
completed: 2026-11-02
status: complete
---

# Quick Task 261102-az0: Rebook Last Month's Recurring Slots Summary

**Client-menu "Επανάληψη περασμένου μήνα" flow that derives last month's weekly booking pattern, matches it against this month's open sessions (capped by capacity/membership-expiry/credit budget), and routes owner approval through ONE batched rbk:approve/reject message regardless of batch size.**

## Performance

- **Duration:** ~15 min
- **Started:** 2026-11-02T08:17:10+02:00
- **Completed:** 2026-11-02T08:31:51+02:00
- **Tasks:** 5
- **Files modified:** 9 (4 created, 5 modified)

## Accomplishments

- New `bookings.rebook_group_id` column + 3 query helpers (`listConfirmedBookingsForClientInRange`, `findBookingsByRebookGroupId`, `setRebookGroupIdForBookings`) for batched-approval grouping, migration 0016 applied to the live Neon DB.
- New `src/session/rebook-recurring.ts`: `deriveWeeklyPattern`, `previousAthensMonthRange`, `resolveRebookCandidates` (priority-ordered already_booked > after_membership_expiry > full > insufficient_credit classification, earliest-first credit allocation), `formatRebookDateLabel`, `UNAVAILABLE_REASON_GREEK`.
- New client-menu entry point: `showRebookPreview` (concrete date-list preview with bookable/unavailable sections) and `handleRebookExecute` (sequential booking with `notifyOwner=false`, single batched owner alert, `setRebookGroupIdForBookings` on every batch including size-1).
- `bookOneInstance` now surfaces `bookingId` on success and accepts an optional `notifyOwner` flag (default `true`, zero change at any existing call site).
- `approveSessionBooking`/`rejectSessionBooking` extracted from the single-booking `sbk:` owner-approval branch into shared, message-free helpers, reused by both the existing `sbk:` branch and the new `rbk:approve/reject:<groupId>` batched-group branch.
- `parseCallbackData` recognizes `rbk:approve/reject:<rebookGroupId>`.

## Task Commits

1. **Task 1: Schema column, migration, and query layer** - `843190e` (feat)
2. **Task 2: Weekly pattern derivation + availability/credit resolver** - `6e82c70` (test, RED) + `77d4b4d` (feat, GREEN)
3. **Task 3: Client-facing rebook preview + execute flow** - `3735830` (test, RED) + `afd917d` (feat, GREEN)
4. **Task 4: Batched owner approval routing** - `e8bdc3b` (feat)
5. **Task 5: Test coverage for batched approve-all/reject-all** - `7c60073` (test)

_Task 2 and Task 3 are `tdd="true"`: each has a separate RED (failing test, confirmed by temporarily removing the not-yet-existing implementation file and running the suite) and GREEN (implementation) commit. Task 4 has no dedicated test task of its own per the plan's structure (Task 5 covers it) — implemented and verified against the pre-existing `sbk:` regression suite in one commit._

## Files Created/Modified

- `migrations/0016_rebook_group_id.sql` - adds `bookings.rebook_group_id` + partial index; applied to live Neon DB
- `src/database/schema.ts` - new nullable `rebookGroupId` column, audit-trail-only (no FK)
- `src/database/queries.ts` - `Booking.rebookGroupId`, `listConfirmedBookingsForClientInRange`, `findBookingsByRebookGroupId`, `setRebookGroupIdForBookings`
- `src/session/rebook-recurring.ts` - weekly pattern derivation + availability/credit resolver module
- `src/telegram/handlers/client-menu.ts` - `showRebookPreview`, `handleRebookExecute`, `bookOneInstance.notifyOwner`, root-menu entry point, dispatcher cases
- `src/webhooks/telegram.ts` - `approveSessionBooking`/`rejectSessionBooking` extraction, `rbk:` parsing + routing branch
- `tests/rebook-recurring.test.ts` - 14 tests for the resolver module
- `tests/rebook-client-flow.test.ts` - 8 tests for the client-menu preview/execute flow
- `tests/webhooks/client-menu.test.ts` - new Suite H (7 tests) for batched owner approval routing

## Decisions Made

- Migration 0016 applied to the live Neon DB only — the local `randevuclaw_test` Postgres instance used by some integration suites is unreachable (connection refused) in this execution environment. This matches the plan's own documented fallback (call out the gap in the SUMMARY rather than silently skip). Production correctness is unaffected since the live DB has the column.
- `approveSessionBooking`/`rejectSessionBooking` return `{ok, updated|currentStatus}` and never send any Telegram message themselves — message-sending stays the caller's responsibility, which is exactly what lets the `rbk:` group path send ONE aggregate message instead of looping N approve/reject confirmations.
- `setRebookGroupIdForBookings` is called unconditionally (including a 1-booking batch) so the owner-approval lookup always goes through the same `rbk:` group code path with no special-casing for batch size 1.

## Deviations from Plan

None - plan executed exactly as written.

## Issues Encountered

- Local `randevuclaw_test` Postgres (used by some integration suites, e.g. `tests/booking-queries.test.ts`) is unreachable in this execution environment (no local `psql`, connection refused on `localhost:5432`). The plan explicitly anticipated this possibility and instructed documenting the gap rather than treating it as a blocker — migration 0016 was applied successfully to the live Neon DB, which is what matters for production correctness.
- The file already contained a pre-existing `describe('Suite H: owner native-menu routed commands (quick 260729-s9c)', ...)` block. The plan's Task 5 instructed naming the new block "Suite H" as well; both blocks now share the "Suite H" substring, so Jest's `-t "Suite H"` filter runs tests from both (verified: all pass, 14 total). This is a cosmetic naming duplication only — no behavioral collision, and renaming would have deviated from the plan's explicit instruction.

## User Setup Required

None - no external service configuration required. Migration 0016 was already applied to the live Neon DB as part of Task 1.

## Next Phase Readiness

- The rebook flow is fully wired end-to-end: client menu entry point → preview → execute → batched owner approval → existing per-booking confirm/reject cascade (calendar sync, client notification, credit restore) — all reusing proven Phase 22/26 machinery.
- No blockers. The existing 261008-o7k (book N repeats) and 261008-p3x (pick specific dates) flows were not touched by this work, as required by the plan's scope boundary.
- Live end-to-end Telegram verification (real bot, real owner device tap) was not performed in this environment — see coverage item D5.

---
*Phase: 261102-az0*
*Completed: 2026-11-02*

## Self-Check: PASSED

All 9 created/modified files found on disk; all 7 task commit hashes (843190e, 6e82c70, 77d4b4d, 3735830, afd917d, e8bdc3b, 7c60073) found in git history.

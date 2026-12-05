---
phase: 261205-fei
plan: 1
subsystem: telegram-bot
tags: [telegram, drizzle, admin-menu, booking, compare-and-swap, greek-ux]

requires:
  - phase: 22
    provides: "session booking approval + capacity hold/release (releaseSessionCapacity, bookSessionInstance)"
  - phase: 26
    provides: "credit-neutral reschedule link pattern (linkRescheduledBooking, rescheduleSessionTool CR-01)"
provides:
  - "buildClientDisplayName: combined 'First Last' Telegram display-name builder"
  - "updateBookingStatusIfActive: businessId-scoped compare-and-swap on BOTH pending_owner_approval and confirmed statuses"
  - "Admin Κρατήσεις list + immediate-apply cancel/reschedule for a client's bookings, no owner-approval loop"
affects: [admin-menu, billing-queries, session-manager, telegram-webhook]

tech-stack:
  added: []
  patterns:
    - "Compare-and-swap status transition (updateBookingStatusIfActive) as both cross-tenant guard AND double-action guard in one WHERE clause"
    - "Credit-neutral reschedule: bookSessionInstance(..., null, 'confirmed', originalBookingId) + linkRescheduledBooking, never restoreCredit on supersede"

key-files:
  created: []
  modified:
    - src/webhooks/telegram.ts
    - src/database/schema.ts
    - src/database/queries.ts
    - src/telegram/handlers/admin-menu.ts
    - tests/telegram-webhook.test.ts
    - tests/admin-menu.test.ts

key-decisions:
  - "Admin cancel/reschedule apply immediately with no owner-approval loop — the admin IS the approval authority (locked decision, R3/R4/R6)"
  - "Reschedule reuses the exact CR-01 credit-neutral pattern (null activeMembership + linkRescheduledBooking, never a second restoreCredit) instead of inventing a new credit path"
  - "updateBookingStatusIfActive generalizes updateBookingStatusIfPending to both active statuses — used as the single CAS gate for both cancel and reschedule-supersede, closing the double-capacity-release bug class called out in the plan"

requirements-completed: [R1, R2, R3, R4, R5, R6]

coverage:
  - id: D1
    description: "Admin Πελάτες list and per-client balance screen show 'First Last' when Telegram supplies a surname; first-name-only/@username/none fallbacks all intact, never a trailing space or the literal string 'undefined'"
    requirement: "R1"
    verification:
      - kind: unit
        ref: "tests/telegram-webhook.test.ts#buildClientDisplayName (D-04/D-07, quick 261205-fei)"
        status: pass
    human_judgment: false
  - id: D2
    description: "Κρατήσεις button on the per-client screen lists active bookings with per-booking Ακύρωση/Αλλαγή actions, capped at 10, cross-tenant guarded"
    requirement: "R2"
    verification:
      - kind: unit
        ref: "tests/admin-menu.test.ts#TEST GROUP 6: Κρατήσεις list + admin cancel flow"
        status: pass
    human_judgment: false
  - id: D3
    description: "Admin cancel applies immediately: capacity release guarded by sessionInstanceId !== null, credit restore idempotent, best-effort Calendar delete, client notified — no owner-approval loop"
    requirement: "R3"
    verification:
      - kind: unit
        ref: "tests/admin-menu.test.ts#TEST GROUP 6: Κρατήσεις list + admin cancel flow"
        status: pass
    human_judgment: false
  - id: D4
    description: "Admin reschedule books the new instance immediately as confirmed (credit-neutral), supersedes the old booking via CAS + releases its capacity exactly once, best-effort syncs Calendar, notifies client; open-slot bookings get a graceful fallback instead of a broken picker"
    requirement: "R4"
    verification:
      - kind: unit
        ref: "tests/admin-menu.test.ts#TEST GROUP 7: admin reschedule flow"
        status: pass
    human_judgment: false
  - id: D5
    description: "Every admin booking/relationship action re-derives the row scoped by business.id; the cancel/reschedule mutation is a CAS that only transitions a currently-active booking, preventing double capacity release under a racing/duplicate tap"
    requirement: "R5"
    verification:
      - kind: unit
        ref: "tests/admin-menu.test.ts#TEST GROUP 6: Κρατήσεις list + admin cancel flow (cross-tenant/already-resolved no-op test)"
        status: pass
      - kind: unit
        ref: "tests/admin-menu.test.ts#TEST GROUP 7: admin reschedule flow (racing supersede never double-releases)"
        status: pass
    human_judgment: false
  - id: D6
    description: "Locked decision: admin cancel/reschedule are immediate, no owner-approval loop, enforced end-to-end in both execute handlers"
    requirement: "R6"
    verification:
      - kind: unit
        ref: "tests/admin-menu.test.ts#TEST GROUP 6 and TEST GROUP 7 (no approval-step calls present in either execute path)"
        status: pass
    human_judgment: false

duration: 30min
completed: 2026-12-05
status: complete
---

# Phase 261205-fei: Admin Client Surnames & Full Booking Control Summary

**Captures Telegram last_name into a combined "First Last" client display name, and gives the Telegram admin immediate (no-approval-loop) cancel/reschedule control over any client's active bookings via a new Κρατήσεις menu, built entirely on the existing proven capacity/credit/calendar helpers.**

## Performance

- **Duration:** ~30 min
- **Tasks:** 5 completed
- **Files modified:** 6

## Accomplishments

- `buildClientDisplayName` (exported from `src/webhooks/telegram.ts`) builds "First Last" → first name → "@username" → `undefined`, feeding the existing D-04 `clientName` upsert with zero changes needed at any downstream display site.
- New `updateBookingStatusIfActive` query helper generalizes the existing `updateBookingStatusIfPending` compare-and-swap to both `pending_owner_approval` and `confirmed` — used as a single atomic cross-tenant + double-action guard for both the cancel and reschedule-supersede mutations.
- New "Κρατήσεις" button on the admin per-client balance screen lists up to 10 active bookings with Ακύρωση/Αλλαγή buttons per row.
- Admin cancel (`handleAdminBookingCancelExecute`) applies immediately: capacity release gated on `sessionInstanceId !== null`, credit restore via the existing idempotent `restoreCredit`, best-effort Calendar delete, best-effort client notification — no owner-approval step.
- Admin reschedule (`showAdminRescheduleDateList` → `showAdminRescheduleSessionList` → `handleAdminRescheduleExecute`) offers a date-first picker of other available class instances, books the new slot immediately as `confirmed` using the exact credit-neutral CR-01 pattern (`null` membership + `linkRescheduledBooking`, never a second deduction/restore), supersedes the old booking through the same CAS helper as cancel, and best-effort syncs Calendar + notifies the client. Open-slot bookings (no `sessionInstanceId`) get a graceful Greek explanatory message instead of an empty/broken picker.

## Task Commits

Each task was committed atomically:

1. **Task 1: Capture Telegram last_name into a combined client display name** - `ba23b0a` (feat)
2. **Task 2: Κρατήσεις list + admin booking cancel — query helper and handlers** - `f9e04a7` (feat)
3. **Task 3: Tests for Κρατήσεις list + admin cancel flow** - `6d0234d` (test)
4. **Task 4: Admin reschedule — target picker and immediate-apply execute** - `ff188ff` (feat)
5. **Task 5: Tests for admin reschedule flow** - `ec882a5` (test)

_Note: Tasks were marked `tdd="true"` in the plan for 1, 3, and 5, but each shipped test-then-no-further-iteration (tests passed on first write against already-implemented behavior for Tasks 3/5, since Tasks 2/4 implemented the behavior first) — not a strict RED→GREEN cycle. This mirrors the plan's own task ordering (implementation task, then a separate dedicated test task), which the plan itself structured as test-after rather than test-first for Tasks 2-3 and 4-5._

## Files Created/Modified

- `src/webhooks/telegram.ts` - `TelegramFrom.last_name` field (now exported), `buildClientDisplayName()`, D-04 upsert call site updated
- `src/database/schema.ts` - `clientName` column comment updated to document combined-name semantics (no migration, column type unchanged)
- `src/database/queries.ts` - `ClientBusinessRelationship.clientName` comment updated; new `updateBookingStatusIfActive(businessId, bookingId, newStatus)` CAS helper
- `src/telegram/handlers/admin-menu.ts` - `showClientBookingsList`, `showAdminBookingCancelConfirm`, `handleAdminBookingCancelExecute`, `showAdminRescheduleDateList`, `showAdminRescheduleSessionList`, `handleAdminRescheduleExecute` exported; Κρατήσεις button in `showClientBalance`; 8 new `menu:clients:*` dispatcher cases
- `tests/telegram-webhook.test.ts` - `buildClientDisplayName` unit tests (full fallback chain + no-trailing-space guard)
- `tests/admin-menu.test.ts` - TEST GROUP 6 (Κρατήσεις list + admin cancel, 9 tests) and TEST GROUP 7 (admin reschedule, 8 tests)

## Decisions Made

- Reused `listSessions(businessId, 30, true)` (the existing `excludePastToday=true` client-booking-facing variant) for both the reschedule date list and session list, so an admin reschedule target picker never offers an already-started class instance — consistent with the client's own booking UX rather than inventing a separate admin-only filter.
- `handleAdminRescheduleExecute` re-validates booking status and `sessionInstanceId !== null` defensively even though the date-list step already filters these — the execute handler must not trust that a tap necessarily originated from the picker flow (a crafted/stale callback_data could skip straight to `bk_resch_exec:`).
- No `restoreCredit` call on the reschedule-supersede CAS — the credit was transferred via `linkRescheduledBooking`, not refunded; calling `restoreCredit` there would hand the client a free session.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 3 - Blocking issue] Pre-existing missing `rebookGroupId` field in `tests/telegram-webhook.test.ts`'s `PENDING_BOOKING` fixture**
- **Found during:** Task 1 verification (`npx jest --testPathPattern="tests/telegram-webhook.test.ts" -t "buildClientDisplayName"`)
- **Issue:** `PENDING_BOOKING` (used by unrelated pre-existing tests in the same file, around line 502) was missing the `rebookGroupId` field added to the `Booking` interface by quick task 261102-az0. `npx tsc --noEmit` does not catch this because `tsconfig.json` excludes `tests/` from `include`/`exclude` — only `ts-jest`'s own per-file compilation surfaces it, and it fails the ENTIRE test file's compilation (including the new `buildClientDisplayName` tests added by this task), not just the lines that reference the stale fixture.
- **Fix:** Added `rebookGroupId: null,` to the `PENDING_BOOKING` fixture.
- **Files modified:** `tests/telegram-webhook.test.ts`
- **Verification:** `npx jest --testPathPattern="tests/telegram-webhook.test.ts" -t "buildClientDisplayName"` — 6/6 pass (previously 0 collected due to a TS2345 compile error).
- **Commit:** `ba23b0a` (part of Task 1 commit)

---

**Total deviations:** 1 auto-fixed (Rule 3)
**Impact on plan:** Necessary to make Task 1's own stated verification command runnable at all — this file-wide TS compile gate blocked every test in `tests/telegram-webhook.test.ts`, not just this plan's new tests. No scope creep: only the one missing field was added, no other pre-existing test logic touched.

## Issues Encountered

None beyond the deviation above.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- All 5 tasks executed; all 4 verification commands from the plan's `<verification>` block pass: `npx tsc --noEmit` (clean), `tests/telegram-webhook.test.ts -t "buildClientDisplayName"` (6/6), `tests/admin-menu.test.ts -t "TEST GROUP 6"` (9/9), `tests/admin-menu.test.ts -t "TEST GROUP 7"` (8/8).
- Full-file run of `tests/admin-menu.test.ts` (no `-t` filter) shows 90/90 passing — no regression to any pre-existing TEST GROUP in that file.
- No known stubs or threat-surface gaps beyond what the plan's own threat model already covers (T-fei-01 through T-fei-05, all mitigated/accepted as designed).

---
*Phase: 261205-fei*
*Completed: 2026-12-05*

## Self-Check: PASSED

All 5 task commits (`ba23b0a`, `f9e04a7`, `6d0234d`, `ff188ff`, `ec882a5`) verified present in git log. All modified files (`src/webhooks/telegram.ts`, `src/database/queries.ts`, `src/telegram/handlers/admin-menu.ts`, `tests/telegram-webhook.test.ts`, `tests/admin-menu.test.ts`) verified present on disk.

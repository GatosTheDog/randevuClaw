---
phase: 261222-ewx
plan: 1
subsystem: booking
tags: [telegram, timezone, drizzle, jest]

# Dependency graph
requires:
  - phase: 29
    provides: "listSessions excludePastToday mechanism (session/manager.ts) used as the boundary-convention reference"
provides:
  - "isAthensDateTimeInPast timezone helper"
  - "listClientBookings excludePastToday parameter, wired at 3 user-facing list call sites"
  - "editTelegramMessageText Telegram client helper"
  - "showClientRootMenu edit-in-place navigation hop (client root menu only)"
affects: [client-menu, admin-menu, telegram-client]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "excludePastToday optional parameter (default false) added to a shared query function rather than narrowing it, to avoid changing behavior for out-of-scope callers"
    - "editMessageText error-swallowing limited to one exact Telegram description substring, rethrowing everything else"

key-files:
  created:
    - tests/list-client-bookings-time-filter.test.ts
  modified:
    - src/utils/timezone.ts
    - src/database/queries.ts
    - src/telegram/handlers/client-menu.ts
    - src/telegram/handlers/admin-menu.ts
    - src/telegram/client.ts
    - tests/timezone.test.ts
    - tests/admin-menu.test.ts
    - tests/webhooks/client-menu.test.ts
    - tests/telegram-client.test.ts

key-decisions:
  - "listClientBookings' excludePastToday defaults to false so session/rebook-recurring.ts and function-executor.ts's listClientBookingsTool stay byte-for-byte unchanged (both out of scope, one queued for deletion)"
  - "editTelegramMessageText swallows only the exact 'message is not modified' Telegram description substring; every other error still propagates"
  - "Only the client root menu's back-navigation hop was wired to editTelegramMessageText (deliberate minimal adoption) — broader menu migration is deferred to the Phase 0/E UI consolidation that also deletes cmenu:rebook/book:series/book:pick"

patterns-established:
  - "Pattern: when a shared query needs new time-aware filtering for only some call sites, add an optional trailing parameter defaulting to the old behavior instead of changing the query's default output"

requirements-completed: [R1, R2, R3, R4]

coverage:
  - id: D1
    description: "isAthensDateTimeInPast timezone helper added to timezone.ts, wrapping hoursUntilSession's existing <=0 boundary"
    requirement: "R1"
    verification:
      - kind: unit
        ref: "tests/timezone.test.ts#isAthensDateTimeInPast (261222-ewx Part 1)"
        status: pass
    human_judgment: false
  - id: D2
    description: "listClientBookings gains an optional excludePastToday parameter (default false, unchanged behavior for existing 2-arg callers) that drops rows whose Athens date+time has already passed"
    requirement: "R1"
    verification:
      - kind: unit
        ref: "tests/list-client-bookings-time-filter.test.ts#listClientBookings excludePastToday (261222-ewx Part 1)"
        status: pass
    human_judgment: false
  - id: D3
    description: "Client 'Οι κρατήσεις μου' list, client cancel list, and admin per-client Κρατήσεις list all pass excludePastToday=true so an already-started class on today's date no longer appears"
    requirement: "R2"
    verification:
      - kind: unit
        ref: "tests/webhooks/client-menu.test.ts#showClientBookings/showCancelBookingList passes excludePastToday=true to listClientBookings (261222-ewx Part 1)"
        status: pass
      - kind: unit
        ref: "tests/admin-menu.test.ts#showClientBookingsList passes excludePastToday=true to listClientBookings (261222-ewx Part 1)"
        status: pass
    human_judgment: false
  - id: D4
    description: "editTelegramMessageText helper added to the Telegram client, swallowing only Telegram's 'message is not modified' error and rethrowing every other error"
    requirement: "R3"
    verification:
      - kind: unit
        ref: "tests/telegram-client.test.ts#Test 19-22 (261222-ewx Part 2)"
        status: pass
    human_judgment: false
  - id: D5
    description: "showClientRootMenu edits the existing message in place when given a messageId (callback-tap navigation), falls back to sending a new message on /start or on edit failure; handleClientMenuCallback's 'root' case forwards its messageId"
    requirement: "R4"
    verification:
      - kind: unit
        ref: "tests/webhooks/client-menu.test.ts#showClientRootMenu: booking button label reflects bookingMode (D-03) / handleClientMenuCallback root case forwards messageId (261222-ewx Part 2)"
        status: pass
    human_judgment: false

# Metrics
duration: 14min
completed: 2026-12-22
status: complete
---

# Phase 261222-ewx: Time-aware list filters and edit-in-place root menu Summary

**listClientBookings gains an opt-in excludePastToday filter (wired at 3 user-facing list call sites) and the client root menu now edits its own message in place via a new editTelegramMessageText Telegram client helper.**

## Performance

- **Duration:** 14 min
- **Started:** 2026-12-22T11:02:00+02:00
- **Completed:** 2026-12-22T11:16:53+02:00
- **Tasks:** 4
- **Files modified:** 9 (1 new test file + 8 modified)

## Accomplishments
- Added `isAthensDateTimeInPast` to `src/utils/timezone.ts` — a thin boolean wrapper around the existing `hoursUntilSession`, with DST spring-forward coverage in both directions.
- Gave `listClientBookings` (src/database/queries.ts) a new optional `excludePastToday` parameter (default `false`, fully backward-compatible) and wired `true` at the 3 user-facing call sites: client "Οι κρατήσεις μου", client cancel list, and admin per-client Κρατήσεις list. `session/rebook-recurring.ts` and `function-executor.ts`'s `listClientBookingsTool` were not touched and keep their original 2-argument, unfiltered calls.
- Added `editTelegramMessageText` to `src/telegram/client.ts`, the counterpart to the existing `editTelegramMessageReplyMarkup`, swallowing only Telegram's "message is not modified" no-op error and rethrowing everything else.
- Wired `editTelegramMessageText` into exactly one navigation hop — `showClientRootMenu`'s callback-tap return path — proving edit-in-place end-to-end without touching any other menu (cmenu:rebook, book:series, book:pick, slotless subsystem, enforcement policy, or expires_at logic were all left untouched, per plan scope).

## Task Commits

Each task was committed atomically:

1. **Task 1: Add the Athens date-time-past helper to timezone.ts** - `f11633e` (feat)
2. **Task 2: Make listClientBookings time-aware and wire the 3 user-facing list call sites** - `6dfdfac` (feat)
3. **Task 3: Add editTelegramMessageText helper to the Telegram client** - `8b203cc` (feat)
4. **Task 4: Wire editTelegramMessageText into the client root-menu back-navigation hop** - `60d5947` (feat)

_Note: no plan metadata commit was made by this executor — the orchestrator handles the docs commit (SUMMARY.md/STATE.md/ROADMAP.md) separately per the quick-task execution contract._

## Files Created/Modified
- `src/utils/timezone.ts` - Added `isAthensDateTimeInPast` export
- `src/database/queries.ts` - `listClientBookings` gained `excludePastToday = false` 3rd param
- `src/telegram/handlers/client-menu.ts` - `showClientBookings`/`showCancelBookingList` pass `true`; `showClientRootMenu` edits in place given a `messageId`; dispatcher forwards `messageId`
- `src/telegram/handlers/admin-menu.ts` - `showClientBookingsList` passes `true`
- `src/telegram/client.ts` - Added `editTelegramMessageText`
- `tests/timezone.test.ts` - `isAthensDateTimeInPast` describe block (far future/past, same-day boundary, boundary equality, DST both directions)
- `tests/list-client-bookings-time-filter.test.ts` (new) - mocked-db unit tests for `excludePastToday`
- `tests/admin-menu.test.ts` - wiring assertion for `showClientBookingsList`
- `tests/webhooks/client-menu.test.ts` - wiring assertions for `showClientBookings`/`showCancelBookingList`; `showClientRootMenu` edit-in-place/fallback tests; dispatcher messageId-forwarding tests
- `tests/telegram-client.test.ts` - 4 new tests for `editTelegramMessageText` (Test 19-22)

## Decisions Made
- `listClientBookings`'s new parameter defaults to `false` and is additive, not a narrowing of the existing query, so the 2 out-of-scope callers (rebook-recurring.ts, function-executor.ts) are provably unaffected.
- `editTelegramMessageText`'s error-swallowing is scoped to a substring match against Telegram's own `description` field for exactly the "message is not modified" case — not a broad try/catch — so every other failure (deleted message, rate limit, network error) still surfaces.
- Only the client root menu's callback-tap return path was wired to the new edit-in-place helper; every other menu in the codebase still sends a fresh message, deliberately deferring broader migration to the later UI-consolidation phase that also deletes the cmenu:rebook/book:series/book:pick code this task was told not to touch.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug] Dispatcher-forwarding tests needed to assert on real side effects, not a same-module mocked function**
- **Found during:** Task 4 (tests/webhooks/client-menu.test.ts — "handleClientMenuCallback root case forwards messageId" describe block)
- **Issue:** The plan's literal test instructions asked for `expect(mockedShowClientRootMenu).toHaveBeenCalledWith(...)` after dispatching through `handleClientMenuCallback`. Because `handleClientMenuCallback` and `showClientRootMenu` live in the same compiled module, `handleClientMenuCallback`'s internal call to `showClientRootMenu` resolves to the real local function binding, not the jest-mocked exports-object property that the file-level `jest.mock(...)` factory replaces — so the mock is never invoked and the assertion failed with "Number of calls: 0". This is the same reason the pre-existing "dispatcher's 'cancel:confirm' case wires ... into showCancelConfirm" test in this same file verifies via real side effects (`findBookingByIdUnscoped`, `sendTelegramMessageWithKeyboard`) rather than a same-module mock call.
- **Fix:** Rewrote the two new dispatcher tests to assert on the REAL side effects produced by the (actually-executing) real `showClientRootMenu` body: `mockedEditTelegramMessageText` called with the forwarded `messageId` when present, and `mockedSendTelegramMessageWithKeyboard` called (with `editTelegramMessageText` NOT called) when `messageId` is absent — proving the forwarding behavior end-to-end without relying on same-module mock interception.
- **Files modified:** tests/webhooks/client-menu.test.ts
- **Verification:** Both new tests pass; confirmed via `npx jest --testPathPattern="tests/webhooks/client-menu.test.ts" -t "261222-ewx"`.
- **Committed in:** 60d5947 (Task 4 commit)

---

**Total deviations:** 1 auto-fixed (1 bug — test strategy correction, no production code behavior changed)
**Impact on plan:** The fix only changed how the dispatcher-forwarding behavior is proven in tests; the production code (showClientRootMenu signature, dispatcher forwarding line) matches the plan exactly. No scope creep.

## Issues Encountered
None beyond the deviation documented above.

## User Setup Required
None - no external service configuration required.

## Next Phase Readiness
- All 5 plan verification commands pass individually (tsc --noEmit clean; 4 targeted jest files/filters all green), run sequentially per the single-file-at-a-time constraint.
- session/manager.ts's listSessions and its existing excludePastToday callers were read-only confirmed correct and untouched.
- session/rebook-recurring.ts, function-executor.ts's listClientBookingsTool, the slotless subsystem, enforcement policy, and expires_at logic were not touched, so the separately queued deletion/change tasks for those remain unaffected by this work.
- editTelegramMessageText is now available for the larger UI-consolidation phase (Phase 0/E) to adopt more broadly when it deletes cmenu:rebook/book:series/book:pick.

---
*Phase: 261222-ewx*
*Completed: 2026-12-22*

## Self-Check: PASSED

All 10 created/modified source and test files confirmed present on disk, and all 4 task commit hashes (f11633e, 6dfdfac, 8b203cc, 60d5947) confirmed present in `git log --oneline --all`.

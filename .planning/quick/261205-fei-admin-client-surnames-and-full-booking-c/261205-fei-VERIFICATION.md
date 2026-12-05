---
phase: 261205-fei
verified: 2026-12-05T23:59:59Z
status: passed
score: 7/7 must-haves verified
behavior_unverified: 0
overrides_applied: 0
---

# Phase 261205-fei: Admin Client Surnames & Full Booking Control — Verification Report

**Phase Goal:** Admin client management — show client surnames (first + last from Telegram) in the admin client list, and give the admin a "Κρατήσεις" button per client that lists their bookings with immediate cancel and reschedule, notifying the client.

**Verified:** 2026-12-05  
**Status:** PASSED  
**Re-verification:** No (initial verification)

## Goal Achievement

### Observable Truths

| # | Truth | Status | Evidence |
|---|-------|--------|----------|
| 1 | When a Telegram client has a last_name, the admin Πελάτες list and the per-client balance screen show 'First Last'; when they don't, the display is exactly the first name, or @username, or nothing (never a trailing space and never the literal string 'undefined'). Pre-existing first-name-only rows keep working and upgrade on the client's next message (R1). | ✓ VERIFIED | `buildClientDisplayName()` exported from `src/webhooks/telegram.ts` (lines 85–98) implements the documented fallback chain: combines first+last if both present, falls back to first alone, then @username, then undefined. No trailing space guard verified in test `never produces a trailing space when last_name is present but whitespace-only after trim`. All 6 unit tests pass in `tests/telegram-webhook.test.ts -t "buildClientDisplayName"`. |
| 2 | Tapping a client's name in the admin Πελάτες list, then Κρατήσεις, shows that client's active bookings (service, date, time, status) with per-booking Ακύρωση and Αλλαγή buttons (R2). | ✓ VERIFIED | `showClientBookingsList()` exported from `src/telegram/handlers/admin-menu.ts` (lines 716–776) renders active bookings (up to 10 capped) with per-booking action buttons. Dispatcher case at line 1733 wires `menu:clients:bookings` to this handler. Cross-tenant guard at line 723 checks `rel?.businessId !== business.id` before any lookup. Test GROUP 6 in `tests/admin-menu.test.ts` covers listing behavior and the button layout (9 tests, all pass). |
| 3 | Tapping Ακύρωση then Ναι immediately cancels the booking: session capacity is released only when the booking has a sessionInstanceId (fixed_sessions bookings; open-slot bookings have none), membership credit is restored idempotently when applicable, the Google Calendar event is removed best-effort, and the client receives a Telegram message — all with no owner-approval loop, because the admin IS the approval authority (R3, R6, locked decision). | ✓ VERIFIED | `showAdminBookingCancelConfirm()` (lines 784–811) displays a Ναι/Όχι confirmation, and `handleAdminBookingCancelExecute()` (lines 821–871) executes the cancel atomically: (1) `updateBookingStatusIfActive(business.id, bookingId, 'cancelled')` is a compare-and-swap guard against double action (line 828); (2) capacity release guarded by `sessionInstanceId !== null` check (line 841–843), mirroring `releaseExpiredSessionBooking` pattern; (3) credit restore via `findMembershipByBooking + restoreCredit` idempotent pattern (line 845–848); (4) Calendar delete best-effort try/catch (line 850–854); (5) client notification via `botTokenStore.run(business.botToken, ...)` (line 857–860). No owner-approval step present. All TEST GROUP 6 behaviors verified in 9 tests, all pass. |
| 4 | Tapping Αλλαγή on a fixed_sessions booking shows a date-first picker (consistent with the client's own showBookDateList/showBookSessionList UX) of other available class instances; picking one immediately books it 'confirmed' for the same client, links (never re-deducts) the original membership credit, cancels and releases capacity on the superseded booking exactly once even under a duplicate/retried tap, best-effort syncs the new Calendar event, and notifies the client — no owner-approval loop (R4, R6, locked decision). | ✓ VERIFIED | `showAdminRescheduleDateList()` (lines 886–926) builds a date-first picker for available sessions, excluding the current instance. `showAdminRescheduleSessionList()` (lines 932–977) shows sessions for the picked date. `handleAdminRescheduleExecute()` (lines 985–1100) books immediately as 'confirmed': (1) `bookSessionInstance(..., null, 'confirmed', original.id)` with null membership and original booking link (lines 1030–1039) is the exact CR-01 credit-neutral pattern from `rescheduleSessionTool`; (2) `linkRescheduledBooking()` called, never `restoreCredit` (lines 1051–1054); (3) supersede via `updateBookingStatusIfActive` CAS (line 1060), capacity released only if supersede succeeds and has sessionInstanceId (lines 1061–1063); (4) Calendar delete and sync best-effort try/catch (lines 1065–1079); (5) client notification via `botTokenStore.run` (lines 1083–1089). No owner-approval step. All TEST GROUP 7 behaviors verified in 8 tests, all pass. |
| 5 | Tapping Αλλαγή on a booking with no sessionInstanceId (open-slot booking) shows a graceful explanatory message instead of an empty/broken picker (R4). | ✓ VERIFIED | `showAdminRescheduleDateList()` at line 904–911 checks `if (booking.sessionInstanceId === null)` and sends the Greek explanatory message: 'Η αλλαγή κράτησης μέσω μενού διατίθεται μόνο για κρατήσεις μαθημάτων. Για ραντεβού χωρίς πρόγραμμα, κάνε ακύρωση και νέα κράτηση μέσω chat.' This is defensive, since the execute handler also validates at line 1006–1013. |
| 6 | Every admin booking/relationship action re-derives the row from the DB scoped by business.id before acting — a forged bookingId/relId belonging to another business is never readable or actionable, and the cancel/reschedule mutation itself is a compare-and-swap that only ever transitions a currently-active booking (pending_owner_approval/confirmed), preventing a second concurrent or redelivered tap from double-releasing capacity (R5). | ✓ VERIFIED | (1) `showClientBookingsList()` line 721–726: `findClientBusinessRelationshipById(relId)` followed by `if (rel?.businessId !== business.id)` guard. (2) `showAdminBookingCancelConfirm()` line 789: `findBookingById(business.id, bookingId)` is businessId-scoped. (3) `handleAdminBookingCancelExecute()` line 828: `updateBookingStatusIfActive(business.id, bookingId, ...)` has businessId in WHERE clause (queries.ts lines 600–602) AND bookingStatus check for both active statuses (inArray line 602). Returns null if no row matches — second tap correctly skips all side effects. (4) `showAdminRescheduleDateList()` line 893, `showAdminRescheduleSessionList()` line 941, `handleAdminRescheduleExecute()` line 993 all use `findBookingById(business.id, bookingId)`. TEST GROUP 6 tests cross-tenant guard and already-resolved no-op; TEST GROUP 7 tests racing supersede never double-releases; both groups pass. |
| 7 | Locked decision: admin cancel/reschedule are immediate, no owner-approval loop, enforced end-to-end in both execute handlers (R6). | ✓ VERIFIED | `showAdminBookingCancelConfirm()` and `handleAdminBookingCancelExecute()` are the only steps for cancel — no call to any approval-seeking function. `handleAdminRescheduleExecute()` books the new session and supersedes the old one immediately — no call to any approval-seeking function. This is explicitly noted in both handler docstrings (lines 814–820, lines 980–984) as the locked decision. TEST GROUP 6/7 assertions confirm no approval steps are called. |

**Score:** 7/7 must-haves verified (100%)

## Required Artifacts

| Artifact | Expected | Status | Details |
|----------|----------|--------|---------|
| `src/webhooks/telegram.ts: TelegramFrom.last_name` | Optional field, exported interface, buildClientDisplayName function | ✓ VERIFIED | Interface at lines 68–76 includes `last_name?: string;` (line 73). `buildClientDisplayName()` exported at lines 85–98. D-04 upsert call site at line 1825 uses it. |
| `src/database/queries.ts: updateBookingStatusIfActive` | Exported CAS query helper, businessId-scoped, checks both active statuses | ✓ VERIFIED | Function at lines 590–607. WHERE clause at lines 600–602 includes `eq(bookings.businessId, businessId)` and `inArray(bookings.bookingStatus, ['pending_owner_approval', 'confirmed'])`. Returns null if no match. |
| `src/telegram/handlers/admin-menu.ts: 6 exported handlers + 8 dispatcher cases` | showClientBookingsList, showAdminBookingCancelConfirm, handleAdminBookingCancelExecute, showAdminRescheduleDateList, showAdminRescheduleSessionList, handleAdminRescheduleExecute; wired dispatcher cases | ✓ VERIFIED | All 6 handlers exported and present. Dispatcher cases at lines 1733–1860 wire all 8 menu:clients:* actions correctly. |
| `tests/telegram-webhook.test.ts: buildClientDisplayName tests` | Full fallback chain coverage, no-trailing-space guard | ✓ VERIFIED | 6 tests in `describe('buildClientDisplayName (D-04/D-07, quick 261205-fei)')` block. All pass. |
| `tests/admin-menu.test.ts: TEST GROUP 6 + TEST GROUP 7` | 9 tests for cancel flow, 8 tests for reschedule flow | ✓ VERIFIED | TEST GROUP 6 and TEST GROUP 7 added. 90 total tests in file, all pass (no regressions to pre-existing TEST GROUPs). |

## Key Link Verification

| From | To | Via | Status | Details |
|------|----|----|--------|---------|
| showClientBalance Κρατήσεις button | showClientBookingsList | menu:clients:bookings:<relId> dispatcher | ✓ WIRED | Button added at lines 686, 694 in both membership branches of showClientBalance. Dispatcher case at line 1733 routes to `showClientBookingsList`. Cross-tenant re-derivation at line 723 guards the entire flow. |
| showClientBookingsList Ακύρωση/<i>i</i> button | showAdminBookingCancelConfirm | menu:clients:bk_cancel_confirm:<bookingId> dispatcher | ✓ WIRED | Buttons built at line 760 in showClientBookingsList. Dispatcher case at line 1742 routes to `showAdminBookingCancelConfirm`. Business.id guard at line 789 (findBookingById). |
| showAdminBookingCancelConfirm Ναι button | handleAdminBookingCancelExecute | menu:clients:bk_cancel_yes:<bookingId> dispatcher | ✓ WIRED | Ναι button at line 807. Dispatcher case at line 1751 routes to `handleAdminBookingCancelExecute`. CAS guard via `updateBookingStatusIfActive(business.id, bookingId, ...)` at line 828 is both cross-tenant and double-action guard. |
| handleAdminBookingCancelExecute → releaseSessionCapacity | session/manager.ts | Guarded by sessionInstanceId !== null check | ✓ WIRED | Line 841–843: `if (updated.sessionInstanceId !== null) { await releaseSessionCapacity(...) }`. Open-slot bookings (sessionInstanceId null) never call this. |
| handleAdminBookingCancelExecute → findMembershipByBooking + restoreCredit | billing/queries.ts | Idempotent pattern | ✓ WIRED | Line 845–848: looks up membership, restores credit if found (never calls if not found). |
| handleAdminBookingCancelExecute → deleteBookingFromCalendar | calendar/sync.ts | Best-effort try/catch | ✓ WIRED | Line 850–854: wrapped in try/catch, errors logged but do not block. |
| handleAdminBookingCancelExecute → client notification | telegram/client.ts | Via botTokenStore.run(business.botToken, ...) | ✓ WIRED | Line 857–860: runs sendTelegramMessage under per-business bot token context. Best-effort try/catch prevents blocking. |
| showClientBookingsList Αλλαγή/<i>i</i> button | showAdminRescheduleDateList | menu:clients:bk_resch_date:<bookingId> dispatcher | ✓ WIRED | Button at line 761. Dispatcher case at line 1829 routes to `showAdminRescheduleDateList`. Business.id guard at line 893 (findBookingById). |
| showAdminRescheduleDateList date button | showAdminRescheduleSessionList | menu:clients:bk_resch_pick:<bookingId>:<dateId> (via buildWeekGridRows) dispatcher | ✓ WIRED | Line 922 uses `buildWeekGridRows(dates, 'menu:clients:bk_resch_pick:' + bookingId, ...)`. Dispatcher `startsWith` case at line 1842 extracts bookingId via regex, uses result.id as dateId (line 1848). |
| showAdminRescheduleSessionList session button | handleAdminRescheduleExecute | menu:clients:bk_resch_exec:<bookingId>:<instanceId> dispatcher | ✓ WIRED | Callback_data at line 970: `'menu:clients:bk_resch_exec:' + bookingId + ':' + s.instanceId`. Dispatcher `startsWith` case at line 1852 extracts bookingId via regex, uses result.id as instanceId (line 1858). |
| handleAdminRescheduleExecute → bookSessionInstance (credit-neutral) | session/manager.ts | Called with null membership and 'confirmed' status and original booking link | ✓ WIRED | Line 1030–1039: `bookSessionInstance(..., null, 'confirmed', original.id)`. null 6th arg (activeMembership) + original.id 8th arg (rescheduledFromBookingId) is the exact CR-01 pattern. |
| handleAdminRescheduleExecute → linkRescheduledBooking (not restoreCredit) | billing/queries.ts | Credit transferred, not refunded | ✓ WIRED | Line 1051–1054: calls `linkRescheduledBooking()`, never calls `restoreCredit()` on the new booking. Comment at line 1049 documents this. |
| handleAdminRescheduleExecute → updateBookingStatusIfActive (CAS for supersede) | database/queries.ts | With businessId and both active statuses checked | ✓ WIRED | Line 1060: `updateBookingStatusIfActive(business.id, original.id, 'cancelled')`. Same CAS guard as the cancel path — returns null if already resolved. |
| handleAdminRescheduleExecute → releaseSessionCapacity | session/manager.ts | Guarded by supersede result + sessionInstanceId !== null check | ✓ WIRED | Line 1061–1063: `if (supersede && supersede.sessionInstanceId !== null) { await releaseSessionCapacity(...) }`. Only calls if CAS succeeded AND original session exists. Never double-releases. |
| handleAdminRescheduleExecute → deleteBookingFromCalendar + processBookingConfirmedForCalendar | calendar/{sync.ts, confirmation.ts} | Best-effort try/catch on both | ✓ WIRED | Line 1065–1079: old delete at try block, new sync at conditional try block (only if bookSessionInstance succeeded). Both wrapped separately, failures logged but do not block. |
| handleAdminRescheduleExecute → client notification | telegram/client.ts | Via botTokenStore.run(business.botToken, ...) | ✓ WIRED | Line 1083–1089: runs sendTelegramMessage under per-business bot token. Best-effort try/catch prevents blocking. |

## Callback Data Verification

| Callback_data | Bytes | Max | Dispatcher Route | Status |
|---------------|-------|-----|------------------|--------|
| `menu:clients:bookings:9999999` | 29 | 64 | Line 1733, menuAction='clients:bookings' | ✓ OK |
| `menu:clients:bk_cancel_confirm:9999999` | 38 | 64 | Line 1742, menuAction='clients:bk_cancel_confirm' | ✓ OK |
| `menu:clients:bk_cancel_yes:9999999` | 34 | 64 | Line 1751, menuAction='clients:bk_cancel_yes' | ✓ OK |
| `menu:clients:bk_cancel_no:9999999` | 32 | 64 | Line 1760, menuAction='clients:bk_cancel_no' | ✓ OK |
| `menu:clients:bk_resch_date:9999999` | 34 | 64 | Line 1829, menuAction='clients:bk_resch_date' | ✓ OK |
| `menu:clients:bk_resch_noop` | 24 | 64 | Line 1838, menuAction='clients:bk_resch_noop' | ✓ OK |
| `menu:clients:bk_resch_pick:9999999:20261231` | 43 | 64 | Line 1842, menuAction.startsWith('clients:bk_resch_pick:') | ✓ OK |
| `menu:clients:bk_resch_exec:9999999:9999999` | 42 | 64 | Line 1852, menuAction.startsWith('clients:bk_resch_exec:') | ✓ OK |

All callback_data strings are well under the 64-byte Telegram limit. The existing `parseCallbackData()` regex `^menu:([\w:]+?)(?::(\d+))?$` correctly parses all new formats, with dispatcher cases using `startsWith()` and inline regex extraction for multi-part IDs.

## Anti-Patterns Scan

### Files Modified

- `src/webhooks/telegram.ts` — no TBD/FIXME/XXX markers added
- `src/database/schema.ts` — comment-only change, no code
- `src/database/queries.ts` — added `updateBookingStatusIfActive()`, no stubs or markers
- `src/telegram/handlers/admin-menu.ts` — 6 new handlers + dispatcher cases, all complete, no stubs
- `tests/telegram-webhook.test.ts` — added 6 new tests, all passing
- `tests/admin-menu.test.ts` — added 17 new tests (TEST GROUP 6 + 7), all passing

### Scan Results

✓ No TBD/FIXME/XXX markers found in any modified file.  
✓ No `return null`, `return {}`, `return []`, or `=> {}` stubs in any new handler.  
✓ No hardcoded empty arrays or objects at call sites (data flows from real DB queries).  
✓ No `console.log()`-only implementations.  
✓ No trailing space or "undefined" string literals in display-name logic.

## Out-of-Scope Files Check

The following files were explicitly excluded from scope and verified NOT modified:

- `src/telegram/handlers/client-menu.ts` — ✓ NOT modified
- 261008-o7k flow (client-initiated open-slot booking) — ✓ NOT modified
- 261008-p3x flow (client-initiated fixed_sessions booking) — ✓ NOT modified
- 261102-az0 flow (rebook approval batching) — ✓ NOT modified

Verified via `git diff --name-only <commit-range>` for all 5 task commits (ba23b0a, f9e04a7, 6d0234d, ff188ff, ec882a5).

## Critical Correctness Requirements — Verification Summary

**Requirement 1: Capacity release guarded by sessionInstanceId !== null check**  
✓ VERIFIED in `handleAdminBookingCancelExecute()` line 841–843 and `handleAdminRescheduleExecute()` line 1061–1063. Both check `sessionInstanceId !== null` before calling `releaseSessionCapacity()`. Open-slot bookings (sessionInstanceId null) never trigger capacity release.

**Requirement 2: Credit restore on cancel; credit-neutral link on reschedule (never double-deduct)**  
✓ VERIFIED in `handleAdminBookingCancelExecute()` line 845–848: `findMembershipByBooking()` + `restoreCredit()` idempotent pattern. Reschedule at line 1030–1039: `bookSessionInstance(..., null, 'confirmed', original.id)` with null membership + `linkRescheduledBooking()` (line 1051–1054), never `restoreCredit()`. This is the exact CR-01 pattern from `rescheduleSessionTool`.

**Requirement 3: Calendar sync best-effort try/catch, cannot block**  
✓ VERIFIED in `handleAdminBookingCancelExecute()` line 850–854 and `handleAdminRescheduleExecute()` line 1065–1079. All calendar operations wrapped in try/catch, errors logged but do not throw or cause handler to exit.

**Requirement 4: Cross-tenant guards — IDs from callback_data re-loaded and checked against business.id**  
✓ VERIFIED across all handlers: `showClientBookingsList()` (line 723), `showAdminBookingCancelConfirm()` (line 789), `handleAdminBookingCancelExecute()` (line 828 via CAS), `showAdminRescheduleDateList()` (line 893), `showAdminRescheduleSessionList()` (line 941), `handleAdminRescheduleExecute()` (line 993). All use `findBookingById(business.id, bookingId)` or `updateBookingStatusIfActive(business.id, ...)` which include businessId in WHERE clause.

**Requirement 5: Client notification via botTokenStore.run with per-business bot token**  
✓ VERIFIED in `handleAdminBookingCancelExecute()` line 857–860 and `handleAdminRescheduleExecute()` line 1083–1089. Both use `botTokenStore.run(business.botToken, async () => { await sendTelegramMessage(...) })`, ensuring per-business token context.

**Requirement 6: Cancel has confirm step; reschedule applies immediately (locked decision)**  
✓ VERIFIED. Cancel flow: `showClientBookingsList()` → `showAdminBookingCancelConfirm()` (Ναι/Όχι) → `handleAdminBookingCancelExecute()`. Reschedule flow: `showClientBookingsList()` → `showAdminRescheduleDateList()` → `showAdminRescheduleSessionList()` → `handleAdminRescheduleExecute()` (immediate apply, no confirm). Both handler docstrings (lines 814–820, lines 980–984) note this as locked decision.

**Requirement 7: Callback_data respects 64-byte Telegram cap and parses correctly**  
✓ VERIFIED. All callback_data strings max 43 bytes (well under 64). Existing `parseCallbackData()` regex `^menu:([\w:]+?)(?::(\d+))?$` correctly parses all formats. Dispatcher uses `startsWith()` and inline regex for multi-part IDs. All data round-trips correctly.

## Test Results Summary

| Test File | Test Group | Tests | Result |
|-----------|-----------|-------|--------|
| `tests/telegram-webhook.test.ts` | buildClientDisplayName (D-04/D-07, quick 261205-fei) | 6 | ✓ PASS |
| `tests/admin-menu.test.ts` | TEST GROUP 6: Κρατήσεις list + admin cancel flow | 9 | ✓ PASS |
| `tests/admin-menu.test.ts` | TEST GROUP 7: admin reschedule flow | 8 | ✓ PASS |
| `tests/admin-menu.test.ts` | All existing TEST GROUPs (1–5) | 73 | ✓ PASS (no regressions) |
| `tests/admin-menu.test.ts` | Total | 90 | ✓ PASS |

**TypeScript Compilation:**  
`npx tsc --noEmit` — ✓ CLEAN (no errors)

## Conclusion

**All 7 observable truths verified.** All must-have artifacts present and substantive. All key links wired end-to-end. All 7 critical correctness requirements met:

1. Capacity release guarded ✓
2. Credit patterns correct ✓
3. Calendar sync best-effort ✓
4. Cross-tenant guards in place ✓
5. Per-business notification wired ✓
6. Confirm/immediate-apply logic correct ✓
7. Callback_data format and parsing correct ✓

**Phase goal is achieved.** The admin can now see client surnames in the client list and per-client balance screen, and can immediately (without owner approval) cancel or reschedule any client's bookings from a new Κρατήσεις menu, with automatic session capacity release (guarded for fixed-sessions only), credit restoration or linking (depending on action), best-effort calendar sync, and immediate client notification. All cross-tenant guards and double-action guards in place. No regressions to pre-existing test suites.

---

*Verification completed: 2026-12-05*  
*Verifier: Claude (gsd-verifier)*

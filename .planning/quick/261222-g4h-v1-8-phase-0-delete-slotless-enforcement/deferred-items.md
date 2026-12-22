# Deferred Items — Quick Task 261222-g4h

Out-of-scope discoveries logged per the executor's scope-boundary rule (do not
fix issues not directly caused by this task's changes).

## Pre-existing test failures — tests/webhooks/calendar-confirmation.test.ts

`describe('escl:approve (owner-approved exception)')` — Test 7a and Test 7b
both fail on the pre-task HEAD (commit `3ce84f3`, before any 261222-g4h edits
were made), confirmed via `git stash` + re-run. Root cause (not investigated
further — out of scope): `findSessionInstanceById` is called from the
`escl:approve` dispatch branch in `src/webhooks/telegram.ts`, but
`jest.mock('../../src/session/manager')` auto-mocks the whole module with no
factory, so `findSessionInstanceById` resolves `undefined` by default in this
test file. The test's `beforeEach` only mocks `db.select` (a now-unused raw
join path), not `sessionManager.findSessionInstanceById` — so `session` is
undefined, the handler returns early with "Το μάθημα δεν βρέθηκε.", and the
assertions on `mBookSession`/`mSync`/client text fail.

Not fixed under this task: unrelated to the slotless/rebook/enforcement
deletions, and the scope-boundary rule explicitly excludes fixing failures in
unrelated test code paths. Flagging here for a future quick task or phase to
pick up (likely needs `sessionManager.findSessionInstanceById.mockResolvedValue(...)`
added to that describe block's `beforeEach`).

## Pre-existing TypeScript fixture failure — tests/ai-owner-name-matching.test.ts

The entire file fails ts-jest compilation on the pre-task HEAD (commit
`3ce84f3`, confirmed via `git stash` + re-run): every `AllTimeClient[]`
fixture literal (`AMBIGUOUS_CLIENTS`, `SINGLE_CLIENT`, etc.) is missing the
`nameManuallySet: boolean` field that `src/billing/queries.ts`'s
`AllTimeClient` interface requires (added by quick task 261205-i3x, before
this task). Not caused by or related to the 261222-g4h deletions — out of
scope per the scope-boundary rule. A future quick task should add
`nameManuallySet: false` to each fixture literal in this file.

This same pre-existing `nameManuallySet` fixture gap also breaks
`tests/consent.test.ts` (confirmed via the same `git stash` method) and is
likely widespread across any test file with hand-written `Booking`/
`ClientBusinessRelationship`/`AllTimeClient`-shaped object literals predating
quick task 261205-i3x. None of these are touched beyond the mechanical
`slotlessRequestsEnabled`/`enforcementPolicy`/`rebookGroupId` field removals
this task's plan explicitly required — fixing the broader `nameManuallySet`
gap project-wide is out of scope here.

## Other pre-existing failures spot-checked (all confirmed via `git stash`)

- `tests/ai-owner-assign-calendar.test.ts` — 4 of 6 tests fail identically on
  pre-task HEAD; unrelated calendar-wiring assertion mismatches.
- `tests/calendar-cancel-notes.test.ts` — 1 of 3 tests fails identically on
  pre-task HEAD (`TypeError: isInBusinessContext is not a function` inside
  `cascadeCancelSessionBookings`, a missing mock export unrelated to this
  task).

`tests/ai-owner-view-schedule-for-date.test.ts` and
`tests/function-executor-calendar.test.ts` pass cleanly after this task's
edits (4/4 and 6/6 respectively).

## Pre-existing TypeScript compile failure — tests/function-executor.test.ts

This entire file fails ts-jest compilation on the pre-task HEAD (confirmed
via `git stash` + re-run, commit `01ccbd4`), for 3 unrelated reasons, all
present before any 261222-g4h edits:
1. `ToolContext['business']` object literals (`BUSINESS`, `PHASE8_BUSINESS`)
   are missing `bookingMode`/`allowMultiBooking`/`cancellationCutoffEnabled`/
   `cancellationCutoffHours` (added by Phase 11/12, after this test file was
   last fully updated).
2. `queries.Business` object literal (`fullBusiness`) is missing the same
   fields plus 3 more.
3. `makeBooking()`'s return type has `sessionInstanceId?: number | null`
   (optional) which is not assignable to `Booking.sessionInstanceId: number
   | null` (required, no `undefined`).

This is the file explicitly called out as stale in
`tests/function-executor-calendar.test.ts`'s own header comment ("Factory
mocks only: tests/function-executor.test.ts is stale and is deliberately
left alone"). Task 3's required edits (removing `enforcementPolicy`,
renaming `checkEnforcementAndGetMembership` → `getMembershipForBooking`,
deleting the block/flag-policy tests) were still applied exactly as the plan
specified — they do not fix and do not worsen the 3 pre-existing failures
above, which require a separate fixture-modernization pass to resolve. Not
fixed under this task per the scope-boundary rule.

# Deferred Items — Quick Task 261222-ja4

Out-of-scope discoveries logged per the executor's scope-boundary rule.
This task's scope was narrowly the `nameManuallySet` fixture gap (FIX 1) and
the `escl:approve` session-manager mock gap (FIX 2). Everything below is a
pre-existing failure confirmed unrelated to those two fixes.

## Real-DB integration tests (require a live Postgres connection)

No fixture-shape change can fix these — they fail with connection errors
(`ECONNREFUSED` / AggregateError from `pg-pool`) because `DATABASE_URL` in
this environment has no reachable Postgres:

- `tests/client-delete-queries.test.ts` — 3 failing (`insertTestBusiness`)
- `tests/client-name-manual-override.test.ts` — 3 failing (same helper)
- `tests/session-cascade.test.ts` — 7 failing (same helper)
- `tests/session/session-approval.test.ts` — 5 failing (same helper)

These should be re-run in an environment with `CLIENT_DELETE_TEST_DATABASE_URL`
(or equivalent) pointed at a real test Postgres instance before being
considered part of any "green baseline."

## `tests/expiry-poller.test.ts` — different `Business` fixture gap

Fails ts-jest compilation, but the missing fields are NOT `nameManuallySet` —
the hand-written `Business` object literal (`OWNER_BUSINESS_1`) is missing
`bookingMode`, `allowMultiBooking`, `cancellationCutoffEnabled`,
`cancellationCutoffHours`, and 3 more fields added by Phase 11/12 work. This
is the same `Business`/`Booking` fixture-modernization gap already flagged
against `tests/function-executor.test.ts` in
`.planning/quick/261222-g4h-v1-8-phase-0-delete-slotless-enforcement/deferred-items.md`
— out of scope for this task's narrowly-defined `nameManuallySet` sweep.
Flagging here for a future quick task (likely: adopt
`tests/helpers/calendar-fixtures.ts`'s `makeBusiness()` factory in both
files instead of hand-rolling the literal).

## `tests/function-executor.test.ts` — confirmed still out of scope

Same pre-existing 3-part failure documented in the 261222-g4h deferred-items
(Business/Booking field gaps + `sessionInstanceId` optional/required
mismatch). Explicitly called out in `tests/function-executor-calendar.test.ts`'s
own header comment as "stale and deliberately left alone." Not touched.

## `tests/ai-owner-assign-calendar.test.ts`, `tests/calendar-cancel-notes.test.ts`

Already flagged pre-existing in the source deferred-items.md (unrelated
assertion mismatches / missing mock export, not fixture-shape compile
failures). Confirmed via grep: neither file contains any hand-written
`AllTimeClient`/`ClientBusinessRelationship` literal, so they are outside
this task's sweep scope. Not touched.

## Follow-up suggestion (not undertaken, per plan constraints)

A broader fixture consolidation — routing every hand-written
`AllTimeClient`/`Booking`/`ClientBusinessRelationship`/`Business` literal
across `tests/` through shared factories in `tests/helpers/calendar-fixtures.ts`
(and a new equivalent for `AllTimeClient`/`ClientBusinessRelationship`) —
would prevent this entire class of "interface grew, hand-rolled literal
didn't" failure going forward. Deliberately not undertaken here; this task
applied only minimal field additions to unblock the two named fixes plus the
sweep's compile failures.

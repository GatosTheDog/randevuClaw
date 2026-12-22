---
quick_id: 261222-ja4
slug: fix-pre-existing-test-fixture-failures-b
status: complete
tags: [tests, fixture-gap, phase-b-baseline]
key-files:
  modified:
    - tests/ai-owner-name-matching.test.ts
    - tests/consent.test.ts
    - tests/billing-payment-flow.test.ts
    - tests/consent-schema.test.ts
    - tests/ai-owner-confirmation-policy.test.ts
    - tests/webhooks/calendar-confirmation.test.ts
metrics:
  duration: ~45min
  completed: 2026-12-22
---

# Quick Task 261222-ja4: Fix pre-existing test fixture failures (Phase B baseline) Summary

Test-only repair of two named pre-existing failure classes (stale
`nameManuallySet` fixture literals, and an unmocked `findSessionInstanceById`
seam) documented in `.planning/quick/261222-g4h-.../deferred-items.md`, so
Phase B starts from a green baseline. No `src/` changes.

## FIX 1 — `nameManuallySet` fixture gap

Swept the whole `tests/` tree for hand-written `AllTimeClient` /
`ClientBusinessRelationship`-shaped object literals (grepped for
`clientBusinessRelationshipId:` and `consentGiven:` across every test file,
not just the two named in the task prompt) and ran each candidate file
individually under ts-jest (`npx jest --testPathPattern "<file>"`, one file
at a time per standing project memory). Found and fixed **5 files** (2 named
in the task + 3 discovered during the sweep), all missing
`nameManuallySet: boolean`:

| File | Literals fixed | Pass count after fix |
|---|---|---|
| `tests/ai-owner-name-matching.test.ts` | `SINGLE_CLIENT`, `AMBIGUOUS_CLIENTS` (2 entries) | 11/11 |
| `tests/consent.test.ts` | `mockRow` | 5/5 |
| `tests/billing-payment-flow.test.ts` | 2 inline `AllTimeClient[]` literals (3 entries total) | 19/19 |
| `tests/consent-schema.test.ts` | `mockRow` | 1/1 |
| `tests/ai-owner-confirmation-policy.test.ts` | 1 inline `AllTimeClient[]` literal | 9/9 |

All fixes added `nameManuallySet: false` (none of these tests exercise
manual-rename behavior, so the inert default was correct in every case per
the plan's guidance).

**Files swept but already correct (no changes needed)**, confirmed by
re-running the file under ts-jest: `tests/webhooks/telegram-webhook.onboarding.test.ts`,
`tests/webhooks/client-menu.test.ts`, `tests/escalation.test.ts`,
`tests/client-escalation.test.ts`, `tests/admin-menu.test.ts`,
`tests/admin-menu-rename.test.ts`, `tests/client-name-manual-override.test.ts`
(compiles fine — its 3 failures are a real-DB connectivity issue, see
Deferred Issues below), `tests/calendar-agenda-reminder-queries.test.ts`,
`tests/backfill-client-names.test.ts`, `tests/conversation-router.test.ts`.

Did **not** consolidate these literals onto `tests/helpers/calendar-fixtures.ts`
(which only covers `Business`/`Booking`/`Service`, not `AllTimeClient`/
`ClientBusinessRelationship`) — per the plan's explicit instruction, this was
a minimal field-addition fix. A shared-fixture consolidation is recorded as a
follow-up note in `261222-ja4-deferred-items.md`.

## FIX 2 — `escl:approve` session-manager mock gap

`tests/webhooks/calendar-confirmation.test.ts`'s
`escl:approve (owner-approved exception)` describe block's `beforeEach`
mocked `db.select` with a raw join-chain returning `[{ serviceId: 2 }]`, but
`src/webhooks/telegram.ts`'s escl:approve branch resolves the session via
`sessionManager.findSessionInstanceById(businessId, instanceId)` (a T-29-06
refactor) — a different seam entirely. Because
`jest.mock('../../src/session/manager')` auto-mocks with no factory,
`findSessionInstanceById` resolved `undefined` by default, so the handler hit
its "not found" early-return (`'Το μάθημα δεν βρέθηκε.'`), and Test 7a/7b
failed.

Read the handler's actual call path first (`src/webhooks/telegram.ts:1053`)
and the already-passing sibling describe block in
`tests/telegram-webhook.test.ts` (`escl:approve flow (T-29-06/WR-02)`, which
already correctly mocks `sessionManager.findSessionInstanceById`) before
writing the fix, per the plan's instruction not to guess the shape.

Fix: declared `const mFindSessionInstanceById = m(sessionManager.findSessionInstanceById);`
alongside the existing `mBookSession`, and replaced the stale `db.select`
chain mock in the `beforeEach` with
`mFindSessionInstanceById.mockResolvedValue({ serviceId: 2 } as any)` —
matching the sibling file's pattern exactly. All 15 tests in the file pass
(13 previously green + Test 7a + Test 7b), 0 regressions in the other
describe blocks.

## Full verification run (one file at a time, per standing project memory)

All 6 modified files pass individually after the fixes:

| File | Tests |
|---|---|
| `tests/ai-owner-name-matching.test.ts` | 11/11 passed |
| `tests/consent.test.ts` | 5/5 passed |
| `tests/billing-payment-flow.test.ts` | 19/19 passed |
| `tests/consent-schema.test.ts` | 1/1 passed |
| `tests/ai-owner-confirmation-policy.test.ts` | 9/9 passed |
| `tests/webhooks/calendar-confirmation.test.ts` | 15/15 passed |

`npx tsc --noEmit` — clean, no output (production code untouched and sound).

## Deviations from Plan

None — plan executed exactly as specified. The sweep surfaced 3 additional
files beyond the 2 named in the task prompt
(`tests/billing-payment-flow.test.ts`, `tests/consent-schema.test.ts`,
`tests/ai-owner-confirmation-policy.test.ts`); fixing those was explicitly
required by the task's "Sweep properly ... Fix every one you find" instruction,
not a deviation.

## Deferred Issues (out of scope, logged to `261222-ja4-deferred-items.md`)

Confirmed pre-existing and unrelated to this task's two fixes — not touched,
per the "test-only, minimal" scope and the constraint against unrelated
`src/` or architectural changes:

- **Real-DB integration tests requiring a live Postgres connection**
  (`insertTestBusiness` helper): `tests/client-delete-queries.test.ts` (3
  failing), `tests/client-name-manual-override.test.ts` (3 failing),
  `tests/session-cascade.test.ts` (7 failing),
  `tests/session/session-approval.test.ts` (5 failing). These fail with
  `ECONNREFUSED`/`AggregateError` from `pg-pool`, not a fixture-shape issue —
  no amount of literal-editing fixes a missing DB connection.
- **`tests/expiry-poller.test.ts`** — a *different* `Business` fixture gap
  (missing `bookingMode`/`allowMultiBooking`/`cancellationCutoffEnabled`/
  `cancellationCutoffHours` + 3 more fields from Phase 11/12 work), not the
  `nameManuallySet` gap this task targeted.
- **`tests/function-executor.test.ts`** — same Phase 11/12 `Business`/`Booking`
  gap, explicitly documented elsewhere as "stale and deliberately left
  alone." Confirmed still present, not touched.
- **`tests/ai-owner-assign-calendar.test.ts`, `tests/calendar-cancel-notes.test.ts`**
  — already-flagged pre-existing assertion/mock-export failures, confirmed
  via grep to contain no `AllTimeClient`/`ClientBusinessRelationship`
  literals (outside this task's sweep scope).

## Known Stubs

None — this task only edited test fixture literals and a test mock; no
production code, no new UI/data-flow surfaces introduced.

## Threat Flags

None — test-only changes, no new network endpoints, auth paths, file access
patterns, or schema changes.

## Self-Check: PASSED

All claimed files exist and claimed commits are present in `git log`
(verified below).

---
phase: quick-261205-hqn
plan: 01
subsystem: database
tags: [telegram, drizzle, backfill-script, ts-node]

# Dependency graph
requires:
  - phase: quick-261205-fei
    provides: buildClientDisplayName() name-combination helper and client_name schema column
provides:
  - "getChat() Telegram helper (src/telegram/client.ts)"
  - "updateClientRelationshipName() scoped DB query (src/database/queries.ts)"
  - "scripts/backfill-client-names.ts dry-run-by-default one-off backfill tool"
  - "npm run backfill-client-names script entry"
affects: [admin-client-list, google-calendar-event-titles, owner-notifications, membership-expiry-reminders]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Testable script core (exported runBackfill) + require.main-guarded main() — same shape as scripts/setup-google-calendar.ts"
    - "Per-business botTokenStore.run wrap around a per-client try/catch loop — one client's Telegram error never aborts the business's remaining clients"

key-files:
  created:
    - scripts/backfill-client-names.ts
    - tests/backfill-client-names.test.ts
  modified:
    - src/telegram/client.ts
    - src/database/queries.ts
    - package.json

key-decisions:
  - "getChat() routes through the existing callTelegramApi (not a new callTelegramApiDirect variant) since every caller already has a business row and botTokenStore context"
  - "updateClientRelationshipName scoped by (relId, businessId) WHERE clause, mirroring deleteClientBusinessRelationship's existing ownership-guard pattern"
  - "A falsy/blank newName and an unchanged newName are routed to the same no-op 'unchanged' branch — single guard satisfies both 'never overwrite with blank' and 'skip no-op writes'"

patterns-established:
  - "One-off maintenance scripts needing Telegram calls across multiple businesses wrap a business's whole client loop in one botTokenStore.run"

requirements-completed: [REQ-1, REQ-2, REQ-3]

coverage:
  - id: D1
    description: "getChat() Telegram helper added to src/telegram/client.ts, using the existing callTelegramApi (shared timeout/error/botTokenStore handling)"
    requirement: "REQ-1"
    verification:
      - kind: unit
        ref: "tests/telegram-client.test.ts (regression suite, 18/18 passing after addition)"
        status: pass
    human_judgment: false
  - id: D2
    description: "updateClientRelationshipName() scoped query added to src/database/queries.ts"
    requirement: "REQ-1"
    verification:
      - kind: unit
        ref: "tsc --noEmit clean; exercised indirectly via tests/backfill-client-names.test.ts apply-mode assertions"
        status: pass
    human_judgment: false
  - id: D3
    description: "scripts/backfill-client-names.ts dry-run-by-default backfill tool with runBackfill/BackfillResult/BackfillChange exports and package.json script entry"
    requirement: "REQ-2"
    verification:
      - kind: unit
        ref: "tests/backfill-client-names.test.ts (7 tests covering combine/fallback/unchanged/failure-isolation/dry-run/apply/no-botToken-skip)"
        status: pass
    human_judgment: false
  - id: D4
    description: "Manual production backfill run against the live 43 client rows (dry-run review, then --apply)"
    verification: []
    human_judgment: true
    rationale: "Explicitly deferred per execution constraints — orchestrator must review dry-run output before any --apply against production data; not automatable within this execution."

# Metrics
duration: 2min
completed: 2026-12-05
status: complete
---

# Phase quick-261205-hqn: Backfill Existing Client Surnames Summary

**One-off `npm run backfill-client-names` tool re-derives all 43 existing clients' full display names via Telegram's getChat API, reusing the live webhook's buildClientDisplayName() fallback chain, dry-run by default.**

## Performance

- **Duration:** ~2 min (commit-to-commit)
- **Started:** 2026-12-05T10:54:06Z
- **Completed:** 2026-12-05T10:55:46Z
- **Tasks:** 3
- **Files modified:** 5 (src/telegram/client.ts, src/database/queries.ts, scripts/backfill-client-names.ts, package.json, tests/backfill-client-names.test.ts)

## Accomplishments
- Added `getChat()` to `src/telegram/client.ts`, routed through the existing `callTelegramApi` so it inherits the same `botTokenStore` guard, `AbortSignal.timeout`, and ok/description error handling as every other Telegram call in the codebase.
- Added `updateClientRelationshipName(businessId, relId, clientName)` to `src/database/queries.ts`, scoped by both ids as a write-side cross-tenant guard.
- Built `scripts/backfill-client-names.ts`: dry-run by default, `--apply` to write; wraps each business's Telegram calls in one `botTokenStore.run`; per-client try/catch so a blocked bot / deleted account / rate limit never aborts the business's remaining clients; never overwrites `client_name` with a blank or unchanged value; never logs the bot token.
- Wired `npm run backfill-client-names` into `package.json`.
- Added `tests/backfill-client-names.test.ts` — 7 tests, Telegram and DB fully mocked, covering name combination, first-name-only fallback, no-overwrite-on-blank, per-client failure resilience, dry-run vs `--apply`, and the no-botToken business skip.

## Task Commits

Each task was committed atomically:

1. **Task 1: Add getChat() Telegram helper and updateClientRelationshipName() query** - `411e64a` (feat)
2. **Task 2: Build the dry-run-by-default backfill script** - `028d603` (feat)
3. **Task 3: Tests for the backfill script's core logic** - `05fd458` (test)

**Plan metadata:** pending (docs: complete plan — added by orchestrator)

## Files Created/Modified
- `src/telegram/client.ts` - Added `getChat(chatId)` calling `callTelegramApi('getChat', { chat_id })`
- `src/database/queries.ts` - Added `updateClientRelationshipName(businessId, relId, clientName)` scoped UPDATE
- `scripts/backfill-client-names.ts` - New dry-run-by-default backfill tool (`runBackfill`, `BackfillResult`, `BackfillChange`, `printReport`, `main`)
- `package.json` - Added `backfill-client-names` script entry
- `tests/backfill-client-names.test.ts` - 7 tests covering the script's core behavior, Telegram/DB fully mocked

## Decisions Made
- `getChat` deliberately does NOT get a direct-token (`callTelegramApiDirect`) variant — unlike `getMeBotInfo`/`registerBotWebhook`, every caller already has a business row and `botTokenStore` context available, so going through the shared `callTelegramApi` path avoids a second, divergent HTTP-call code path.
- `updateClientRelationshipName`'s WHERE clause scopes by both `relId` AND `businessId` — a `relId` belonging to a different business silently matches zero rows rather than throwing, mirroring the existing `deleteClientBusinessRelationship` pattern.
- The "never overwrite with blank" guard and the "skip no-op updates" guard are implemented as a single condition (`!newName || !newName.trim() || newName === client.clientName`) routed to the same `unchanged` counter — both requirements are satisfied by one branch.

## Deviations from Plan

None - plan executed exactly as written.

## Issues Encountered

None.

## User Setup Required

None - no external service configuration required. The manual production run (`npm run backfill-client-names` dry-run, then `-- --apply`) is explicitly deferred to the orchestrator per execution constraints — this execution only builds and tests the tool; it does not run the backfill against production data.

## Next Phase Readiness

- `scripts/backfill-client-names.ts` is built, type-checked, and fully tested — ready for the orchestrator to run the dry-run, review the printed changes, and then run `--apply` once satisfied.
- All three targeted verification commands pass individually: `npx tsc --noEmit`, `npx jest --testPathPattern="tests/telegram-client.test.ts"` (18/18, no regression), `npx jest --testPathPattern="tests/backfill-client-names.test.ts"` (7/7).

---
*Phase: quick-261205-hqn*
*Completed: 2026-12-05*

## Self-Check: PASSED

- FOUND: scripts/backfill-client-names.ts
- FOUND: tests/backfill-client-names.test.ts
- FOUND: .planning/quick/261205-hqn-backfill-existing-client-surnames-from-t/261205-hqn-SUMMARY.md
- FOUND: 411e64a
- FOUND: 028d603
- FOUND: 05fd458

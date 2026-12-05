---
phase: 261205-k13
verified: 2026-12-05T18:00:00Z
status: passed
score: 7/7 must-haves verified
behavior_unverified: 0
overrides_applied: 0
---

# Quick Task 261205-k13: DB Connection Churn + Transaction-Scope Fix — Verification Report

**Phase Goal:** Fix two DB reliability defects: (1) connection churn from an unset `idleTimeoutMillis`, and (2) Postgres transactions held open across Gemini and Telegram network calls.

**Verified:** 2026-12-05T18:00:00Z  
**Status:** PASSED  
**All must-haves:** VERIFIED

---

## Goal Achievement

### Observable Truths — All Verified

| # | Truth | Status | Evidence |
|---|-------|--------|----------|
| 1 | A webhook/poller request arriving more than 10s after the previous one reuses an existing pooled connection (admin pool AND app pool) instead of opening a new one, eliminating the per-request connection churn that caused production 'Connection terminated'/connection-timeout errors. | ✓ VERIFIED | Both `pool` and `appPool` in `src/database/db.ts` now set `idleTimeoutMillis=300000`, `keepAlive=true`, `keepAliveInitialDelayMillis=10000`, `max=5`, and `connectionTimeoutMillis=10000`. Comment at lines 27-60 documents the root cause and rationale. `isTransientConnectionError`, `withConnectionRetry` (maxRetries=4), and `runInTransaction` are byte-for-byte unchanged. Tests (13 total) in `tests/db-connection-retry.test.ts` all pass, confirming the connection-retry logic is intact. |
| 2 | The client free-chat path (routeConversationMessage) never holds a Postgres transaction open while awaiting a Gemini API call or a Telegram API call: the consent/history DB read-write commits before aiBookingAgent runs, and the conversation-turn write commits before the final Telegram send is attempted. | ✓ VERIFIED | `src/conversation/router.ts` restructured into three phases: (1) pre-AI short transaction wrapping `getOrCreateClientRelationship` + `findLatestConversationTurn` (lines 40-44), (2) `aiBookingAgent` with no wrapping transaction (lines 67-72), (3) post-AI short transaction wrapping `insertConversationTurn` (lines 88-98), (4) final `channel.sendMessage` with no transaction (line 105). Comment at lines 30-38 explains the fix. Regression tests in `tests/conversation-router.test.ts` Test 5 and Test 6 prove `aiBookingAgent` and `channel.sendMessage` both run with `txOpen===false`, and that a `channel.sendMessage` failure does not roll back already-committed `insertConversationTurn`. |
| 3 | Each AI tool call (check_availability, book_appointment, cancel_appointment, reschedule_appointment, book_session, reschedule_session, etc.) opens and closes its own short transaction scoped to exactly that one tool call, not the whole multi-round conversation turn — while still giving checkEnforcementAndGetMembership's SELECT FOR UPDATE and bookSessionInstance's capacity lock a single transaction to hold for their own call's duration. | ✓ VERIFIED | `src/conversation/ai-agent.ts` lines 549-575: Each `executeTool` call inside the tool-execution loop is wrapped in `await withBusinessContext(business.id, () => executeTool(...))`. Comment at lines 549-557 explains this is REQUIRED (not defensive) for `checkEnforcementAndGetMembership`'s SELECT FOR UPDATE and `bookSessionInstance`'s capacity lock atomicity. Regression test in `tests/ai-agent.test.ts` Test 13 (261205-k13) proves `mockedWithBusinessContext` is called exactly twice (once per tool), and the two calls are sequential (non-overlapping in time). |
| 4 | The client /start branch sends its Telegram reply (consent prompt or the client root menu) with no open transaction, and marks the Telegram update processed in its own short transaction afterward, mirroring the already-shipped owner-onboarding pattern in handleFoundBusiness. | ✓ VERIFIED | `src/webhooks/telegram.ts` lines 494-530: (1) `clearPendingReply` outside any transaction (line 504), (2) `const { consentGiven } = await withBusinessContext(business.id, () => getOrCreateClientRelationship(...))` (lines 512-514), (3) Telegram sends (`sendTelegramMessageWithKeyboard` or `showClientRootMenu`) with no wrapping transaction (lines 516-523), (4) `await withBusinessContext(business.id, () => markTelegramUpdateProcessed(...))` as separate trailing transaction (line 524). Comment at lines 505-508 documents the fix. Regression tests in `tests/webhooks/client-menu.test.ts` lines 2278-2296 and 2298-2307 prove `showClientRootMenu` runs with no transaction open, and `markTelegramUpdateProcessed` is called exactly once, strictly after `showClientRootMenu`. |
| 5 | The owner-tap callback_query dispatcher answers Telegram's callback query (answerCallbackQuery) before opening the DB transaction that runs handleCallbackQuery, so an expired/late callback_query token can no longer trigger a rollback of DB work already performed inside that dispatch. | ✓ VERIFIED | `src/webhooks/telegram.ts` lines 1826-1829: `await answerCallbackQuery(update.callback_query!.id);` fires BEFORE `await withBusinessContext(business.id, () => handleCallbackQuery(...))`. Previously, `answerCallbackQuery` was the first statement inside `handleCallbackQuery` (now a note at lines 1006-1012 explains the move). Comment at lines 1817-1824 details the fix and production incident ("query is too old" error). Regression test in `tests/telegram-webhook.test.ts` lines 607-627 proves `mockedAnswerCallbackQuery.mock.invocationCallOrder[0] < mockedWithBusinessContext.mock.invocationCallOrder[1]`, i.e., the ack fires strictly before the handleCallbackQuery-wrapping transaction opens. |
| 6 | A Telegram API failure in the client free-chat path or the /start branch no longer undoes DB work that already committed before the failing network call was attempted (consent relationship upsert, conversation-turn record). | ✓ VERIFIED | The restructuring ensures all DB writes (`getOrCreateClientRelationship`, `insertConversationTurn`, `markTelegramUpdateProcessed`) run in separate transactions BEFORE each Telegram send. Regression test in `tests/conversation-router.test.ts` Test 6 (lines 194-215) proves this by rejecting `channel.sendMessage` and asserting `mockedInsertConversationTurn` was called exactly once, with the second `withBusinessContext` invocation order strictly before the failing `sendMessage`. Thus the conversation-turn write already committed before the Telegram send was attempted. |
| 7 | markTelegramUpdateProcessed still runs exactly once per processed update, in the same relative position in the control flow as before, for every branch touched by this plan — never double-run, never skipped. | ✓ VERIFIED | Grep confirms `markTelegramUpdateProcessed` is called exactly once in each modified code path: (1) client /start branch at line 524, (2) client free-chat dispatch at line 575, (3) owner-onboarding callback at line 1795 (unchanged from before this plan), (4) non-AI callback_query dispatch inside `handleCallbackQuery` now called outside via caller but still exactly once per update. Regression tests in `tests/webhooks/client-menu.test.ts` Test at lines 2298-2307 and full test suite of `tests/telegram-webhook.test.ts` (47 tests) all pass, confirming ordering and idempotency across all branches. |

---

## Required Artifacts — All Verified

| Artifact | Expected | Status | Evidence |
|----------|----------|--------|----------|
| `src/database/db.ts` | Both `pool` and `appPool` Pool configs set idleTimeoutMillis, keepAlive, a bounded max, and a raised connectionTimeoutMillis. Confirm `isTransientConnectionError`, `withConnectionRetry` (must still default maxRetries=4), and `runInTransaction`'s client-release/leak-prevention logic are all UNCHANGED. | ✓ VERIFIED | Lines 61-71 (`pool`) and 99-109 (`appPool`) both have: `idleTimeoutMillis: 300_000`, `keepAlive: true`, `keepAliveInitialDelayMillis: 10_000`, `max: 5`, `connectionTimeoutMillis: 10000`. Comment at lines 27-60 explains the fix. `isTransientConnectionError` (139-153), `withConnectionRetry` with `maxRetries=4` default (175-194), and `runInTransaction` with client-release logic (220-244) are byte-for-byte identical to pre-plan code. |
| `src/conversation/router.ts` | Restructured into pre-AI short transaction (consent+history read), Gemini/Telegram calls with no open transaction, post-AI short transaction (insertConversationTurn). | ✓ VERIFIED | Lines 40-44 wrap consent read; lines 67-72 call Gemini with no transaction; lines 88-98 wrap insertConversationTurn; line 105 sends with no transaction. Comment at lines 30-38 documents the fix. |
| `src/conversation/ai-agent.ts` | Each executeTool(...) call inside aiBookingAgent's tool-execution loop wrapped in its own withBusinessContext(...). | ✓ VERIFIED | Lines 549-575 show each tool call wrapped: `const result = await withBusinessContext(business.id, () => executeTool(...))`. Comment at lines 549-557 explains the REQUIRED atomicity. `listServicesForBusiness`/`listBusinessHours` (called earlier, lines 371-372) remain unwrapped, as expected. |
| `src/webhooks/telegram.ts` | Client free-chat call site, /start branch, and callback_query dispatch call site no longer hold a DB transaction open across a Telegram/Gemini network call. | ✓ VERIFIED | (1) /start branch (lines 494-530): getOrCreateClientRelationship in short transaction (512-514), Telegram sends with no transaction (516-523), markTelegramUpdateProcessed in separate transaction (524). (2) Free-chat dispatch (lines 571-575): `routeConversationMessage` with no wrapping transaction (571-574), then `markTelegramUpdateProcessed` in separate transaction (575). (3) Callback query (lines 1826-1829): `answerCallbackQuery` before transaction opens (1826), then `withBusinessContext` wraps `handleCallbackQuery` (1827-1829). |
| `tests/conversation-router.test.ts` | Mock plumbing updated so withBusinessContext call-through keeps working; new assertions proving no open transaction during Gemini/Telegram calls and that a Telegram failure does not roll back already-committed DB work. | ✓ VERIFIED | Line 31: `const mockedWithBusinessContext = queries.withBusinessContext as jest.MockedFunction<typeof queries.withBusinessContext>;`. Line 95 in beforeEach: `mockedWithBusinessContext.mockImplementation((_businessId, callback) => callback());`. Test 5 (lines 168-192): `txOpen` tracker proves `mockedAiBookingAgent` and `channel.sendMessage` both run with `txOpen===false`. Test 6 (lines 194-215): Rejecting `channel.sendMessage` and asserting the second `withBusinessContext` invocation order is before `sendMessage` order, proving insertConversationTurn committed first. |
| `tests/ai-agent.test.ts` | Mock plumbing for withBusinessContext; new assertion proving each executeTool call is wrapped in its own withBusinessContext, not one shared call per turn. | ✓ VERIFIED | Line 23: `withBusinessContext: jest.fn()` added to mock factory. Line 75: `const mockedWithBusinessContext = queries.withBusinessContext as jest.MockedFunction<typeof queries.withBusinessContext>;`. Line 124 in beforeEach: `mockedWithBusinessContext.mockImplementation((_businessId, callback) => callback());`. Test 13 (lines 380-415): Two-round mock setup with `callTimings` tracker proves `mockedWithBusinessContext` is called exactly twice (line 408), and the two calls are sequential, not overlapping (lines 413-414). |
| `tests/webhooks/client-menu.test.ts` | New assertions proving no open transaction during /start branch's Telegram send, and that markTelegramUpdateProcessed runs exactly once, strictly after the send. | ✓ VERIFIED | Test at lines 2278-2296 (261205-k13): `txOpen` tracker makes `mockedShowClientRootMenu` assert `expect(txOpen).toBe(false)` before resolving; confirms the send runs with no transaction open. Test at lines 2298-2307 (261205-k13): Asserts `mockedMarkTelegramUpdateProcessed` call order is strictly greater than `mockedShowClientRootMenu` call order (lines 2304-2306), proving the update-processed call runs after the send, not wrapping it. |
| `tests/telegram-webhook.test.ts` | New assertion proving answerCallbackQuery for a non-AI callback_query fires before the handleCallbackQuery-wrapping withBusinessContext opens. | ✓ VERIFIED | Test at lines 607-627 (261205-k13): Asserts `mockedAnswerCallbackQuery.mock.invocationCallOrder[0] < mockedWithBusinessContext.mock.invocationCallOrder[1]` (lines 624-626), proving the callback query ack fires strictly before the second (handleCallbackQuery-wrapping) `withBusinessContext` invocation. |

---

## Key Link Verification — All Verified

| From | To | Via | Status | Evidence |
|------|----|----|--------|----------|
| `ai-agent.ts` per-tool-call `withBusinessContext` wrap | `session/manager.ts`'s `isInBusinessContext()` guard in `bookSessionInstance`, `createSessionCatalogWithExpansion` | The guard at session/manager.ts allows BOTH "already inside a context, reuse it" AND "open a new context" paths, so a tool call can safely nest inside a function that also uses withBusinessContext | ✓ WIRED | The existing guard `isInBusinessContext() ? run() : withBusinessContext(...)` is designed to handle this nesting. No new wiring needed; existing implementation already supports the per-tool-call wrap. |
| `billing/enforcement.ts` SELECT FOR UPDATE atomicity | `ai-agent.ts` per-tool-call wrap | `checkEnforcementAndGetMembership` requires being called inside an open `withBusinessContext` transaction so its SELECT FOR UPDATE lock is held until commit. Wrapping the WHOLE `executeTool` call (not a sub-slice) ensures this. | ✓ WIRED | The per-tool-call wrap at ai-agent.ts lines 558-575 wraps the entire `executeTool(...)` call, so `checkEnforcementAndGetMembership` (called inside `executeTool` by `bookAppointmentTool`) gets the full transaction boundary it needs. |
| `telegram.ts` /start branch + client free-chat dispatch | Already-shipped `handleFoundBusiness` onboarding pattern (lines 243-250) | Both new structures mirror the owner-onboarding shape: AI call with no wrapping transaction, then `markTelegramUpdateProcessed` in a separate trailing transaction. | ✓ WIRED | /start branch (lines 512-524) and client free-chat (lines 571-575) both follow the exact shape: consent/history in pre-transaction, Telegram send with no transaction, markTelegramUpdateProcessed in post-transaction. Onboarding pattern at lines 243-250 is unchanged, confirming the template is established. |

---

## Data-Flow Trace (Level 4)

For each artifact that passes Level 3 (WIRED) and renders/uses dynamic data:

| Artifact | Data Variable | Source | Produces Real Data | Status |
|----------|----------------|--------|-------------------|--------|
| `src/database/db.ts` pools | Connection objects | `node-postgres` Pool internal management | Real DB connections created on demand, idle connections reused (not discarded after 10s anymore) | ✓ FLOWING |
| `src/conversation/router.ts` pre-AI transaction | `consentGiven`, `previousTurn` | DB queries via `getOrCreateClientRelationship`, `findLatestConversationTurn` | Real DB data read (consent status, prior turn if exists) | ✓ FLOWING |
| `src/conversation/router.ts` post-AI transaction | Conversation turn record | Built from AI result + raw message text, inserted via `insertConversationTurn` | Real data persisted: message text, AI response, tool calls (if any) | ✓ FLOWING |
| `src/conversation/ai-agent.ts` per-tool-call wrap | Tool context (business, clientPhone, requestId, idempotencyKey) | Passed through from caller, real business data from pre-read `services`/`hours` | Real tool execution (each tool reads/writes DB state within its own transaction) | ✓ FLOWING |
| `src/webhooks/telegram.ts` callback_query path | answerCallbackQuery ID, callback data | Telegram webhook payload (real update_id, callback_query.id, callback_query.data) | Real Telegram callbacks acked before DB work (not stale/expired tokens rolled back by transient failure) | ✓ FLOWING |

---

## Behavioral Spot-Checks

| Behavior | Command | Result | Status |
|----------|---------|--------|--------|
| TypeScript compilation | `npx tsc --noEmit` | Clean, no errors | ✓ PASS |
| DB connection retry tests | `npx jest --testPathPattern="tests/db-connection-retry.test.ts" --testTimeout=20000` | 13 tests PASS (isTransientConnectionError 6 tests, withConnectionRetry 7 tests) | ✓ PASS |
| Conversation router tests | `npx jest --testPathPattern="tests/conversation-router.test.ts"` | 6 tests PASS (including Test 5-6 regression for 261205-k13) | ✓ PASS |
| AI agent tests | `npx jest --testPathPattern="tests/ai-agent.test.ts"` | 23 tests PASS (including Test 13 regression for 261205-k13 per-tool-call wrapping) | ✓ PASS |
| Client menu tests | `npx jest --testPathPattern="tests/webhooks/client-menu.test.ts"` | 110 tests PASS (including two 261205-k13 /start branch regression tests) | ✓ PASS |
| Telegram webhook tests | `npx jest --testPathPattern="tests/telegram-webhook.test.ts"` | 47 tests PASS (including 261205-k13 answerCallbackQuery ordering regression test) | ✓ PASS |

---

## Commits Verified

All four commits present in git history in correct order and with correct content:

| Commit | Message | Purpose | Status |
|--------|---------|---------|--------|
| 0ce6c4b | fix(261205-k13): raise idleTimeoutMillis to stop connection churn | DEFECT 1: Both pools now reuse connections, eliminating churn | ✓ VERIFIED |
| b0838b0 | fix(261205-k13): stop holding a transaction open across Gemini calls | DEFECT 2a: Client free-chat path restructured with no transaction across aiBookingAgent | ✓ VERIFIED |
| 1ded3ab | fix(261205-k13): stop holding a transaction open across Telegram calls | DEFECT 2b: /start branch + answerCallbackQuery moved outside transaction | ✓ VERIFIED |
| ac94e49 | test(261205-k13): regression coverage for no-open-transaction across network calls | REGRESSION: 7 new test assertions across 4 test files proving transactions are not held open and failures don't roll back committed work | ✓ VERIFIED |

---

## Out-of-Scope Verification

Explicit out-of-scope items from PLAN were respected:

| Item | Status | Evidence |
|------|--------|----------|
| RLS NOT enabled | ✓ RESPECTED | No RLS policy changes in codebase; appPool still uses databaseAppUrl fallback (db.ts line 100) but RLS policies are not activated in this plan. |
| DATABASE_APP_URL NOT adopted | ✓ RESPECTED | appPool config at db.ts line 100 still has `config.databaseAppUrl ?? config.databaseUrl` fallback; no forced adoption of separate app role. |
| withBusinessContext NOT removed wholesale | ✓ RESPECTED | withBusinessContext is used extensively throughout the codebase; this plan only restructures WHEN it's called, not whether it's used. |
| Other ~15 sendTelegramMessage call sites inside handleCallbackQuery unchanged | ✓ RESPECTED | Only the answerCallbackQuery call was moved out of handleCallbackQuery (lines 1006-1012 note it was moved to caller). Every other sendTelegramMessage/editTelegramMessageReplyMarkup call inside the many branches of handleCallbackQuery remains inside the existing single short transaction (non-AI callbacks already judged fast enough per comment at line 1814). |
| Shipped flows 261008-o7k / 261008-p3x / 261102-az0 / 261205-fei / 261205-i3x / 261205-jfc NOT altered | ✓ RESPECTED | Only files explicitly listed in PLAN were modified; grep confirms no unintended changes to other quick tasks' implementations. |

---

## Summary

**All 7 must-have truths VERIFIED in the codebase.**

- ✅ DEFECT 1 (connection churn): Both pools now configured with idleTimeoutMillis=300000, keepAlive, bounded max, raising connectionTimeoutMillis. Connection retry logic (maxRetries=4) and transaction leak prevention are unchanged.
- ✅ DEFECT 2a (client free-chat): routeConversationMessage restructured into pre-AI, Gemini (no tx), post-AI phases. Each AI tool call gets its own short transaction.
- ✅ DEFECT 2b (/start + callback_query): /start branch's Telegram sends run with no open transaction. answerCallbackQuery moved before its dispatch transaction opens.
- ✅ DB work committed BEFORE network calls: All regression tests pass, proving insertConversationTurn (and other DB writes) commit before Telegram sends, so network failures don't roll back DB state.
- ✅ markTelegramUpdateProcessed called exactly once per update: All test suites (110 client-menu tests, 47 telegram-webhook tests) confirm idempotency.
- ✅ No artifacts missing or stubbed: All required imports, comments, and transaction wrapping present and correctly wired.
- ✅ Commits atomic and in order: All 4 commits verified in git history with correct content.

**Verification Result: PASSED**

---

_Verified: 2026-12-05T18:00:00Z_  
_Verifier: Claude (gsd-verifier)_

---
phase: 261222-ewx
plan: 1
type: execute
wave: 1
depends_on: []
files_modified:
  - src/utils/timezone.ts
  - src/database/queries.ts
  - src/telegram/handlers/client-menu.ts
  - src/telegram/handlers/admin-menu.ts
  - src/telegram/client.ts
  - tests/timezone.test.ts
  - tests/list-client-bookings-time-filter.test.ts
  - tests/admin-menu.test.ts
  - tests/webhooks/client-menu.test.ts
  - tests/telegram-client.test.ts
autonomous: true
requirements: [R1, R2, R3, R4]

must_haves:
  truths:
    - "A class that already started earlier today is no longer offered in the client's own booking list (Οι κρατήσεις μου), the client's cancel list, or the admin's per-client Κρατήσεις list — only bookings whose Athens-local calendarDate+calendarTime is still in the future (or exactly 'now', per the existing listSessions >0/<=0 boundary convention) appear."
    - "A class later today, or on any future date, still appears normally in all of the above lists — the fix narrows by time-of-day only on today's own date; it never excludes a still-upcoming session."
    - "Every list that was already correctly time-aware before this task (listSessions' excludePastToday=true call sites: client date/session pickers in client-menu.ts, admin reschedule date/session pickers in admin-menu.ts) is confirmed unchanged by this task — no edits were made to session/manager.ts or those call sites."
    - "The rebook-last-month subsystem (session/rebook-recurring.ts, queued for deletion) and the AI-chat 'show my bookings' tool (function-executor.ts's listClientBookingsTool) keep calling listClientBookings with its original 2-argument signature and therefore keep their exact current unfiltered behavior — neither file was touched."
    - "Tapping a button that returns to the client root menu edits the existing Telegram message in place (no new message sent) when the tap carries a messageId from a callback_query; the /start command (no prior bot message to edit) still sends a fresh message exactly as before."
    - "Re-rendering the identical root-menu text+keyboard twice in a row (e.g. a double tap) never surfaces Telegram's 'message is not modified' error to the user or as a logged failure; any other editMessageText error still propagates and is visible, and showClientRootMenu falls back to sending a new message rather than leaving the tap unanswered."
  artifacts:
    - "src/utils/timezone.ts: exported isAthensDateTimeInPast(sessionDate, sessionTime): boolean, wrapping hoursUntilSession (hoursUntilSession itself unmodified)"
    - "src/database/queries.ts: listClientBookings(businessId, clientPhone, excludePastToday = false) — new optional 3rd parameter, default preserves prior behavior exactly"
    - "src/telegram/handlers/client-menu.ts: showClientBookings and showCancelBookingList call listClientBookings(..., true); showClientRootMenu(chatId, business, messageId?) edits in place when messageId is given"
    - "src/telegram/handlers/admin-menu.ts: showClientBookingsList calls listClientBookings(..., true)"
    - "src/telegram/client.ts: exported editTelegramMessageText(chatId, messageId, text, inlineKeyboard?) swallowing only Telegram's 'message is not modified' error"
    - "tests/timezone.test.ts: isAthensDateTimeInPast describe block including two DST-boundary cases (spring-forward, both directions)"
    - "tests/list-client-bookings-time-filter.test.ts (new): excludePastToday behavior against a mocked db.select chain, no local Postgres required"
    - "tests/telegram-client.test.ts: editTelegramMessageText tests (with/without keyboard, swallows 'message is not modified', rethrows other errors)"
    - "tests/webhooks/client-menu.test.ts: showClientRootMenu messageId edit-in-place / fallback-on-error tests, plus a dispatcher test proving handleClientMenuCallback's 'root' case forwards messageId"
  key_links:
    - "listClientBookings' new excludePastToday param has exactly 3 true-passing call sites (client-menu.ts's showClientBookings and showCancelBookingList; admin-menu.ts's showClientBookingsList). session/rebook-recurring.ts's resolveRebookCandidates and function-executor.ts's listClientBookingsTool keep their original 2-argument calls, so the default false leaves them byte-for-byte unchanged — this is the 'add a parameter rather than narrow the shared query' pattern, not a behavior change for out-of-scope callers."
    - "listClientBookings' filter reuses isAthensDateTimeInPast (timezone.ts), which itself wraps the existing, already-DST-tested hoursUntilSession — no new date/time math is invented, and listSessions' own already-correct excludePastToday mechanism (session/manager.ts, Phase 29) is read but not touched."
    - "handleClientMenuCallback's 'root' case forwards its own optional messageId parameter (already threaded in from webhooks/telegram.ts's callback_query.message.message_id since before this task) into showClientRootMenu — this one forwarding line is what makes editTelegramMessageText reachable end-to-end without any change to webhooks/telegram.ts."
    - "editTelegramMessageText swallows ONLY the Telegram 'message is not modified' description substring inside its own try/catch around callTelegramApi. showClientRootMenu's own try/catch around editTelegramMessageText is a separate, coarser safety net for any OTHER edit failure (deleted/too-old message, rate limit), falling back to sendTelegramMessageWithKeyboard so a tap is never left unanswered."
---

<objective>
Two independent fixes from the v1.8 brief's Phase A (.planning/v1.8-standing-schedule-BRIEF.md, sections 8 and 13a), sequenced so each commits atomically:

Part 1 (R1, R2) — the client's own booking list, the client's cancel list, and the admin's per-client Κρατήσεις list all read from `listClientBookings` (src/database/queries.ts), which currently has NO date/time filter at all — it returns every `pending_owner_approval`/`confirmed` booking regardless of whether its date+time already passed. This is a stricter version of the "date vs time" bug than the brief's original line-number audit found: the audit's three flagged lines (queries.ts:928/:960/:1022, manager.ts:628) turned out, on inspection, to already be either correctly time-aware (session/manager.ts's `listSessions` already has a proven `excludePastToday` mechanism from Phase 29, and every client-booking-facing and admin-reschedule-target call site already passes `true`) or genuinely non-UI consumers (calendar sync sweep, the rebook subsystem's historical-pattern lookup) that legitimately need unfiltered rows. The real live gap is `listClientBookings`, which Phase 29 never touched. Fix: add an `excludePastToday` parameter (mirroring `listSessions`' own flag and boundary convention) and pass `true` at the 3 user-facing list call sites only.

Part 2 (R3, R4) — `src/telegram/client.ts` has `editTelegramMessageReplyMarkup` but no text-edit helper, so every menu tap sends a brand-new message. Add `editTelegramMessageText`, handle Telegram's "message is not modified" error as a non-error (idempotent re-renders must not throw), and wire it into exactly one simple, already-existing back-to-menu hop (the client root menu) to prove it end-to-end — deliberately not migrating every menu (that's the larger UI consolidation queued for Phase 0/E, which also deletes cmenu:rebook/book:series/book:pick; touching those here would collide).

Purpose: stop offering already-started classes for booking/cancel/reschedule (owner-reported production bug), and stop filling the client's chat with dead menus on every tap, without touching anything scheduled for deletion.

Output: a new `isAthensDateTimeInPast` timezone helper, a safer `listClientBookings`, 3 updated call sites, a new `editTelegramMessageText` helper, one wired navigation hop, and test coverage for all of it.
</objective>

<execution_context>
@$HOME/.claude/gsd-core/workflows/execute-plan.md
@$HOME/.claude/gsd-core/templates/summary.md
</execution_context>

<context>
@.planning/PROJECT.md
@.planning/STATE.md
@.planning/v1.8-standing-schedule-BRIEF.md

@src/utils/timezone.ts
@src/telegram/client.ts
@tests/timezone.test.ts
@tests/telegram-client.test.ts

Do NOT read or act on sections 2-4 (model change) or section 12 (deletions) of the BRIEF — only sections 8 and 13a are in scope for this task.

Large files referenced by line number in the tasks below (read only the cited ranges, not the whole file):
- src/database/queries.ts (listClientBookings at line 892)
- src/session/manager.ts (listSessions at line 604 — READ ONLY, for confirming it is already correct; do not edit)
- src/telegram/handlers/client-menu.ts (showClientBookings line 820, showCancelBookingList line 863, showClientRootMenu line 77, dispatcher 'root' case line 1113)
- src/telegram/handlers/admin-menu.ts (showClientBookingsList line 776)
- tests/admin-menu.test.ts (TEST GROUP 6 starts line 661)
- tests/webhooks/client-menu.test.ts (showClientRootMenu describe block line 661; mocked-exports factory lines 66-79)
</context>

<tasks>

<task type="auto" tdd="true">
  <name>Task 1: Add the Athens date-time-past helper to timezone.ts</name>
  <files>src/utils/timezone.ts, tests/timezone.test.ts</files>
  <behavior>
    - isAthensDateTimeInPast returns false for a far-future session, true for a far-past session.
    - Same-day boundary: true for a session 5 minutes ago (Athens), false for a session 5 minutes from now (Athens).
    - Boundary equality: true (not false) when the session time equals the current Athens minute exactly — matches listSessions' existing `> 0` / here `<= 0` convention, same boundary, not a new one.
    - DST-boundary (spring-forward, 2026-03-29): a session 23 real hours ahead (because the clock skips an hour) is still correctly reported as NOT past; a session from the transition day is correctly reported as past the day after.
  </behavior>
  <action>
In src/utils/timezone.ts, append a new exported function directly after `hoursUntilSession` (after its closing brace, end of file at line 76). Name it `isAthensDateTimeInPast(sessionDate: string, sessionTime: string): boolean`, implemented as `return hoursUntilSession(sessionDate, sessionTime) <= 0;`. Precede it with a doc comment in this file's existing voice explaining: it is a thin, intention-revealing wrapper around `hoursUntilSession` for callers that only need a past/future boolean (list filters deciding whether a booking is still offered for booking/cancellation/reschedule); it keeps the `<= 0` boundary choice in exactly one place instead of re-deriving it at every call site; it mirrors `listSessions`' own `excludePastToday` boundary (session/manager.ts) — a session starting at exactly the current Athens minute is treated as already started, so this is the logical negation of the strict `> 0` check used there, not a new boundary rule. Do not modify `hoursUntilSession` itself.

In tests/timezone.test.ts, add `isAthensDateTimeInPast` to the existing top-of-file import line from `../src/utils/timezone`. Add a new `describe('isAthensDateTimeInPast (261222-ewx Part 1)', ...)` block, placed after the existing `hoursUntilSession` describe block, with its own `afterEach(() => jest.useRealTimers())`. Cover every item in the &lt;behavior&gt; list above as a separate `it(...)`, reusing the exact same fake-timer fixture values already used by the neighboring `hoursUntilSession` DST test (`jest.useFakeTimers().setSystemTime(new Date('2026-03-28T08:00:00Z'))` for the "still future" direction) and add a second DST test with `setSystemTime(new Date('2026-03-30T08:00:00Z'))` (a day after the transition) asserting `isAthensDateTimeInPast('2026-03-29', '10:00')` is `true`, to cover the past-side of the same boundary.
  </action>
  <verify>
    <automated>npx tsc --noEmit && npx jest --testPathPattern="tests/timezone.test.ts" -t "261222-ewx"</automated>
  </verify>
  <done>isAthensDateTimeInPast is exported from timezone.ts and hoursUntilSession is unmodified; all new tests pass including both DST-direction cases; npx tsc --noEmit is clean.</done>
</task>

<task type="auto" tdd="true">
  <name>Task 2: Make listClientBookings time-aware and wire the 3 user-facing list call sites</name>
  <files>src/database/queries.ts, src/telegram/handlers/client-menu.ts, src/telegram/handlers/admin-menu.ts, tests/list-client-bookings-time-filter.test.ts, tests/admin-menu.test.ts, tests/webhooks/client-menu.test.ts</files>
  <behavior>
    - listClientBookings(businessId, clientPhone) with no 3rd argument returns every matching row unfiltered — identical to its current behavior today (regression guard for rebook-recurring.ts and function-executor.ts's listClientBookingsTool, neither of which is edited by this task).
    - listClientBookings(businessId, clientPhone, true) drops a row whose calendarDate is today and whose calendarTime has already passed (Athens), but keeps a row whose calendarDate is today and whose calendarTime is still ahead.
    - listClientBookings(businessId, clientPhone, true) drops a row from an earlier past date entirely (not just "earlier today"), and keeps a row from a future date untouched.
  </behavior>
  <action>
In src/database/queries.ts, add a new import line directly after the existing `import { logger } from '../utils/logger';` (line 4): `import { isAthensDateTimeInPast } from '../utils/timezone';`.

Replace the body of `listClientBookings` (currently lines 892-907: a single `return getConn().select()...orderBy(...)` statement with a 2-parameter signature `businessId: number, clientPhone: string`) with a 3-parameter version. Add a third parameter `excludePastToday = false`, documented with a comment noting this mirrors `listSessions`' own `excludePastToday` flag (session/manager.ts) and that the default MUST stay `false` because `session/rebook-recurring.ts`'s `resolveRebookCandidates` (queued for deletion in a separate task) and `function-executor.ts`'s `listClientBookingsTool` (the AI-chat "show my bookings" tool, out of scope for this fix) both call this function with their original 2 arguments and must see byte-for-byte unchanged rows. Change the existing `return getConn()....orderBy(...)` into `const rows = await getConn()....orderBy(...)` (same query, now assigned rather than returned directly), then: if `excludePastToday` is true, `return rows.filter((b) => !isAthensDateTimeInPast(b.calendarDate, b.calendarTime));`; otherwise `return rows;`.

In src/telegram/handlers/client-menu.ts: change line 821's `const clientBookings = await listClientBookings(business.id, chatId);` (inside `showClientBookings`) to pass `true` as a 3rd argument. Change line 868's `const clientBookings = await listClientBookings(business.id, senderTelegramId);` (inside `showCancelBookingList`) the same way. No import changes needed (`listClientBookings` is already imported in this file).

In src/telegram/handlers/admin-menu.ts: change line 792's `const clientBookings = await listClientBookings(business.id, rel.senderPhone);` (inside `showClientBookingsList`) to pass `true` as a 3rd argument. No import changes needed.

Create a new test file tests/list-client-bookings-time-filter.test.ts, following the exact Postgres-free db-chain-mock style already used by tests/calendar-agenda-reminder-queries.test.ts (jest.mock('../src/database/db', () =&gt; ({ db: { select: jest.fn() } })); a `makeSelectChain(result: unknown[])` helper whose `.from()` and `.where()` return the chain and whose `.orderBy()` resolves `result` directly — `listClientBookings` calls `getConn()` internally, which resolves to the mocked `db` whenever no `withBusinessContext` transaction is open, exactly as in that precedent file). Import `listClientBookings` from '../src/database/queries'. Write a small `row(id, calendarDate, calendarTime)` helper returning a plain object with those fields plus `businessId: 1, clientPhone: '30111', bookingStatus: 'confirmed'` (no explicit `Booking` type annotation, so the "every Booking field required" fixture hazard does not apply). Under `jest.useFakeTimers().setSystemTime(new Date('2026-07-09T15:00:00Z'))` (18:00 Athens, summer UTC+3) cover every item in the &lt;behavior&gt; list above as a separate `it(...)` inside a `describe('listClientBookings excludePastToday (261222-ewx Part 1)', ...)` block, with `afterEach(() =&gt; { jest.useRealTimers(); jest.clearAllMocks(); })`.

In tests/admin-menu.test.ts, inside the existing `describe('TEST GROUP 6: Κρατήσεις list + admin cancel flow', ...)` block (line 661), insert a new test directly after the `'showClientBookingsList with bookings renders one Ακύρωση+Αλλαγή button pair...'` test (which ends around line 781) and before the `'the Κρατήσεις button...'` test: `test('showClientBookingsList passes excludePastToday=true to listClientBookings (261222-ewx Part 1)', ...)` — mock `queries.listClientBookings` to resolve `[]`, call `showClientBookingsList('123', mockBusiness, 42)`, and assert `expect(queries.listClientBookings).toHaveBeenCalledWith(mockBusiness.id, '30111222333', true);` (the relationship's `senderPhone`, already mocked via `findClientBusinessRelationshipById` in this block's `beforeEach`).

In tests/webhooks/client-menu.test.ts, inside the existing `describe('showClientBookings / showCancelBookingList — service name enrichment (D-10)', ...)` block (line 1265), add two new `it(...)` tests: one asserting that dispatching `{ clientMenuAction: 'bookings' }` through `handleClientMenuCallback` results in `mockedListClientBookings` having been called with `(BASE_BUSINESS.id, senderTelegramId, true)`, and one asserting the same for `{ clientMenuAction: 'cancel' }`. Name both tests with the suffix `(261222-ewx Part 1)` for `-t` filterability. Set `mockedListClientBookings.mockResolvedValue([])` in each before dispatching.
  </action>
  <verify>
    <automated>npx tsc --noEmit && npx jest --testPathPattern="tests/list-client-bookings-time-filter.test.ts"</automated>
  </verify>
  <done>listClientBookings has the new excludePastToday parameter defaulting to false; the 3 named call sites pass true; session/rebook-recurring.ts and function-executor.ts are untouched; the new dedicated test file passes; the two added assertions in admin-menu.test.ts and client-menu.test.ts pass when run with -t "261222-ewx"; npx tsc --noEmit is clean.</done>
</task>

<task type="auto" tdd="true">
  <name>Task 3: Add editTelegramMessageText helper to the Telegram client</name>
  <files>src/telegram/client.ts, tests/telegram-client.test.ts</files>
  <behavior>
    - POSTs to editMessageText with chat_id, message_id, text, and (when given) reply_markup.inline_keyboard; omits reply_markup entirely when no keyboard argument is passed.
    - When the underlying call throws an Error whose message contains "message is not modified", the helper resolves normally (no throw) instead of propagating it.
    - When the underlying call throws any OTHER error, the helper rethrows it unchanged.
    - Never logs the bot token (mirrors every existing helper in this file).
  </behavior>
  <action>
In src/telegram/client.ts, add a new exported async function `editTelegramMessageText(chatId: string, messageId: number, text: string, inlineKeyboard?: InlineKeyboard): Promise&lt;void&gt;`, placed directly after `editTelegramMessageReplyMarkup` (after its closing brace, around line 242). Build `const body: Record&lt;string, unknown&gt; = { chat_id: chatId, message_id: messageId, text };` then, only when `inlineKeyboard !== undefined`, set `body.reply_markup = { inline_keyboard: inlineKeyboard };`. Wrap the `callTelegramApi&lt;unknown&gt;('editMessageText', body)` call in a try/catch: on success, `logger.debug({ chatId, messageId }, 'Edited message text');`; in the catch, if `err instanceof Error && err.message.includes('message is not modified')`, log `logger.debug({ chatId, messageId }, 'editTelegramMessageText no-op: message is not modified')` and return normally (do not rethrow); for every other error, `throw err;` unchanged. Precede the function with a doc comment explaining: this is the counterpart to `editTelegramMessageReplyMarkup` above, letting menu navigation replace a screen instead of sending a new message every tap (v1.8-standing-schedule-BRIEF.md section 13a); Telegram rejects an edit whose text+markup are byte-for-byte identical to the message's current content with the description "Bad Request: message is not modified", so that SPECIFIC case is swallowed as a no-op (an idempotent re-render, e.g. a client double-tapping the same button, must not throw); every other error still propagates to the caller unchanged. Never pass the bot token to `logger` directly (it already is not — `callTelegramApi` owns the token and never surfaces it in the thrown Error's message).

In tests/telegram-client.test.ts, add 4 new `it(...)` tests inside the existing top-level `describe('Telegram Bot API client', ...)` block, continuing the file's own `Test N` numbering (Test 19 onward), following the exact `fetchMock`/`botTokenStore.run` pattern used by every existing test in this file: (1) `editTelegramMessageText` with no 4th argument POSTs to `editMessageText` with a body of exactly `{ chat_id, message_id, text }` (no `reply_markup` key at all); (2) with an `inlineKeyboard` argument, the body additionally includes `reply_markup: { inline_keyboard: inlineKeyboard }`; (3) when the mocked fetch resolves `{ ok: true, json: async () =&gt; ({ ok: false, description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same...' }) }`, calling `editTelegramMessageText(...)` resolves without throwing; (4) when the mocked fetch resolves `{ ok: true, json: async () =&gt; ({ ok: false, description: 'Bad Request: message to edit not found' }) }`, calling `editTelegramMessageText(...)` rejects, `await expect(...).rejects.toThrow('Bad Request: message to edit not found')`. Name each test with the suffix `(261222-ewx Part 2)`.
  </action>
  <verify>
    <automated>npx tsc --noEmit && npx jest --testPathPattern="tests/telegram-client.test.ts" -t "261222-ewx"</automated>
  </verify>
  <done>editTelegramMessageText is exported from client.ts; it swallows only the "message is not modified" case and rethrows every other error; all 4 new tests pass; npx tsc --noEmit is clean.</done>
</task>

<task type="auto" tdd="true">
  <name>Task 4: Wire editTelegramMessageText into the client root-menu back-navigation hop (deliberate minimal adoption)</name>
  <files>src/telegram/handlers/client-menu.ts, tests/webhooks/client-menu.test.ts</files>
  <behavior>
    - showClientRootMenu(chatId, business, messageId) with a messageId edits the existing message in place via editTelegramMessageText and does NOT call sendTelegramMessageWithKeyboard.
    - showClientRootMenu(chatId, business) with no messageId sends a new message via sendTelegramMessageWithKeyboard exactly as before (unchanged /start-command behavior) and does NOT call editTelegramMessageText.
    - showClientRootMenu(chatId, business, messageId), when editTelegramMessageText rejects, falls back to sendTelegramMessageWithKeyboard so the tap is never left unanswered.
    - handleClientMenuCallback's 'root' dispatch case forwards its own messageId parameter into showClientRootMenu (both when present and when undefined).
  </behavior>
  <action>
In src/telegram/handlers/client-menu.ts, add `editTelegramMessageText` to the existing import list from `'../client'` (currently `InlineKeyboard, editTelegramMessageReplyMarkup, sendTelegramMessage, sendTelegramMessageWithKeyboard, botTokenStore`, lines 24-29).

Change `showClientRootMenu`'s signature (line 77) from `(chatId: string, business: Business): Promise&lt;void&gt;` to `(chatId: string, business: Business, messageId?: number): Promise&lt;void&gt;`. Precede the signature with a comment noting: this is the ONE navigation hop wired to `editTelegramMessageText` for this quick task (261222-ewx Part 2, brief section 13a, deliberate minimal adoption) — it proves the helper end-to-end on the cheapest available path; every other menu in this file still sends a new message, and broader migration is the larger UI consolidation queued for Phase 0/E, which would collide with the cmenu:book:pick/series/rebook deletions already queued there; `messageId` is present only when this is reached via a callback tap (`handleClientMenuCallback` forwards the tapped message's id, itself threaded in from webhooks/telegram.ts's `callback_query.message.message_id`) — the `/start`-command call sites in webhooks/telegram.ts (lines 522 and 1049) pass no `messageId` and are therefore completely unaffected, continuing to send a fresh message exactly as before.

Leave the entire body of `showClientRootMenu` unchanged (the `cmenu:rebook` button logic, `menuText` construction, everything) EXCEPT its final line, currently `await sendTelegramMessageWithKeyboard(chatId, menuText, keyboard);`. Replace that single final line with: if `messageId !== undefined`, wrap `await editTelegramMessageText(chatId, messageId, menuText, keyboard);` in a try/catch — on success, `return;` immediately (skipping the send-new-message fallback below); in the catch, log `logger.warn({ err, chatId, messageId }, 'showClientRootMenu: edit-in-place failed, falling back to a new message')` and fall through (do not return) to the unconditional final line `await sendTelegramMessageWithKeyboard(chatId, menuText, keyboard);`, which now also serves as the no-messageId path.

In the dispatcher (`handleClientMenuCallback`, the `case clientMenuAction === 'root':` arm around line 1113-1115), change `await showClientRootMenu(chatId, business);` to `await showClientRootMenu(chatId, business, messageId);` — `messageId` is already an existing optional parameter of `handleClientMenuCallback` itself; no signature change needed there.

In tests/webhooks/client-menu.test.ts: add `const mockedEditTelegramMessageText = telegramClient.editTelegramMessageText as jest.MockedFunction&lt;typeof telegramClient.editTelegramMessageText&gt;;` directly after the existing `mockedSendTelegramMessageWithKeyboard` declaration (around line 177) — `telegramClient` is already auto-mocked for the whole file via `jest.mock('../../src/telegram/client')` (line 41), so this export exists as a jest.fn() automatically once Task 3 lands.

Inside the existing `describe('showClientRootMenu: booking button label reflects bookingMode (D-03)', ...)` block (line 661, which already uses `jest.requireActual` to test the REAL implementation bypassing the file's `showClientRootMenu` mock), add `mockedEditTelegramMessageText.mockResolvedValue(undefined);` to the block's existing `beforeEach`. Add 3 new tests, each suffixed `(261222-ewx Part 2)`: (1) calling `actualClientMenu.showClientRootMenu(CLIENT_TELEGRAM_ID, { ...BASE_BUSINESS }, 555)` calls `mockedEditTelegramMessageText` with `(CLIENT_TELEGRAM_ID, 555, expect.any(String), expect.any(Array))` and does NOT call `mockedSendTelegramMessageWithKeyboard`; (2) calling it with no 3rd argument calls `mockedSendTelegramMessageWithKeyboard` (as the two pre-existing tests in this block already implicitly exercise) and does NOT call `mockedEditTelegramMessageText`; (3) with `mockedEditTelegramMessageText.mockRejectedValueOnce(new Error('boom'))`, calling `actualClientMenu.showClientRootMenu(CLIENT_TELEGRAM_ID, { ...BASE_BUSINESS }, 555)` still results in exactly one call to `mockedSendTelegramMessageWithKeyboard` (the fallback fired).

Add a new `describe('handleClientMenuCallback root case forwards messageId (261222-ewx Part 2)', ...)` block placed just before `describe('Suite C: booking flow via handleClientMenuCallback', ...)` (so the file-level `showClientRootMenu` mock, not `jest.requireActual`, is active). Add two tests: dispatching `{ clientMenuAction: 'root' }` through `handleClientMenuCallback(result, BASE_BUSINESS as any, CLIENT_TELEGRAM_ID, 777)` asserts `mockedShowClientRootMenu` was called with `(CLIENT_TELEGRAM_ID, BASE_BUSINESS, 777)`; dispatching the same result with no 4th argument asserts it was called with `(CLIENT_TELEGRAM_ID, BASE_BUSINESS, undefined)`.
  </action>
  <verify>
    <automated>npx tsc --noEmit && npx jest --testPathPattern="tests/webhooks/client-menu.test.ts" -t "261222-ewx"</automated>
  </verify>
  <done>showClientRootMenu accepts an optional messageId and edits in place when given, falling back to a new message on absence or on edit failure; the dispatcher forwards messageId; no other menu/button logic in showClientRootMenu changed (cmenu:rebook button untouched); all new tests pass; npx tsc --noEmit is clean.</done>
</task>

</tasks>

<threat_model>
## Trust Boundaries

| Boundary | Description |
|----------|-------------|
| Telegram webhook update -> showClientRootMenu's messageId | `messageId` comes from Telegram's own `callback_query.message.message_id` for the same chat the bot is already replying to — externally supplied data, but scoped to a chat/message pair Telegram itself generated in response to this exact bot's prior send, not arbitrary attacker-chosen cross-chat data. |
| Admin/client callback_data -> listClientBookings' excludePastToday wiring | Not a new input boundary — `excludePastToday` is a literal `true` hardcoded at each of the 3 call sites, never derived from callback_data or any other request-controlled value. |

## STRIDE Threat Register

| Threat ID | Category | Component | Severity | Disposition | Mitigation Plan |
|-----------|----------|-----------|----------|-------------|-----------------|
| T-ewx-01 | Tampering | listClientBookings' excludePastToday default (queries.ts) | medium | mitigate | The new parameter defaults to `false` and is passed `true` only at the 3 named user-facing call sites touched by this task. session/rebook-recurring.ts and function-executor.ts's listClientBookingsTool keep their original 2-argument call signature, so this fix cannot silently change billing/rebook-subsystem behavior that is explicitly out of scope and queued for deletion elsewhere. |
| T-ewx-02 | Denial of Service | editTelegramMessageText's error-swallowing branch (client.ts) | low | mitigate | Only a thrown Error whose message contains the exact Telegram-supplied substring "message is not modified" is swallowed; the match is a substring check against Telegram's own `description` field (not user-supplied text), and every other error (rate limit, deleted/too-old message, network failure) still propagates and is logged via callTelegramApi's existing logger.error call. |
| T-ewx-03 | Tampering | showClientRootMenu's messageId-based edit path (client-menu.ts) | low | accept | messageId is sourced from Telegram's own callback_query for the same chat the bot is already authorized to message (identical trust level to the existing, already-shipped editTelegramMessageReplyMarkup call sites) — no new cross-chat or cross-tenant write surface is introduced. |
| T-ewx-04 | Repudiation | showClientRootMenu's silent fallback-on-edit-failure (client-menu.ts) | low | accept | The fallback path logs via logger.warn with the error, chatId, and messageId before sending the replacement message, so an edit failure is still observable in logs even though the end user only sees a normal menu either way. |

</threat_model>

<verification>
Run, in order, after all 4 tasks are complete: `npx tsc --noEmit` (full project compiles); `npx jest --testPathPattern="tests/timezone.test.ts" -t "261222-ewx"` (Task 1); `npx jest --testPathPattern="tests/list-client-bookings-time-filter.test.ts"` (Task 2, new file); `npx jest --testPathPattern="tests/admin-menu.test.ts" -t "261222-ewx"` (Task 2's wiring assertion in admin-menu.test.ts); `npx jest --testPathPattern="tests/webhooks/client-menu.test.ts" -t "261222-ewx"` (Task 2's wiring assertions + all of Task 4). Do not run a bare `npm test` or any multi-file `--testPathPattern` regex — this machine crashes on the full suite; run these targeted single-file patterns individually, in sequence.
</verification>

<success_criteria>
- A class whose Athens-local date+time has already passed today is no longer offered in: the client's "Οι κρατήσεις μου" list, the client's cancel list, or the admin's per-client Κρατήσεις list (cancel/reschedule buttons).
- A class later today, or on any future date, is unaffected — still offered normally in all of the above.
- listSessions and its existing excludePastToday-based callers (client booking date/session pickers, admin reschedule date/session pickers) are confirmed already correct and were not modified.
- session/rebook-recurring.ts and function-executor.ts's listClientBookingsTool are untouched and keep their exact current (unfiltered) behavior.
- editTelegramMessageText exists, follows this file's exact conventions, never logs the bot token, swallows only "message is not modified", and surfaces every other error.
- The client root menu edits in place on a callback tap and still sends a fresh message on /start (no prior message to edit) or on any edit failure.
- All 5 verification commands pass; `npx tsc --noEmit` is clean.
</success_criteria>

<output>
Create `.planning/quick/261222-ewx-v1-8-phase-a-time-aware-list-filters-and/261222-ewx-SUMMARY.md` when done.
</output>

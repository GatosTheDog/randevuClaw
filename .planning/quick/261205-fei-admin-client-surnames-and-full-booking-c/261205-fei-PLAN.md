---
phase: 261205-fei
plan: 1
type: execute
wave: 1
depends_on: []
files_modified:
  - src/webhooks/telegram.ts
  - src/database/schema.ts
  - src/database/queries.ts
  - src/telegram/handlers/admin-menu.ts
  - tests/telegram-webhook.test.ts
  - tests/admin-menu.test.ts
autonomous: true
requirements: [R1, R2, R3, R4, R5, R6]

must_haves:
  truths:
    - "When a Telegram client has a last_name, the admin Πελάτες list and the per-client balance screen show 'First Last'; when they don't, the display is exactly the first name, or @username, or nothing (never a trailing space and never the literal string 'undefined'). Pre-existing first-name-only rows keep working and upgrade on the client's next message (R1)."
    - "Tapping a client's name in the admin Πελάτες list, then Κρατήσεις, shows that client's active bookings (service, date, time, status) with per-booking Ακύρωση and Αλλαγή buttons (R2)."
    - "Tapping Ακύρωση then Ναι immediately cancels the booking: session capacity is released only when the booking has a sessionInstanceId (fixed_sessions bookings; open-slot bookings have none), membership credit is restored idempotently when applicable, the Google Calendar event is removed best-effort, and the client receives a Telegram message — all with no owner-approval loop, because the admin IS the approval authority (R3, R6, locked decision)."
    - "Tapping Αλλαγή on a fixed_sessions booking shows a date-first picker (consistent with the client's own showBookDateList/showBookSessionList UX) of other available class instances; picking one immediately books it 'confirmed' for the same client, links (never re-deducts) the original membership credit, cancels and releases capacity on the superseded booking exactly once even under a duplicate/retried tap, best-effort syncs the new Calendar event, and notifies the client — no owner-approval loop (R4, R6, locked decision)."
    - "Tapping Αλλαγή on a booking with no sessionInstanceId (open-slot booking) shows a graceful explanatory message instead of an empty/broken picker (R4)."
    - "Every admin booking/relationship action re-derives the row from the DB scoped by business.id before acting — a forged bookingId/relId belonging to another business is never readable or actionable, and the cancel/reschedule mutation itself is a compare-and-swap that only ever transitions a currently-active booking (pending_owner_approval/confirmed), preventing a second concurrent or redelivered tap from double-releasing capacity (R5)."
  artifacts:
    - "src/webhooks/telegram.ts: TelegramFrom.last_name field, exported buildClientDisplayName(), upsert call site uses it"
    - "src/database/queries.ts: exported updateBookingStatusIfActive(businessId, bookingId, newStatus)"
    - "src/telegram/handlers/admin-menu.ts: showClientBookingsList, showAdminBookingCancelConfirm, handleAdminBookingCancelExecute, showAdminRescheduleDateList, showAdminRescheduleSessionList, handleAdminRescheduleExecute exports; Κρατήσεις button in showClientBalance's keyboard; new menu:clients:bookings / bk_cancel_* / bk_resch_* dispatcher cases in handleMenuCallback"
    - "tests/telegram-webhook.test.ts: buildClientDisplayName unit tests (with/without last_name, username fallback, no-trailing-space/no-'undefined' guard)"
    - "tests/admin-menu.test.ts: TEST GROUP 6 (Κρατήσεις list + admin cancel) and TEST GROUP 7 (admin reschedule) covering capacity release, credit restore/link, client notification, and cross-tenant/CAS guards"
  key_links:
    - "showClientBalance's new Κρατήσεις button -> menu:clients:bookings:<relId> -> showClientBookingsList -> listClientBookings(business.id, rel.senderPhone) — businessId-scoped from the very first hop."
    - "handleAdminBookingCancelExecute and handleAdminRescheduleExecute both route the booking's cancel-transition through updateBookingStatusIfActive(business.id, bookingId, 'cancelled') before ever calling releaseSessionCapacity — the CAS returning null (already resolved, or wrong business) is exactly what prevents a double capacity release on a second/racing tap. This is the bug class the task description says was fixed once and lost in a git reset; this CAS is how it does not recur here."
    - "handleAdminRescheduleExecute passes null as bookSessionInstance's activeMembership argument and 'confirmed' as initialStatus, then calls linkRescheduledBooking (never deductSession) — the exact CR-01 credit-neutral pattern rescheduleSessionTool (function-executor.ts) already uses, reused rather than reinvented."
    - "buildClientDisplayName feeds the existing D-04 upsert call (insertClientBusinessRelationship); every downstream display site (showClientsList, showClientBalance, getClientName) already renders clientBusinessRelationships.clientName as-is, so Feature A needs zero display-site code changes — only a richer value now flows into that one column."
---

<objective>
Two independent additions to the Telegram admin surface:

Feature A — the admin Πελάτες list and per-client screen currently show only the client's Telegram first_name (captured once per message by the existing D-04 upsert in src/webhooks/telegram.ts). Add last_name capture so the display shows "First Last" when Telegram provides a surname, with no trailing space or "undefined" when it doesn't, reusing the existing `clientName` column (no migration).

Feature B — give the admin full control over an individual client's bookings from the existing per-client balance screen: a new "Κρατήσεις" button lists the client's active bookings, each with Ακύρωση (cancel) and Αλλαγή (reschedule) actions. Both apply IMMEDIATELY and notify the client on Telegram — there is no client-approval loop; the admin is the authority (locked decision). Cancel and reschedule both correctly guard session-capacity release behind a `sessionInstanceId !== null` check and a compare-and-swap status transition, matching the proven `releaseExpiredSessionBooking` pattern, and reschedule reuses the existing credit-neutral "link, don't re-deduct" pattern from `rescheduleSessionTool`.

Purpose: the owner currently cannot see a client's surname or manage an existing booking without leaving the chat; this closes both gaps using only existing schema/tables and existing proven helper functions.

Output: updated src/webhooks/telegram.ts (surname capture), updated src/database/queries.ts (one new CAS query helper), updated src/telegram/handlers/admin-menu.ts (6 new exported handlers + dispatcher wiring), and test coverage in tests/telegram-webhook.test.ts and tests/admin-menu.test.ts.
</objective>

<execution_context>
@$HOME/.claude/gsd-core/workflows/execute-plan.md
@$HOME/.claude/gsd-core/templates/summary.md
</execution_context>

<context>
@.planning/PROJECT.md
@.planning/ROADMAP.md
@.planning/STATE.md

@src/webhooks/telegram.ts
@src/database/schema.ts
@src/database/queries.ts
@src/telegram/handlers/admin-menu.ts
@src/session/manager.ts
@src/billing/queries.ts
@src/calendar/sync.ts
@src/calendar/confirmation.ts
@src/utils/date-picker.ts
@src/conversation/expiry-poller.ts
@tests/admin-menu.test.ts
@tests/telegram-webhook.test.ts
</context>

<tasks>

<task type="auto" tdd="true">
  <name>Task 1: Capture Telegram last_name into a combined client display name</name>
  <files>src/webhooks/telegram.ts, src/database/schema.ts, src/database/queries.ts, tests/telegram-webhook.test.ts</files>
  <behavior>
    - buildClientDisplayName returns "First Last" when both first_name and last_name are present and non-blank.
    - buildClientDisplayName returns just the first name when last_name is absent or blank/whitespace-only (no trailing space).
    - buildClientDisplayName returns "@username" when first_name is absent but username is present.
    - buildClientDisplayName returns undefined when first_name, last_name, and username are all absent (never the string "undefined").
  </behavior>
  <action>
In src/webhooks/telegram.ts: add a nullable `last_name?: string;` field to the `TelegramFrom` interface (around line 71, directly after the existing `first_name?: string;` field), with a one-line comment mirroring the existing first_name comment style ("Nullable: Telegram does not require users to set a last (sur)name either."). Export the `TelegramFrom` interface (it is currently unexported) so it can be used as a parameter type from outside this file.

Add a new exported function `buildClientDisplayName(from: TelegramFrom): string | undefined` placed near the `TelegramFrom`/`TelegramMessage` interface declarations. Implementation: trim `from.first_name` and `from.last_name` (guarding each with optional chaining since both are optional); if both trimmed values are non-empty, return them joined by a single space; else if the trimmed first name is non-empty, return it alone; else if `from.username` is present, return `'@' + from.username`; else return `undefined`. Document with a comment noting this is the D-04/D-07 combined-name builder (quick 261205-fei) and that it is exported specifically so it can be unit-tested directly without driving the full webhook/DB mock chain.

Replace the existing inline name-resolution expression at the D-04 upsert call site (around lines 1798-1801, currently `update.message!.from.first_name ?? (update.message!.from.username ? '@' + update.message!.from.username : undefined)`) with a single call: `buildClientDisplayName(update.message!.from)`. Keep the surrounding `insertClientBusinessRelationship(business.id, senderTelegramId, ...)` call and its `withBusinessContext` wrapper exactly as they are — only the third argument's expression changes.

In src/database/schema.ts, update the `clientName` column's comment on the `clientBusinessRelationships` table (around lines 104-108) to note that as of quick 261205-fei this is a combined "first_name + last_name" display string when Telegram supplies a surname (still first_name-only, or @username, or null otherwise) — comment-only change, no new migration (the column type is unchanged).

In src/database/queries.ts, update the one-line comment on `ClientBusinessRelationship.clientName` (around line 101) to match the same "combined first_name + last_name when available" wording — comment-only change.

In tests/telegram-webhook.test.ts, add `buildClientDisplayName` to the existing `import { parseCallbackData } from '../src/webhooks/telegram';` line. Add a new `describe('buildClientDisplayName (D-04/D-07, quick 261205-fei)', ...)` block covering every item in the &lt;behavior&gt; block above as a separate `test(...)`, plus one explicit test asserting the combined-name case never produces a trailing space when last_name is present but is whitespace-only after trim (e.g. `{ id: 1, first_name: 'Maria', last_name: '   ' }` must yield exactly `'Maria'`, not `'Maria '`).
  </action>
  <verify>
    <automated>npx jest --testPathPattern="tests/telegram-webhook.test.ts" -t "buildClientDisplayName"</automated>
  </verify>
  <done>TelegramFrom is exported and has last_name; buildClientDisplayName is exported and implements the documented fallback chain; the D-04 upsert call site uses it; schema.ts and queries.ts comments mention the combined name; all buildClientDisplayName tests pass; `npx tsc --noEmit` is clean.</done>
</task>

<task type="auto">
  <name>Task 2: Κρατήσεις list + admin booking cancel — query helper and handlers</name>
  <files>src/database/queries.ts, src/telegram/handlers/admin-menu.ts</files>
  <action>
In src/database/queries.ts, add a new exported function `updateBookingStatusIfActive(businessId: number, bookingId: number, newStatus: string): Promise<Booking | null>`, placed directly after the existing `updateBookingStatusIfPending` function and documented with a comment explaining it generalizes that same compare-and-swap idea to BOTH active statuses at once: it runs `getConn().update(bookings).set({ bookingStatus: newStatus })` with a `WHERE` clause requiring `eq(bookings.businessId, businessId)` AND `eq(bookings.id, bookingId)` AND `inArray(bookings.bookingStatus, ['pending_owner_approval', 'confirmed'])`, then `.returning()`, returning `rows[0] ?? null`. The businessId condition in the WHERE clause IS the cross-tenant guard (a forged bookingId belonging to another business matches zero rows); the bookingStatus condition IS the double-action guard (a second call after the first already transitioned the row matches zero rows, so the caller correctly skips any associated capacity release). `inArray` is already imported in this file; no new imports needed for this function.

In src/telegram/handlers/admin-menu.ts, extend the existing import blocks: add `findBookingById, listClientBookings, updateBookingStatusIfActive` to the existing `from '../../database/queries'` import; add `releaseSessionCapacity, bookSessionInstance` to the existing `from '../../session/manager'` import (alongside the already-imported `listSessions, cancelSession, cascadeCancelSessionBookings, findSessionInstanceById`); add `findMembershipByBooking, restoreCredit, linkRescheduledBooking` to the existing `from '../../billing/queries'` import; add a new import `import { deleteBookingFromCalendar } from '../../calendar/sync';`.

Add the Κρατήσεις button to `showClientBalance`'s keyboard (around lines 663-683): build `const bookingsData = 'menu:clients:bookings:' + relId;` and `assertCallbackDataSize(bookingsData);`, then insert a new keyboard row `[{ text: 'Κρατήσεις', callback_data: bookingsData }]` as the FIRST row in BOTH the `if (membership)` branch and the `else` branch (so it appears regardless of membership state), directly above the existing 'Πλήρης διαγραφή' row in each branch.

Add a new exported `async function showClientBookingsList(chatId: string, business: Business, relId: number): Promise<void>`: look up `const rel = await findClientBusinessRelationshipById(relId);`; if `rel?.businessId !== business.id`, send `'Ο πελάτης δεν βρέθηκε.'` and return (mirrors the exact T-17-14/T-17-16 guard already used by `showClientBalance`/`handleRenewalNudge` in this file). Compute `displayName = rel.clientName ?? rel.senderPhone`. Call `const clientBookings = await listClientBookings(business.id, rel.senderPhone);` (already businessId-scoped and already filters to only `pending_owner_approval`/`confirmed` rows — reused as-is, no new query). Build `const backButton = { text: BACK_MENU_LABELS.ADMIN, callback_data: 'menu:clients:balance:' + relId };` and assert its size. If `clientBookings.length === 0`, send `` `Ο πελάτης ${displayName} δεν έχει ενεργές κρατήσεις.` `` with only `[[backButton]]` and return. Otherwise cap to the first 10 (`.slice(0, 10)`, matching the existing `showClientsList`/`showCancelBookingList` convention), batch-resolve service names into a `Map<number, string>` via `findServiceById(business.id, serviceId)` per unique `serviceId` (same loop shape already used in `showCancelClassListForDate`), and build numbered lines: `` `${i + 1}. ${serviceName} — ${b.calendarDate} ${b.calendarTime} (${statusLabel})` `` where `statusLabel` is `'Εκκρεμεί έγκριση'` when `b.bookingStatus === 'pending_owner_approval'` else `'Επιβεβαιωμένη'`. Build keyboard rows, one row per booking with TWO buttons: `{ text: 'Ακύρωση ' + (i+1), callback_data: 'menu:clients:bk_cancel_confirm:' + b.id }` and `{ text: 'Αλλαγή ' + (i+1), callback_data: 'menu:clients:bk_resch_date:' + b.id }` (both through `assertCallbackDataSize`), then push `[backButton]` as the final row. Send via `sendTelegramMessageWithKeyboard` with text `` `Κρατήσεις — ${displayName}:\n\n${lines.join('\n')}` ``.

Add a new exported `async function showAdminBookingCancelConfirm(chatId: string, business: Business, bookingId: number): Promise<void>`: `const booking = await findBookingById(business.id, bookingId);` (already businessId-scoped — this IS the cross-tenant guard for booking ids, same role `findClientBusinessRelationshipById` + explicit check plays for relationship ids). If `!booking`, send `'Η κράτηση δεν βρέθηκε.'` and return. Resolve the service name the same way `showCancelClassConfirm` does. Build `yesData = 'menu:clients:bk_cancel_yes:' + bookingId` and `noData = 'menu:clients:bk_cancel_no:' + bookingId` (both asserted), and send a Ναι/Όχι keyboard with text `` `Να ακυρωθεί η κράτηση:\n${serviceName}\n${booking.calendarDate} ${booking.calendarTime};\n\nΟ πελάτης θα ειδοποιηθεί αμέσως.` ``.

Add a new exported `async function handleAdminBookingCancelExecute(chatId: string, business: Business, bookingId: number): Promise<void>`: build the standard `backKeyboard` (single row, `BACK_MENU_LABELS.ADMIN` -> `menu:root`, matching every other execute-handler in this file). Call `const updated = await updateBookingStatusIfActive(business.id, bookingId, 'cancelled');` — this single call is BOTH the cross-tenant guard and the compare-and-swap double-action guard. If `!updated`, send `'Η κράτηση δεν βρέθηκε ή έχει ήδη ακυρωθεί.'` plus the back keyboard and return. Otherwise: if `updated.sessionInstanceId !== null`, `await releaseSessionCapacity(updated.sessionInstanceId);` (guarded exactly like `releaseExpiredSessionBooking` in src/conversation/expiry-poller.ts — open-slot bookings have no session instance and must not call this). Then `const membershipId = await findMembershipByBooking(updated.id); if (membershipId !== null) { await restoreCredit(membershipId, updated.id, 'booking:' + updated.id + ':credit'); }`. Then a best-effort `try { await deleteBookingFromCalendar(updated, business); } catch (err) { logger.error({ err, bookingId: updated.id }, 'Admin cancel: calendar delete failed (best-effort)'); }`. Then a best-effort client notification: `try { if (business.botToken) { await botTokenStore.run(business.botToken, async () => { await sendTelegramMessage(updated.clientPhone, 'Η κράτησή σας ακυρώθηκε από τον διαχειριστή.'); }); } } catch (err) { logger.error(...); }`. Finally send `'Η κράτηση ακυρώθηκε και ο πελάτης ειδοποιήθηκε.'` to the admin plus the back keyboard.

Wire four new dispatcher cases into `handleMenuCallback`'s switch, placed near the existing `'clients'`/`'clients:balance'` cases: `menuAction === 'clients:bookings'` (requires `result.id`, calls `showClientBookingsList`), `menuAction === 'clients:bk_cancel_confirm'` (requires `result.id`, calls `showAdminBookingCancelConfirm`), `menuAction === 'clients:bk_cancel_yes'` (requires `result.id`, calls `handleAdminBookingCancelExecute`), and `menuAction === 'clients:bk_cancel_no'` (sends `'Η ακύρωση ματαιώθηκε.'` plus the standard back keyboard, mirroring the existing `'clients:del_full_no'` case exactly). Each `result.id === undefined` guard must send the same `'Σφάλμα: λείπει το αναγνωριστικό πελάτη.'` / `'...κράτησης.'` pattern already used by every other id-requiring case in this switch.
  </action>
  <verify>
    <automated>npx tsc --noEmit</automated>
  </verify>
  <done>updateBookingStatusIfActive exists in queries.ts; showClientBookingsList, showAdminBookingCancelConfirm, handleAdminBookingCancelExecute are exported from admin-menu.ts; the Κρατήσεις button appears in both showClientBalance keyboard branches; all 4 new dispatcher cases are wired; tsc --noEmit is clean (tests added in Task 3).</done>
</task>

<task type="auto" tdd="true">
  <name>Task 3: Tests for Κρατήσεις list + admin cancel flow</name>
  <files>tests/admin-menu.test.ts</files>
  <behavior>
    - showClientBookingsList sends "Ο πελάτης δεν βρέθηκε." when the relationship's businessId does not match (cross-tenant guard), and never calls listClientBookings in that case.
    - showClientBookingsList with zero active bookings sends the "δεν έχει ενεργές κρατήσεις" message with only a back button.
    - showClientBookingsList with bookings renders one Ακύρωση+Αλλαγή button pair per booking and a final back row, capped at 10.
    - The Κρατήσεις button (callback_data menu:clients:bookings:<relId>) is present in showClientBalance's keyboard both when a membership exists and when it does not.
    - handleAdminBookingCancelExecute on a fixed_sessions booking (sessionInstanceId set) calls releaseSessionCapacity with that id exactly once.
    - handleAdminBookingCancelExecute on an open-slot booking (sessionInstanceId null) never calls releaseSessionCapacity.
    - handleAdminBookingCancelExecute calls restoreCredit when findMembershipByBooking resolves a membership id, and skips it when null.
    - handleAdminBookingCancelExecute notifies the client via botTokenStore.run + sendTelegramMessage using the business's own botToken.
    - handleAdminBookingCancelExecute sends a generic "δεν βρέθηκε ή έχει ήδη ακυρωθεί" message and performs no side effects when updateBookingStatusIfActive resolves null (covers both cross-tenant and already-resolved/double-tap cases).
  </behavior>
  <action>
In tests/admin-menu.test.ts, extend the existing `import { ... } from '../src/telegram/handlers/admin-menu';` to also import `showClientBookingsList, showAdminBookingCancelConfirm, handleAdminBookingCancelExecute`. The file already has `jest.mock('../src/database/queries')`, `jest.mock('../src/billing/queries')`, and `jest.mock('../src/session/manager')` at the top, which auto-mocks `findBookingById`, `listClientBookings`, `updateBookingStatusIfActive`, `findClientBusinessRelationshipById`, `findMembershipByBooking`, `restoreCredit`, and `releaseSessionCapacity` — no new `jest.mock` registrations are needed for those. `jest.mock('../src/calendar/sync')` is also already present, auto-mocking `deleteBookingFromCalendar`.

Add a new `describe('TEST GROUP 6: Κρατήσεις list + admin cancel flow', () => { ... })` block after the existing TEST GROUP 5 block (continuing this file's own numbering convention), with a `beforeEach` that `jest.clearAllMocks()`s and sets default `mockResolvedValue`s on the telegram-client and database-queries mocks the same way the existing groups do. Write one test per &lt;behavior&gt; item above. For the cross-tenant case, mock `findClientBusinessRelationshipById` to resolve a row whose `businessId` differs from `mockBusiness.id`. For the capacity/credit/notify cases, mock `findBookingById` is NOT used by the execute path (it uses `updateBookingStatusIfActive` directly) — mock `updateBookingStatusIfActive` to resolve a booking row shaped like the existing `Booking` fixtures used elsewhere in this test suite (check `tests/webhooks/client-menu.test.ts`'s `SESSION_BOOKING`-style fixture for the full field shape if needed), with `sessionInstanceId` set in one test and `null` in another. For the "already resolved" case, mock `updateBookingStatusIfActive` to resolve `null` and assert `releaseSessionCapacity`, `restoreCredit`, `deleteBookingFromCalendar`, and `sendTelegramMessageWithKeyboard`'s client-notify call are never reached (only the generic admin-facing message is sent).
  </action>
  <verify>
    <automated>npx jest --testPathPattern="tests/admin-menu.test.ts" -t "TEST GROUP 6"</automated>
  </verify>
  <done>TEST GROUP 6 exists covering every &lt;behavior&gt; item and all its tests pass; no existing TEST GROUP in this file was modified; `npx tsc --noEmit` remains clean.</done>
</task>

<task type="auto">
  <name>Task 4: Admin reschedule — target picker and immediate-apply execute</name>
  <files>src/telegram/handlers/admin-menu.ts</files>
  <action>
In src/telegram/handlers/admin-menu.ts, add `processBookingConfirmedForCalendar` via a new import `import { processBookingConfirmedForCalendar } from '../../calendar/confirmation';`, and add `buildWeekGridRows` to the existing `from '../../utils/date-picker'` import (alongside the already-imported `formatDateButtonLabel, dateToCallbackId, callbackIdToDate`).

Add a new exported `async function showAdminRescheduleDateList(chatId: string, business: Business, bookingId: number): Promise<void>`: build `const backButton = { text: BACK_MENU_LABELS.ADMIN, callback_data: 'menu:root' };`. Look up `const booking = await findBookingById(business.id, bookingId);` — if `!booking`, send `'Η κράτηση δεν βρέθηκε.'` with `[[backButton]]` and return. If `booking.bookingStatus !== 'pending_owner_approval' && booking.bookingStatus !== 'confirmed'`, send `'Αυτή η κράτηση δεν μπορεί να μετακινηθεί.'` with `[[backButton]]` and return. If `booking.sessionInstanceId === null`, send `'Η αλλαγή κράτησης μέσω μενού διατίθεται μόνο για κρατήσεις μαθημάτων. Για ραντεβού χωρίς πρόγραμμα, κάνε ακύρωση και νέα κράτηση μέσω chat.'` with `[[backButton]]` and return (this is the graceful fallback for open-slot bookings — no picker is built for them). Otherwise call `const sessions = await listSessions(business.id, 30, true);` and filter to `available = sessions.filter(s => s.instanceId !== booking.sessionInstanceId && s.bookedCount < s.capacity)` (excludes the current instance itself and any full class). If `available.length === 0`, send `'Δεν υπάρχουν διαθέσιμα μαθήματα για μετακίνηση.'` with `[[backButton]]` and return. Otherwise build `const dates = [...new Set(available.map(s => s.sessionDate))];` and `const rows = buildWeekGridRows(dates, 'menu:clients:bk_resch_pick:' + bookingId, 'menu:clients:bk_resch_noop');`, push `[backButton]`, and send with text `'Επίλεξε νέα ημερομηνία:'`. (The resulting per-date callback_data is `menu:clients:bk_resch_pick:<bookingId>:<YYYYMMDD>` — parsed by the existing generic `menu:([\w:]+?)(?::(\d+))?$` regex in webhooks/telegram.ts into `{ menuAction: 'clients:bk_resch_pick:<bookingId>', id: <YYYYMMDD> }`, the same embedding trick already proven by `cmenu:book:pick:<id>:<mask>` in client-menu.ts — no change to parseCallbackData is needed.)

Add a new exported `async function showAdminRescheduleSessionList(chatId: string, business: Business, bookingId: number, dateId: number): Promise<void>`: build `const backButton = { text: BACK_MENU_LABELS.ADMIN, callback_data: 'menu:clients:bk_resch_date:' + bookingId };` and assert it. Look up `const booking = await findBookingById(business.id, bookingId);` — if `!booking || booking.sessionInstanceId === null`, send `'Η κράτηση δεν βρέθηκε.'` with `[[backButton]]` and return. Convert `const date = callbackIdToDate(dateId);`, fetch `const sessions = await listSessions(business.id, 30, true);`, filter to `available = sessions.filter(s => s.sessionDate === date && s.instanceId !== booking.sessionInstanceId && s.bookedCount < s.capacity).slice(0, 10)`. If empty, send `'Δεν υπάρχουν πλέον διαθέσιμα μαθήματα για αυτή την ημερομηνία.'` with `[[backButton]]` and return. Otherwise batch-resolve service names the same way `showCancelClassListForDate` does, build one button per session (`{ text: serviceName + ' - ' + s.sessionTime, callback_data: 'menu:clients:bk_resch_exec:' + bookingId + ':' + s.instanceId }`, asserted), push `[backButton]`, and send with text `'Επίλεξε νέο μάθημα:'`.

Add a new exported `async function handleAdminRescheduleExecute(chatId: string, business: Business, bookingId: number, newInstanceId: number): Promise<void>`: build the standard `backKeyboard`. Look up `const original = await findBookingById(business.id, bookingId);` — if `!original`, send `'Η κράτηση δεν βρέθηκε.'` + backKeyboard and return. If status is not `pending_owner_approval`/`confirmed`, send `'Αυτή η κράτηση δεν μπορεί να μετακινηθεί.'` + backKeyboard and return. If `original.sessionInstanceId === null`, send `'Η αλλαγή κράτησης μέσω μενού διατίθεται μόνο για κρατήσεις μαθημάτων.'` + backKeyboard and return (defensive — the date-list step already filters this out, but this handler must not trust that the tap necessarily came from there). Look up `const newSession = await findSessionInstanceById(business.id, newInstanceId);` — if `!newSession || newSession.instanceId === original.sessionInstanceId`, send `'Το νέο μάθημα δεν βρέθηκε ή δεν είναι διαθέσιμο.'` + backKeyboard and return.

Book the new slot immediately as confirmed (LOCKED DECISION: admin reschedule applies immediately, no owner-approval loop): `const idempotencyKey = 'admin:reschedule:' + original.id + ':' + newInstanceId;` (deterministic, not time-based, so a redelivered/duplicate Telegram callback_query idempotently replays via bookSessionInstance's own onConflictDoNothing+replay-lookup instead of creating a second booking). Call `const result = await bookSessionInstance(business.id, newInstanceId, original.clientPhone, newSession.serviceId, idempotencyKey, null, 'confirmed', original.id);` — the `null` 6th argument and `original.id` 8th argument are what make this credit-neutral and link the new booking back to the old one, mirroring `rescheduleSessionTool`'s exact CR-01 pattern (never pass the client's real active membership here — that would deduct a SECOND credit for the same already-paid-for session). If `result.status !== 'success'`, send `(result.status === 'full' ? 'Το μάθημα είναι πλήρες.' : 'Το μάθημα δεν είναι διαθέσιμο.') + ' Η αρχική κράτηση παραμένει ως έχει.'` + backKeyboard and return (original booking is left completely untouched on failure — no partial state).

On success: `const membershipId = await findMembershipByBooking(original.id); if (membershipId !== null && result.bookingId) { await linkRescheduledBooking(membershipId, result.bookingId); }` (link, never deduct — the credit was already spent when `original` was first created). Then supersede the old booking via the SAME compare-and-swap helper Task 2 added: `const supersede = await updateBookingStatusIfActive(business.id, original.id, 'cancelled'); if (supersede && supersede.sessionInstanceId !== null) { await releaseSessionCapacity(supersede.sessionInstanceId); }` — do NOT call restoreCredit here; the credit was transferred via linkRescheduledBooking above, not refunded (restoring it now would hand the client a free session). Note this CAS is what the existing owner-approval cascade in webhooks/telegram.ts's `approveSessionBooking` does NOT do for the superseded booking's capacity (it only cancels the status) — this handler must not repeat that gap.

Best-effort calendar handling: `try { await deleteBookingFromCalendar(original, business); } catch (err) { logger.error({ err, bookingId: original.id }, 'Admin reschedule: old calendar delete failed (best-effort)'); }` then, only `if (result.bookingId)`: `try { const newBookingRow = await findBookingById(business.id, result.bookingId); if (newBookingRow) { await processBookingConfirmedForCalendar({ booking: newBookingRow, business, isReschedule: true }); } } catch (err) { logger.error({ err, bookingId: result.bookingId }, 'Admin reschedule: new calendar sync failed (best-effort)'); }`.

Best-effort client notification: `try { if (business.botToken) { await botTokenStore.run(business.botToken, async () => { await sendTelegramMessage(original.clientPhone, 'Η κράτησή σας μετακινήθηκε από τον διαχειριστή σε: ' + newSession.sessionDate + ' ' + newSession.sessionTime + '.'); }); } } catch (err) { logger.error(...); }`.

Finally send `'Η κράτηση μετακινήθηκε σε ' + newSession.sessionDate + ' ' + newSession.sessionTime + ' και ο πελάτης ειδοποιήθηκε.'` to the admin plus `backKeyboard`.

Wire three new dispatcher cases into `handleMenuCallback`'s switch: `menuAction === 'clients:bk_resch_date'` (requires `result.id`, calls `showAdminRescheduleDateList`); `menuAction === 'clients:bk_resch_noop'` (a true no-op — `break;` with no message, mirroring client-menu.ts's own `'book:none'` inert-grid-cell case exactly); and two `startsWith` cases placed after the exact-match cases (same ordering convention as the existing `'settings:'` catch-all): `menuAction.startsWith('clients:bk_resch_pick:')` — extract the embedded bookingId via `menuAction.match(/^clients:bk_resch_pick:(\d+)$/)`, and if the match or `result.id` is missing send the standard `'Σφάλμα: λείπει...'` message and return, else call `showAdminRescheduleSessionList(chatId, business, Number(match[1]), result.id)`; and `menuAction.startsWith('clients:bk_resch_exec:')` — same extraction pattern via `/^clients:bk_resch_exec:(\d+)$/`, calling `handleAdminRescheduleExecute(chatId, business, Number(match[1]), result.id)`.
  </action>
  <verify>
    <automated>npx tsc --noEmit</automated>
  </verify>
  <done>showAdminRescheduleDateList, showAdminRescheduleSessionList, handleAdminRescheduleExecute are exported from admin-menu.ts; all 4 new dispatcher cases (bk_resch_date, bk_resch_noop, bk_resch_pick:, bk_resch_exec:) are wired; tsc --noEmit is clean (tests added in Task 5).</done>
</task>

<task type="auto" tdd="true">
  <name>Task 5: Tests for admin reschedule flow</name>
  <files>tests/admin-menu.test.ts</files>
  <behavior>
    - showAdminRescheduleDateList on a booking with sessionInstanceId null sends the "μόνο για κρατήσεις μαθημάτων" fallback message and builds no date grid.
    - showAdminRescheduleDateList on a booking not found sends "Η κράτηση δεν βρέθηκε." with only a back button.
    - handleAdminRescheduleExecute on success calls bookSessionInstance with null as the activeMembership argument and 'confirmed' as the initialStatus argument (proves credit-neutral, immediate-apply behavior).
    - handleAdminRescheduleExecute on success calls linkRescheduledBooking and never calls restoreCredit (proves no double-deduction and no incorrect refund).
    - handleAdminRescheduleExecute on success calls updateBookingStatusIfActive for the original booking id and, when the returned row has a sessionInstanceId, calls releaseSessionCapacity with it exactly once.
    - handleAdminRescheduleExecute notifies the client via botTokenStore.run + sendTelegramMessage with the new session's date/time.
    - handleAdminRescheduleExecute, when bookSessionInstance resolves status 'full' or 'conflict', sends a failure message, leaves the original booking's status update (updateBookingStatusIfActive) uncalled, and never calls releaseSessionCapacity.
    - handleAdminRescheduleExecute, when updateBookingStatusIfActive resolves null for the supersede step (simulating a race/duplicate tap), never calls releaseSessionCapacity a second time.
  </behavior>
  <action>
In tests/admin-menu.test.ts, extend the existing import from '../src/telegram/handlers/admin-menu' to also import `showAdminRescheduleDateList, showAdminRescheduleSessionList, handleAdminRescheduleExecute`. Add a new `jest.mock('../src/calendar/confirmation')` near the existing `jest.mock('../src/calendar/sync')` line (this module is not yet mocked anywhere in this file and `processBookingConfirmedForCalendar` must not hit real Google Calendar/DB code in tests).

Add a new `describe('TEST GROUP 7: admin reschedule flow', () => { ... })` block after TEST GROUP 6, with its own `beforeEach` resetting mocks and setting sensible default `mockResolvedValue`s (`bookSessionInstance` resolving `{ status: 'success', bookingId: 999 }` by default, `findSessionInstanceById` resolving a session fixture, `findBookingById` resolving a booking fixture with a non-null `sessionInstanceId`, `updateBookingStatusIfActive` resolving the superseded booking row). Write one test per &lt;behavior&gt; item above, asserting call args/counts on `bookSessionInstance`, `linkRescheduledBooking`, `restoreCredit`, `updateBookingStatusIfActive`, `releaseSessionCapacity`, and `sendTelegramMessage` exactly as TEST GROUP 6's cancel-flow tests do for their own assertions. For the "full/conflict" test, mock `bookSessionInstance` to resolve `{ status: 'full' }` and assert `updateBookingStatusIfActive` and `releaseSessionCapacity` are never called (proves the original booking is left untouched on failure).
  </action>
  <verify>
    <automated>npx jest --testPathPattern="tests/admin-menu.test.ts" -t "TEST GROUP 7"</automated>
  </verify>
  <done>TEST GROUP 7 exists covering every &lt;behavior&gt; item and all its tests pass; running the full file once (`npx jest --testPathPattern="tests/admin-menu.test.ts"`) shows zero failures across every TEST GROUP; `npx tsc --noEmit` is clean.</done>
</task>

</tasks>

<threat_model>
## Trust Boundaries

| Boundary | Description |
|----------|--------------|
| Telegram admin client -> webhook | `callback_query.data` is fully attacker-controllable input (any Telegram user can POST a crafted update, not only real button taps) — same boundary every existing `menu:` callback arm in admin-menu.ts already defends against. The new `menu:clients:bookings/bk_cancel_*/bk_resch_*` arms cross this same boundary. |
| Telegram message `from` -> DB | `from.first_name`/`from.last_name` are attacker-controllable free text (any Telegram user sets their own profile name) — stored as-is in `clientName` and later rendered back to the owner; no new injection surface versus the existing first_name-only capture (same column, same downstream renderers). |

## STRIDE Threat Register

| Threat ID | Category | Component | Severity | Disposition | Mitigation Plan |
|-----------|----------|-----------|----------|-------------|-----------------|
| T-fei-01 | Tampering | menu:clients:bookings / bk_cancel_* / bk_resch_* callback arms (admin-menu.ts) | high | mitigate | Every handler re-derives the booking/relationship row scoped by business.id (findBookingById / findClientBusinessRelationshipById + explicit businessId check) before reading or mutating; the actual cancel/supersede mutation additionally goes through updateBookingStatusIfActive's businessId-scoped WHERE clause as a second, atomic guard — a forged id from another business's data can neither be read nor mutated. |
| T-fei-02 | Tampering | duplicate/redelivered tap on bk_cancel_yes or bk_resch_exec | medium | mitigate | updateBookingStatusIfActive is a compare-and-swap (only transitions a row currently in pending_owner_approval/confirmed). A second concurrent or Telegram-redelivered tap finds no matching row, returns null, and releaseSessionCapacity is skipped — preventing the double-capacity-release bug class the task description explicitly calls out as previously fixed and since lost. |
| T-fei-03 | Information Disclosure | client notification text on admin cancel/reschedule | low | accept | The message discloses only the client's own booking's date/time back to that same client — identical exposure level to every existing client-facing cancellation/reschedule notification already sent elsewhere in this codebase. |
| T-fei-04 | Denial of Service | showClientBookingsList / showAdminRescheduleSessionList list rendering | low | accept | Both lists are capped at 10 rows (matching the existing showCancelBookingList/showCancelClassListForDate convention) and the underlying listClientBookings/listSessions queries are already businessId- and date-bounded. |
| T-fei-05 | Tampering | buildClientDisplayName input (Telegram from.first_name/last_name) | low | accept | Free-text client-controlled values were already stored and rendered via this exact column before this change (first_name-only); combining in last_name does not introduce a new trust boundary, only a longer string from the same already-trusted-as-display-text source. |

</threat_model>

<verification>
Run, in order: `npx tsc --noEmit` (full project compiles after every task); `npx jest --testPathPattern="tests/telegram-webhook.test.ts" -t "buildClientDisplayName"` (Task 1); `npx jest --testPathPattern="tests/admin-menu.test.ts" -t "TEST GROUP 6"` (Task 3); `npx jest --testPathPattern="tests/admin-menu.test.ts" -t "TEST GROUP 7"` (Task 5). Do not run a bare `npm test` or a multi-file regex pattern — this machine crashes on the full suite; run these targeted single-file patterns individually.
</verification>

<success_criteria>
- Admin Πελάτες list and per-client screen show "First Last" when Telegram supplies a surname, with no trailing space and never the string "undefined"; pre-existing first-name-only rows keep working.
- Κρατήσεις button on the per-client screen lists active bookings with Ακύρωση/Αλλαγή per booking.
- Admin cancel applies immediately, guards capacity release behind sessionInstanceId !== null, restores credit idempotently, best-effort clears the Calendar event, and notifies the client.
- Admin reschedule applies immediately to a newly-picked session instance, never double-deducts credit, releases the old instance's capacity exactly once even under a duplicate tap, best-effort syncs Calendar, and notifies the client.
- Every admin booking action is scoped to business.id end-to-end; no forged id from another tenant is readable or actionable.
- All 4 targeted test runs listed in &lt;verification&gt; pass; `npx tsc --noEmit` is clean.
</success_criteria>

<output>
Create `.planning/quick/261205-fei-admin-client-surnames-and-full-booking-c/261205-fei-SUMMARY.md` when done.
</output>

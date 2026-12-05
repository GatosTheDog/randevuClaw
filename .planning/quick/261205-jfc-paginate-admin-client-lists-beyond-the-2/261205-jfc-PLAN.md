---
phase: 261205-jfc
plan: 1
type: execute
wave: 1
depends_on: []
files_modified:
  - src/telegram/handlers/admin-menu.ts
  - tests/admin-menu.test.ts
autonomous: true
requirements: [R1, R2, R3, R4]
---

<objective>
Replace the hard 20-row cap on both admin client lists — `showClientsList` (`/clients`, `menu:clients`) and the notify-clients list `showNotifyClientList` (`menu:notify:select`) — with real pagination: a shared `CLIENT_LIST_PAGE_SIZE` constant (20, unchanged), Greek «Προηγούμενα»/«Επόμενα» nav buttons that only render the direction that actually exists, a header showing the current range and total (e.g. `Πελάτες (21-37 από 37)`), and safe clamping of stale/out-of-range page numbers. The owner currently cannot reach roughly half of their 37 real clients; this closes that gap for good instead of telling them to "contact us for the full list."

**Deliberate call on in-place editing vs. fresh message (per task brief):** this plan sends a fresh message on every page tap rather than editing the existing message in place. The 261008-p3x bitmask date picker's in-place pattern only ever edits the *keyboard* via `editTelegramMessageReplyMarkup` (`src/telegram/client.ts`) — there is no `editMessageText` helper anywhere in this codebase, and the picker's message text never changes between toggles (only checkmarks do). Pagination's header text MUST change per page (range + total), which `editTelegramMessageReplyMarkup` cannot do — it only ever touches `reply_markup`, never the message body. Building and wiring a new Telegram `editMessageText` API wrapper (plus auditing every other call site that might now expect text to stay static) is disproportionate to a quick task whose core problem is "can't reach clients 21+", not "too many messages in the chat." Sending a fresh message per page tap is also exactly what the webhook's existing keyboard-clear logic in `src/webhooks/telegram.ts` (the `'menuAction' in parsed` branch, lines ~1169-1190) already does unconditionally for every `menu:` callback today — so this plan requires **zero changes to `src/webhooks/telegram.ts`**: the old message's keyboard gets cleared, then the new page is sent as a new message below it, identical to how every other admin-menu list transition already behaves (e.g. tapping into Κρατήσεις, Ρυθμίσεις, etc.).

**No new parsing needed either.** `src/webhooks/telegram.ts`'s existing `menu:` regex (`^menu:([\w:]+?)(?::(\d+))?$`) already captures a single trailing numeric id with a lazy multi-segment action group — the exact mechanism already used for `menu:clients:balance:<id>`, `menu:classes:cancel_date:<id>`, etc. A callback of `menu:clients:page:2` parses to `{ menuAction: 'clients:page', id: 2 }` and `menu:notify:select_page:2` parses to `{ menuAction: 'notify:select_page', id: 2 }` with the exact same regex already in production — no regex change, no new `MenuCallbackResult` shape.

Purpose: the owner reported this directly — 37 real clients on business 3, hard-capped at 20 visible, no path to the rest.
Output: updated `src/telegram/handlers/admin-menu.ts` (shared pagination helpers + both list functions + two new dispatcher cases), updated `tests/admin-menu.test.ts` (pagination coverage for both lists).
</objective>

<execution_context>
@$HOME/.claude/gsd-core/workflows/execute-plan.md
@$HOME/.claude/gsd-core/templates/summary.md
</execution_context>

<context>
@.planning/PROJECT.md
@.planning/ROADMAP.md
@.planning/STATE.md

@src/telegram/handlers/admin-menu.ts
@src/webhooks/telegram.ts
@src/telegram/client.ts
@src/billing/queries.ts
@tests/admin-menu.test.ts
</context>

<tasks>

<task type="auto">
  <name>Task 1: Shared pagination helpers + paginate showClientsList (R1, R3)</name>
  <files>src/telegram/handlers/admin-menu.ts</files>
  <action>
In src/telegram/handlers/admin-menu.ts, directly above the existing `showClientsList` function (Plan 17-04 section, around line 591), add a new block: a module constant `const CLIENT_LIST_PAGE_SIZE = 20;` and two private helper functions, documented with a comment crediting quick task 261205-jfc and explaining they are shared by both `showClientsList` and `showNotifyClientList` so the two lists can never drift out of step.

First helper, `paginateClientList<T>(items: T[], requestedPage: number)`, returns `{ pageItems: T[]; page: number; totalPages: number; startIndex: number }`. Implementation: `totalPages = Math.max(1, Math.ceil(items.length / CLIENT_LIST_PAGE_SIZE))`; `page = Math.min(Math.max(requestedPage, 1), totalPages)` (this is the full clamp — handles zero, negative, and too-large page numbers in one expression, so a stale/out-of-range page from an old message's button always resolves to a valid, non-empty page instead of erroring or rendering empty); `startIndex = (page - 1) * CLIENT_LIST_PAGE_SIZE`; `pageItems = items.slice(startIndex, startIndex + CLIENT_LIST_PAGE_SIZE)`.

Second helper, `buildPageNavRow(menuActionPrefix: string, page: number, totalPages: number): InlineKeyboard[number] | null`, builds the nav button row. Start with `const row: InlineKeyboard[number] = [];`. If `page > 1`, build `` `menu:${menuActionPrefix}:${page - 1}` ``, run it through `assertCallbackDataSize`, and push `{ text: '« Προηγούμενα', callback_data: prevData }`. If `page < totalPages`, build `` `menu:${menuActionPrefix}:${page + 1}` ``, assert its size, and push `{ text: 'Επόμενα »', callback_data: nextData }`. Return `row.length > 0 ? row : null` — a business whose client count fits on one page gets `totalPages === 1`, both conditions are false, and this returns null, so no nav row is ever added. This is also what guarantees a dead "next" button never renders on the last page and a dead "previous" never renders on the first.

Now rewrite `showClientsList(chatId: string, business: Business, page = 1): Promise<void>` (the new `page` parameter defaults to 1 so the existing `case menuAction === 'clients':` dispatcher call site — which calls it with no third argument — keeps behaving exactly as before). Keep the existing empty-state branch (`clients.length === 0` → the existing "Δεν υπάρχουν εγγεγραμμένοι πελάτες ακόμη." message with just the back button) completely unchanged. After that branch, call `const { pageItems, page: clampedPage, totalPages, startIndex } = paginateClientList(clients, page);`. Build the header as `` `Πελάτες (${startIndex + 1}-${startIndex + pageItems.length} από ${clients.length}):` `` — this fully replaces the old two-line header (the `Math.min(clients.length, 20)` count line plus the `overLimit` dead-end sentence appended via string concatenation). Delete that entire old dead-end sentence and the `overLimit`/`capped` variables that fed it — there is no condition left for it to serve once every client is reachable via paging.

Keep the batched `getActiveMembershipsForBusiness` call exactly where it is (still the single pre-loop lookup, never per-client), and keep the per-client keyboard-row mapping logic (the ⚠️0/∞/(N) suffix derivation and the `menu:clients:balance:<id>` callback_data) byte-for-byte identical, except map over `pageItems` instead of the old `capped` array. After building that keyboard array, call `const navRow = buildPageNavRow('clients:page', clampedPage, totalPages); if (navRow) keyboard.push(navRow);` before the existing final `keyboard.push([{ text: BACK_MENU_LABELS.ADMIN, callback_data: 'menu:root' }]);` line (unchanged). Send via the existing `sendTelegramMessageWithKeyboard(chatId, headerText, keyboard)` call, unchanged in shape.

Finally, add one new dispatcher case to `handleMenuCallback`'s switch, placed directly after the existing `case menuAction === 'clients':` case (around line 1795-1797): `case menuAction === 'clients:page': { await showClientsList(chatId, business, result.id ?? 1); break; }`. No `result.id === undefined` error message here (unlike id-requiring cases like `clients:balance`) — a missing/malformed page number degrades gracefully to page 1 rather than showing an error, consistent with the "never error on a stale page" requirement.
  </action>
  <verify>
    <automated>npx tsc --noEmit</automated>
  </verify>
  <done>CLIENT_LIST_PAGE_SIZE, paginateClientList, and buildPageNavRow exist in admin-menu.ts; showClientsList accepts an optional page parameter, renders an accurate range+total header, shows only the nav directions that exist, clamps out-of-range pages, and no longer contains the old dead-end sentence or the capped/overLimit variables; the remaining-sessions annotation, per-client balance callback, and back button are all unchanged; the batched membership lookup still runs exactly once per call; the new 'clients:page' dispatcher case is wired; `npx tsc --noEmit` is clean (tests added in Task 3).</done>
</task>

<task type="auto">
  <name>Task 2: Paginate showNotifyClientList (R2, R3)</name>
  <files>src/telegram/handlers/admin-menu.ts</files>
  <action>
In src/telegram/handlers/admin-menu.ts, rewrite `showNotifyClientList(chatId: string, business: Business, page = 1): Promise<void>` (same default-page pattern as Task 1, so the existing `case menuAction === 'notify:select':` call site, which passes no third argument, keeps working unchanged). Keep the existing `backButton` construction, the `getAllClientsForBusiness` call, the `getActiveMembershipsForBusiness` call, and the `withMembership` filter (`clients.filter((c) => membershipsByPhone.has(c.senderPhone))`) exactly as they are — this filter must still run on the FULL client list before pagination, never on an already-paged slice, or clients with memberships could silently disappear from later pages.

Replace the existing `capped = withMembership.slice(0, 20)` line and the `if (capped.length === 0)` empty-state check with a check directly on `withMembership.length === 0` (same effective condition, since `capped` was always a slice of `withMembership`) — keep the exact same "Δεν υπάρχουν πελάτες με ενεργή συνδρομή." message and `[[backButton]]` keyboard for that branch, unchanged.

After the empty-state check, call `const { pageItems, page: clampedPage, totalPages, startIndex } = paginateClientList(withMembership, page);` (reusing Task 1's helper — no new pagination logic here). Keep the per-client keyboard-row mapping (the sessions-remaining text, the `menu:notify:client_confirm:<id>` callback_data, the expiry-date formatting via `formatExpiryDateGreek`) byte-for-byte identical except mapping over `pageItems` instead of `capped`. After that, call `const navRow = buildPageNavRow('notify:select_page', clampedPage, totalPages); if (navRow) keyboard.push(navRow);` before the existing `keyboard.push([backButton]);` line.

Replace the old header line (`` `Επίλεξε πελάτη (${capped.length}${withMembership.length > 20 ? ` από ${withMembership.length}` : ''}):` ``) with the same range+total shape Task 1 used: `` `Επίλεξε πελάτη (${startIndex + 1}-${startIndex + pageItems.length} από ${withMembership.length}):` ``. Send via the existing `sendTelegramMessageWithKeyboard` call, unchanged in shape.

Add one new dispatcher case to `handleMenuCallback`'s switch, placed directly after the existing `case menuAction === 'notify:select':` case: `case menuAction === 'notify:select_page': { await showNotifyClientList(chatId, business, result.id ?? 1); break; }` — same graceful-degrade-to-page-1 behavior as Task 1's `clients:page` case, no error message for a missing id.
  </action>
  <verify>
    <automated>npx tsc --noEmit</automated>
  </verify>
  <done>showNotifyClientList accepts an optional page parameter, filters to active-membership clients on the FULL list before paginating, renders an accurate range+total header, shows only the nav directions that exist, clamps out-of-range pages, and the sessions-remaining/expiry text per client plus the back button are all unchanged; the new 'notify:select_page' dispatcher case is wired; `npx tsc --noEmit` is clean (tests added in Task 3).</done>
</task>

<task type="auto" tdd="true">
  <name>Task 3: Pagination test coverage for both lists (R4)</name>
  <files>tests/admin-menu.test.ts</files>
  <behavior>
    - showClientsList: first page (25 total clients, default page) shows a 20-row slice, an «Επόμενα» nav row with callback_data menu:clients:page:2, and no «Προηγούμενα» button.
    - showClientsList: page 2 of the same 25 clients shows the remaining 5-row slice, a «Προηγούμενα» nav row with callback_data menu:clients:page:1, and no «Επόμενα» button.
    - showClientsList: header text is exactly "Πελάτες (1-20 από 25):" on page 1 and "Πελάτες (21-25 από 25):" on page 2.
    - showClientsList: a business with 5 total clients (fewer than one page) renders zero nav buttons — only client rows plus the back row.
    - showClientsList: requesting an out-of-range page (e.g. page 99 against only 5 clients, or page 0) clamps to the single valid page and renders it without error or an empty list.
    - handleMenuCallback: a 'clients:page' menuAction with id 2 routes through to the page-2 slice/header (proves the dispatcher wiring, not just the function in isolation).
    - showNotifyClientList: of 25 clients all with active memberships, page 1 shows a 20-row slice with an «Επόμενα» nav row (callback_data menu:notify:select_page:2) and no «Προηγούμενα»; page 2 shows the remaining 5 with «Προηγούμενα» (callback_data menu:notify:select_page:1) and no «Επόμενα».
    - showNotifyClientList: header text is exactly "Επίλεξε πελάτη (1-20 από 25):" on page 1.
    - showNotifyClientList: a client list with fewer than one page's worth of active-membership clients renders zero nav buttons.
    - handleMenuCallback: a 'notify:select_page' menuAction with id 2 routes through to the page-2 slice.
  </behavior>
  <action>
In tests/admin-menu.test.ts, no new `jest.mock(...)` registrations are needed — `../src/billing/queries` (which provides `getAllClientsForBusiness` and `getActiveMembershipsForBusiness`) and `../src/telegram/client` (which provides `sendTelegramMessageWithKeyboard`) are already mocked at the top of this file, and `handleMenuCallback` is already imported.

Add a small local helper near the top of the new describe block(s) that builds N client fixtures, e.g. a function returning `Array.from({ length: n }, (_, i) => ({ clientBusinessRelationshipId: i + 1, clientName: 'Client' + (i + 1), senderPhone: '301' + (i + 1) }))`, to avoid repeating 25-element literals across tests.

Add a new `describe('showClientsList — pagination (quick 261205-jfc)', () => { ... })` block after the existing `describe('showClientsList — remaining-slots annotation (Phase 30)', ...)` block, with a `beforeEach` that `jest.clearAllMocks()`s and sets `telegramClient.sendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 2 })` the same way the neighboring block does. For every pagination test, mock `billingQueries.getAllClientsForBusiness` to resolve the N-client fixture array and `billingQueries.getActiveMembershipsForBusiness` to resolve `new Map()` (memberships are irrelevant to pagination correctness — already covered by the neighboring annotation test group). Read the keyboard via `(telegramClient.sendTelegramMessageWithKeyboard as jest.Mock).mock.calls[0][2]` (the third positional arg) and the header text via `.mock.calls[0][1]` (the second positional arg), matching this file's existing convention. For the "first page" test, call `await showClientsList('123', mockBusiness);` (no page arg — proves the default) with a 25-client fixture, then assert `keyboard.length === 22` (20 client rows + 1 nav row + 1 back row) and `keyboard[20]` deep-equals `[{ text: 'Επόμενα »', callback_data: 'menu:clients:page:2' }]`. For "page 2", call `await showClientsList('123', mockBusiness, 2);` with the same 25-client fixture, assert `keyboard.length === 7` (5 + nav + back) and `keyboard[5]` deep-equals `[{ text: '« Προηγούμενα', callback_data: 'menu:clients:page:1' }]`. For the header-text test, assert the second positional arg equals the exact strings given in the &lt;behavior&gt; block for page 1 and (via a second `showClientsList` call) page 2. For "fewer than one page", mock a 5-client fixture, call with no page arg, and assert `keyboard.length === 6` (5 + back only — no nav row at index 5 containing "Επόμενα" or "Προηγούμενα" text). For "out-of-range clamps", mock the same 5-client fixture, call `await showClientsList('123', mockBusiness, 99);`, and assert the header text equals "Πελάτες (1-5 από 5):" (clamped to the only valid page) with no thrown error — this exact-equality assertion also doubles as proof the old dead-end sentence is gone, since any leftover trailing text would break an exact match. For the `handleMenuCallback` dispatch test, call `await handleMenuCallback({ menuAction: 'clients:page', id: 2 }, mockBusiness, '123');` with the 25-client fixture mocked, and assert the header text equals "Πελάτες (21-25 από 25):" — proving the dispatcher case routes the id through correctly.

Add a second new `describe('showNotifyClientList — pagination (quick 261205-jfc)', () => { ... })` block after the existing `describe('showNotifyClientList — single-client path, step 1', ...)` block, same `beforeEach` shape. For each test, mock `getAllClientsForBusiness` to resolve the N-client fixture and `getActiveMembershipsForBusiness` to resolve a `Map` built from that SAME fixture so every client has an active membership (e.g. `new Map(fixture.map((c) => [c.senderPhone, { sessionsRemaining: 5, expiresAt: new Date('2030-01-01') }]))`) — this keeps `withMembership` equal to the full fixture so the pagination math is directly comparable to the showClientsList tests above. Mirror the same page-1/page-2/header/fewer-than-one-page assertions as the showClientsList block, substituting the `menu:notify:select_page:` callback_data prefix and the `` `Επίλεξε πελάτη (${range} από ${total}):` `` header shape. For the dispatch test, call `await handleMenuCallback({ menuAction: 'notify:select_page', id: 2 }, mockBusiness, '123');` and assert the page-2 slice/header.
  </action>
  <verify>
    <automated>npx jest --testPathPattern="tests/admin-menu.test.ts" -t "pagination"</automated>
  </verify>
  <done>Both new describe blocks exist, every &lt;behavior&gt; item above has a passing test, no existing describe block in this file was modified, and `npx jest --testPathPattern="tests/admin-menu.test.ts" -t "pagination"` passes with zero failures; `npx tsc --noEmit` remains clean.</done>
</task>

</tasks>

<threat_model>
## Trust Boundaries

| Boundary | Description |
|----------|--------------|
| Telegram admin client -> webhook | `callback_query.data` is fully attacker-controllable input — the new `menu:clients:page:<N>` and `menu:notify:select_page:<N>` arms cross this same boundary every existing `menu:` arm already defends against (owner-only guard via `isSenderOwner` runs upstream in `src/webhooks/telegram.ts` before any menuAction branch, including these two, is ever reached). |

## STRIDE Threat Register

| Threat ID | Category | Component | Severity | Disposition | Mitigation Plan |
|-----------|----------|-----------|----------|-------------|-----------------|
| T-jfc-01 | Tampering | menu:clients:page:<N> / menu:notify:select_page:<N> page number | low | mitigate | `paginateClientList`'s `Math.min(Math.max(requestedPage, 1), totalPages)` clamp runs on every call before any array slice — a forged, stale, or out-of-range page number can only ever select a valid in-bounds page of the SAME already-business-scoped client list; it cannot select another tenant's data (the client array itself comes from `getAllClientsForBusiness(business.id)`, scoped before pagination ever runs) and cannot throw or render an out-of-bounds slice. |
| T-jfc-02 | Denial of Service | repeated page-tap spam | low | accept | Each tap is a single in-memory `Array.prototype.slice` over an already-fetched, already-bounded client list (same DB query cost as the unpaginated code before this change) — no new amplification vector versus the existing unpaginated cap. |

</threat_model>

<verification>
Run, in order: `npx tsc --noEmit` (full project compiles after every task); `npx jest --testPathPattern="tests/admin-menu.test.ts" -t "pagination"` (Task 3, single file, filtered). Do not run a bare `npm test` or a multi-file regex pattern — this machine crashes on the full suite; run this targeted single-file pattern only.
</verification>

<success_criteria>
- The owner can reach every client in both the Πελάτες list and the notify-clients list, regardless of total count — no more hard 20-row cap and no dead-end "contact us" message.
- Page size stays 20, now as a named `CLIENT_LIST_PAGE_SIZE` constant shared by both lists.
- Nav buttons only ever show the direction that actually exists; the header always shows an accurate current range and total.
- A stale/out-of-range page number (old message, deleted clients) always clamps to a valid page — never errors, never renders empty.
- Every existing behavior is preserved exactly: the ⚠️0/∞/(N) remaining-sessions annotation, the per-client `menu:clients:balance:<relId>` target, the back-to-menu button, the empty-client-list state, and the single batched `getActiveMembershipsForBusiness` call per render (no per-client query in the page loop).
- `npx tsc --noEmit` is clean and the targeted pagination test run passes with zero failures.
</success_criteria>

<output>
Create `.planning/quick/261205-jfc-paginate-admin-client-lists-beyond-the-2/261205-jfc-SUMMARY.md` when done.
</output>

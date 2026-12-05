---
phase: quick-261205-hqn
plan: 01
type: execute
wave: 1
depends_on: []
files_modified:
  - src/telegram/client.ts
  - src/database/queries.ts
  - scripts/backfill-client-names.ts
  - package.json
  - tests/backfill-client-names.test.ts
autonomous: true
requirements: [REQ-1, REQ-2, REQ-3]

must_haves:
  truths:
    - "Running the backfill tool in dry-run mode (default, no flag) prints every would-be client_name change with no database write; running it with --apply writes exactly those changes."
    - "Every client-business-relationship row for every business with a botToken gets its client_name re-derived from Telegram's current first_name/last_name/username via the same buildClientDisplayName() fallback chain the live webhook already uses."
    - "A client whose Telegram getChat call fails (blocked bot, deleted account, chat not found, rate limited) is skipped with a logged failure, and does not stop the remaining clients or businesses from being processed."
    - "A client_name is never overwritten with an empty/blank value, and is left untouched when the computed name equals what is already stored."
  artifacts:
    - "src/telegram/client.ts: exported getChat(chatId) using callTelegramApi('getChat', ...)"
    - "src/database/queries.ts: exported updateClientRelationshipName(businessId, relId, clientName) scoped by both ids"
    - "scripts/backfill-client-names.ts: exported runBackfill(apply, delayMs) + BackfillResult/BackfillChange types, require.main-guarded main(), dry-run default"
    - "package.json: backfill-client-names script entry"
    - "tests/backfill-client-names.test.ts: Telegram/DB fully mocked, covers name combination, no-overwrite-on-blank, and per-client failure resilience"
  key_links:
    - "runBackfill computes newName via the imported buildClientDisplayName (src/webhooks/telegram.ts) — never a second, divergent copy of that formatting logic."
    - "runBackfill wraps each business's getChat calls in one botTokenStore.run(business.botToken, ...) before calling the per-business-scoped getChat; updateClientRelationshipName's (relId, businessId) WHERE clause is the write-side cross-tenant guard."
---

<objective>
Quick task 261205-fei added `buildClientDisplayName()`, which combines Telegram `from.first_name` + `from.last_name` into `client_business_relationships.client_name`, but it only writes on a client's next inbound message — all 43 live rows are still first-name-only. This plan adds a one-off backfill tool that re-derives every existing client's full display name via Telegram's `getChat` API (works for any user who has ever messaged the bot) and patches `client_name` in place using the SAME `buildClientDisplayName()` helper the webhook already uses, so every downstream surface (admin client list/detail, Google Calendar event titles, owner booking notifications, membership-expiry reminders) shows the surname immediately rather than one client at a time.

Purpose: close the gap between "the fix is deployed" and "the owner actually sees surnames" without waiting on 43 separate client messages.

Output: a new `getChat` helper in `src/telegram/client.ts` (REQ-1), a new dry-run-by-default `scripts/backfill-client-names.ts` tool wired into `package.json` (REQ-2), and `tests/backfill-client-names.test.ts` covering the script's name-combination, no-overwrite, and per-client-resilience behavior with the Telegram client fully mocked (REQ-3).
</objective>

<execution_context>
@$HOME/.claude/gsd-core/workflows/execute-plan.md
@$HOME/.claude/gsd-core/templates/summary.md
</execution_context>

<context>
@.planning/STATE.md

@src/telegram/client.ts
@src/webhooks/telegram.ts
@src/database/queries.ts
@src/billing/queries.ts
@scripts/apply-sql-migration.ts
@scripts/setup-google-calendar.ts
@tests/telegram-client.test.ts
@tests/admin-menu.test.ts
</context>

<tasks>

<task type="auto">
  <name>Task 1: Add getChat() Telegram helper and updateClientRelationshipName() query</name>
  <files>src/telegram/client.ts, src/database/queries.ts</files>
  <action>
In `src/telegram/client.ts`, add a new exported function `getChat(chatId: string): Promise<{ id: number; first_name?: string; last_name?: string; username?: string }>` placed directly after `editTelegramMessageReplyMarkup` (before the "Platform Bot Helpers" section comment). Implement it as a single `return callTelegramApi<{...}>('getChat', { chat_id: chatId });` call — do NOT introduce a second HTTP-call code path; it must go through the existing `callTelegramApi` (not `callTelegramApiDirect`), inheriting its existing `botTokenStore.getStore()` guard, `AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS)`, and ok/description error handling exactly as `sendTelegramMessage` already does. Document with a comment noting this returns Telegram's Chat object for a private chat with a user who has previously interacted with the bot (Telegram's documented `getChat` behavior), and that it is used by `scripts/backfill-client-names.ts` to re-derive a client's current first_name/last_name/username outside the normal webhook message flow. Do not add a direct-token variant (`callTelegramApiDirect`) — unlike `getMeBotInfo`/`registerBotWebhook`, every caller of `getChat` already has a business row (and therefore a `botTokenStore` context) available.

In `src/database/queries.ts`, add a new exported function `updateClientRelationshipName(businessId: number, relId: number, clientName: string): Promise<void>` placed directly after the existing `deleteClientBusinessRelationship` function. Implement as `getConn().update(clientBusinessRelationships).set({ clientName }).where(and(eq(clientBusinessRelationships.id, relId), eq(clientBusinessRelationships.businessId, businessId)))`. Document with a comment noting this is a scoped single-column UPDATE used by `scripts/backfill-client-names.ts`; the `businessId` condition in the WHERE clause is an ownership guard mirroring `deleteClientBusinessRelationship`'s own `(relId, businessId)` pattern — a `relId` belonging to a different business silently matches zero rows rather than throwing. No new imports are needed (`and`, `eq`, `getConn`, and `clientBusinessRelationships` are already imported in this file).
  </action>
  <verify>
    <automated>npx tsc --noEmit</automated>
  </verify>
  <done>getChat is exported from src/telegram/client.ts and calls callTelegramApi('getChat', { chat_id: chatId }); updateClientRelationshipName is exported from src/database/queries.ts and scopes its UPDATE by both relId and businessId; npx tsc --noEmit is clean; npx jest --testPathPattern="tests/telegram-client.test.ts" still passes (no regression in the file getChat was added to).</done>
</task>

<task type="auto">
  <name>Task 2: Build the dry-run-by-default backfill script</name>
  <files>scripts/backfill-client-names.ts, package.json</files>
  <action>
Create `scripts/backfill-client-names.ts` following the structure of `scripts/setup-google-calendar.ts` (testable exported core function, `if (require.main === module)` guard around `main()`, no top-level side effects on import) rather than `scripts/apply-sql-migration.ts`'s unconditional `void main();` — the core logic here must be importable and runnable from a test file without triggering `process.exit`.

Import `listAllBusinessIds, findBusinessById, updateClientRelationshipName` from `../src/database/queries`; `getAllClientsForBusiness` from `../src/billing/queries`; `getChat, botTokenStore` from `../src/telegram/client`; `buildClientDisplayName, TelegramFrom` from `../src/webhooks/telegram`; `logger` from `../src/utils/logger`. Do not call `dotenv.config()` directly in this script — importing `database/queries` already pulls in `src/config.ts`, which loads `.env.local`/`.env` itself (the same pattern `scripts/create-business.ts` and `scripts/setup-google-calendar.ts` already rely on).

Define a module-level `const DEFAULT_DELAY_MS = 350;` (conservative spacing well under Telegram's documented ~30 req/s ceiling for a one-off run over tens of clients) and a `function sleep(ms: number): Promise&lt;void&gt;` using `setTimeout`.

Define and export an `interface BackfillChange { businessId: number; businessName: string; relId: number; oldName: string | null; newName: string; }` and an `interface BackfillResult { updated: number; unchanged: number; failed: number; changes: BackfillChange[]; }`.

Export `async function runBackfill(apply: boolean, delayMs: number = DEFAULT_DELAY_MS): Promise&lt;BackfillResult&gt;` — the second parameter exists solely so tests can pass `0` and run fast without weakening the real default. Implementation: initialize `const result: BackfillResult = { updated: 0, unchanged: 0, failed: 0, changes: [] };`. Call `const businessIds = await listAllBusinessIds();` and loop over each `businessId`: `const business = await findBusinessById(businessId); if (!business || !business.botToken) continue;` (skip businesses with no bot token entirely — never call `getAllClientsForBusiness` or any Telegram API for them). Call `const clients = await getAllClientsForBusiness(business.id);` (uses `getConn()`, which falls back to the admin connection outside any `withBusinessContext` transaction — intentional for this cross-tenant maintenance script, the same pattern already used by `listAllBusinessIds` and the existing pollers).

Wrap the per-client loop for this business in ONE `await botTokenStore.run(business.botToken, async () => { ... });` call covering every client of that business (per-business token scoping, not per-client). Inside, `for (const client of clients) { ... }`: wrap each client's work in `try { ... } catch (err) { result.failed++; logger.warn({ businessId: business.id, relId: client.clientBusinessRelationshipId, err: err instanceof Error ? err.message : String(err) }, 'backfill-client-names: skipping client after error'); }` — a single client's error (blocked bot, deleted account, chat not found, rate limited — all surface as a thrown Error from `callTelegramApi`) must never propagate out of the loop. Inside the try: `const chat = await getChat(client.senderPhone);` (note: `senderPhone` stores the Telegram numeric user id, not a phone number); build `const from: TelegramFrom = { id: Number(client.senderPhone), first_name: chat.first_name, last_name: chat.last_name, username: chat.username };`; compute `const newName = buildClientDisplayName(from);` — reuse this exact imported function, never reimplement its fallback chain. If `!newName || !newName.trim() || newName === client.clientName`, increment `result.unchanged++` (this is both the "never overwrite with a blank value" guard and the "only update when it actually differs" guard — a falsy/blank `newName` and an unchanged value are both routed to the same no-op branch). Otherwise push a `BackfillChange` entry onto `result.changes` (with `oldName: client.clientName`), and when `apply` is true call `await updateClientRelationshipName(business.id, client.clientBusinessRelationshipId, newName);`, then increment `result.updated++`. After the try/catch (success or failure), `await sleep(delayMs);` before the next client.

Add a (non-exported) `function printReport(apply: boolean, result: BackfillResult): void` that `console.log`s a mode banner ("APPLY mode — rows were updated." vs "DRY-RUN mode — no rows were updated. Pass --apply to write."), then one line per `result.changes` entry in the form `` `  [${apply ? 'UPDATED' : 'WOULD UPDATE'}] business=${c.businessId} (${c.businessName}) rel=${c.relId}: "${c.oldName ?? ''}" -> "${c.newName}"` ``, then a final summary line `` `Summary: ${result.updated} ${apply ? 'updated' : 'would update'}, ${result.unchanged} unchanged, ${result.failed} failed.` ``. Never log or print a bot token or any other secret anywhere in this file — only business id/name, relationship id, and names are printed.

Add `async function main(): Promise&lt;void&gt;` that reads `const apply = process.argv.includes('--apply');`, calls `const result = await runBackfill(apply);`, calls `printReport(apply, result);`, and `process.exit(0);`. Guard its invocation with `if (require.main === module) { main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1); }); }` exactly like `scripts/setup-google-calendar.ts` does — this is what makes `runBackfill` safely importable from a test without triggering `process.exit`.

In `package.json`, add a new script entry `"backfill-client-names": "ts-node scripts/backfill-client-names.ts"` in the `scripts` block, placed after the existing `"create-business"` entry — matching that entry's direct `ts-node` invocation convention (no `db:` prefix, since `setup-calendar`/`create-business` establish that one-off operational scripts are named directly). Usage becomes `npm run backfill-client-names` (dry run) and `npm run backfill-client-names -- --apply` (writes).
  </action>
  <verify>
    <automated>npx tsc --noEmit</automated>
  </verify>
  <done>scripts/backfill-client-names.ts exists, exports runBackfill/BackfillResult/BackfillChange, guards main() behind require.main === module, defaults to dry-run (no DB write unless apply=true), wraps each business's Telegram calls in one botTokenStore.run, catches and tallies per-client failures without aborting the loop, never overwrites client_name with a blank/unchanged value, and never logs a bot token; package.json has a backfill-client-names script entry; npx tsc --noEmit is clean.</done>
</task>

<task type="auto" tdd="true">
  <name>Task 3: Tests for the backfill script's core logic</name>
  <files>tests/backfill-client-names.test.ts</files>
  <behavior>
    - Combines first_name + last_name into one changed entry via the shared buildClientDisplayName helper (reusing its real fallback chain, not a reimplementation).
    - Falls back to first_name alone when Telegram returns no last_name, and records that as a change when it differs from the stored name.
    - A Telegram response with no first_name, last_name, or username (nothing usable) does NOT overwrite the existing stored name — counted as unchanged, updateClientRelationshipName never called.
    - A getChat failure for one client (e.g. "Forbidden: bot was blocked by the user") is caught, tallied as failed, and does not prevent the next client in the same business from being processed.
    - Dry-run (apply=false) never calls updateClientRelationshipName even when a change is detected; --apply (apply=true) calls it with the exact computed name.
    - Businesses with no botToken are skipped entirely — getAllClientsForBusiness is never called for them.
  </behavior>
  <action>
Create `tests/backfill-client-names.test.ts` following `tests/admin-menu.test.ts`'s mocking convention exactly: `jest.mock('../src/database/queries')`, `jest.mock('../src/billing/queries')`, and `jest.mock('../src/telegram/client')` as full auto-mocks at the top of the file (no real DB or network calls), then access each mocked module inside tests via `require('../src/...')` to set `mockResolvedValue`/`mockImplementation` per the existing codebase pattern — do not use `jest.doMock` (that pattern is reserved for the rare case elsewhere in this test suite that needs per-test module isolation via `jest.resetModules()`, not needed here). Import `runBackfill` from `'../scripts/backfill-client-names'` and the `Business` type from `'../src/database/queries'`. Pass `delayMs: 0` to every `runBackfill` call in this file so the suite runs fast without needing fake timers.

Define a `const BUSINESS: Business` fixture with a full field set matching the `Business` interface in `src/database/queries.ts` (copy the shape used by `mockBusiness` in `tests/admin-menu.test.ts`), with `botToken: 'test-bot-token'`.

In a `beforeEach`, call `jest.clearAllMocks()`, then set default mocks: `require('../src/database/queries').listAllBusinessIds.mockResolvedValue([1]);`, `require('../src/database/queries').findBusinessById.mockResolvedValue(BUSINESS);`, `require('../src/database/queries').updateClientRelationshipName.mockResolvedValue(undefined);`, and the required explicit call-through mock `require('../src/telegram/client').botTokenStore.run.mockImplementation((_token: string, fn: () => Promise&lt;unknown&gt;) => fn());` (Jest auto-mocking `AsyncLocalStorage.run` otherwise returns undefined and skips the callback body entirely — this exact gotcha is already documented in this codebase's STATE.md from Phase 04-05 and repeated throughout `tests/admin-menu.test.ts`).

Write one `test(...)` per &lt;behavior&gt; item above: set `require('../src/billing/queries').getAllClientsForBusiness` to resolve the relevant client rows (shape: `{ clientBusinessRelationshipId, clientName, senderPhone }`), set `require('../src/telegram/client').getChat` to resolve (or, for the failure case, `mockRejectedValueOnce` then `mockResolvedValueOnce` for a second client in the same business) the relevant Telegram chat shape (`{ id, first_name?, last_name?, username? }`), call `await runBackfill(false, 0)` (or `true` for the apply-mode assertion), and assert on the returned `BackfillResult`'s `updated`/`unchanged`/`failed`/`changes` fields plus, where relevant, `expect(require('../src/database/queries').updateClientRelationshipName).toHaveBeenCalledWith(...)` or `.not.toHaveBeenCalled()`. For the "skips businesses with no botToken" test, override `findBusinessById` to resolve `{ ...BUSINESS, botToken: null }` and assert `require('../src/billing/queries').getAllClientsForBusiness` was never called.
  </action>
  <verify>
    <automated>npx jest --testPathPattern="tests/backfill-client-names.test.ts"</automated>
  </verify>
  <done>tests/backfill-client-names.test.ts exists, mocks src/database/queries, src/billing/queries, and src/telegram/client (no real DB/network calls), covers every &lt;behavior&gt; item above, and all tests pass; npx tsc --noEmit remains clean.</done>
</task>

</tasks>

<threat_model>
## Trust Boundaries

| Boundary | Description |
|----------|--------------|
| Telegram getChat response -> DB | `first_name`/`last_name`/`username` returned by Telegram are attacker-controllable free text (any Telegram user sets their own profile fields) — stored as-is in `client_name` via the same `buildClientDisplayName` path the live webhook already trusts; no new injection surface versus the existing first-message capture. |
| Script operator -> production DB | This script runs with the admin `DATABASE_URL`/bot tokens outside any per-request scoping, and defaults to writing production data when `--apply` is passed. |

## STRIDE Threat Register

| Threat ID | Category | Component | Severity | Disposition | Mitigation Plan |
|-----------|----------|-----------|----------|-------------|-----------------|
| T-hqn-01 | Tampering | scripts/backfill-client-names.ts writing client_name | medium | mitigate | Dry-run is the default (no `--apply` flag = zero writes); every would-be change is printed before any write occurs; `updateClientRelationshipName` is scoped by both `relId` AND `businessId`, so a logic error can never cross-write another business's row. |
| T-hqn-02 | Denial of Service | Telegram API call volume across all businesses/clients | low | mitigate | `DEFAULT_DELAY_MS = 350` between calls (conservative versus Telegram's documented ~30 req/s) keeps this one-off, tens-of-clients run well clear of rate limits. |
| T-hqn-03 | Information Disclosure | console output / logs | low | mitigate | printReport and the per-client error log only ever include business id/name, relationship id, and client display names — the bot token is never read into a log or print statement anywhere in this file. |
| T-hqn-04 | Denial of Service | one client's Telegram error aborting the whole run | medium | mitigate | Each client's work is individually try/caught inside the per-business loop; a thrown error (blocked bot, deleted account, chat-not-found, rate-limited) increments `failed` and the loop continues to the next client. |

</threat_model>

<verification>
Run, in order: `npx tsc --noEmit` (full project compiles after every task); `npx jest --testPathPattern="tests/telegram-client.test.ts"` (Task 1, no regression); `npx jest --testPathPattern="tests/backfill-client-names.test.ts"` (Task 3). Do not run a bare `npm test` or a multi-file regex pattern — this machine crashes on the full suite; run these targeted single-file patterns individually.

Manual production run (after all tasks pass): `npm run backfill-client-names` (dry run — review the printed changes), then `npm run backfill-client-names -- --apply` (writes) once the dry-run output looks correct.
</verification>

<success_criteria>
- `getChat` exists in src/telegram/client.ts, follows callTelegramApi's exact error/timeout/botTokenStore pattern.
- `updateClientRelationshipName` exists in src/database/queries.ts, scoped by (relId, businessId).
- scripts/backfill-client-names.ts defaults to dry-run, reuses buildClientDisplayName (no duplicated formatting logic), wraps each business's Telegram calls in one botTokenStore.run, never overwrites client_name with a blank/unchanged value, tallies updated/unchanged/failed, continues past a single client's Telegram failure, and never logs a secret.
- package.json exposes a backfill-client-names script.
- tests/backfill-client-names.test.ts passes, covering name combination, no-overwrite-on-blank, and per-client-failure resilience, with Telegram and DB fully mocked.
- All targeted test runs listed in &lt;verification&gt; pass; npx tsc --noEmit is clean.
</success_criteria>

<output>
Create `.planning/quick/261205-hqn-backfill-existing-client-surnames-from-t/261205-hqn-SUMMARY.md` when done.
</output>

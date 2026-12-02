---
phase: quick-261202-rvs
plan: 01
type: execute
wave: 1
depends_on: []
files_modified:
  - src/database/db.ts
  - tests/db-connection-retry.test.ts
autonomous: true
requirements: []

must_haves:
  truths:
    - "When Neon free-tier compute auto-suspends and the first connection attempt after a webhook request transiently fails with 'Connection terminated unexpectedly', withConnectionRetry now waits through up to 4 backoff retries (~5.6s of added delay across 5 total attempts) instead of 2 (~1.1s), giving Neon's cold-start resume window materially more headroom before the error is allowed to propagate to a client."
    - "A non-transient error (e.g. a business-logic throw, a validation error) is still rethrown immediately on the very first failure, with zero retries and zero added delay — unchanged from before."
    - "The new retry budget stays bounded: total added delay (~5.6s) remains well under Telegram's webhook response window, and per-attempt connection time is still capped by the existing connectionTimeoutMillis=5000ms on both pools — this is not a multi-minute hang."
    - "tests/db-connection-retry.test.ts asserts the NEW default retry count (5 total attempts = 1 + 4 retries) and NEW default backoff delays ([300, 800, 1500, 3000]ms), not the old 2-retry/[300,800]ms behavior, so the suite would fail if the retry-budget change were ever silently reverted."
  artifacts:
    - "src/database/db.ts: withConnectionRetry's defaults changed to maxRetries=4, retryDelaysMs=[300, 800, 1500, 3000]; a new comment block above the function explains the 2026-12-02 incident recurrence and why these specific numbers were chosen."
    - "tests/db-connection-retry.test.ts: new test(s) in the withConnectionRetry describe block that call withConnectionRetry with NO override args and assert both the new attempt count and the new delay sequence."
  key_links:
    - "findBusinessByWebhookId / listAllBusinessIds (src/database/queries.ts) and runInTransaction's pool.connect() (src/database/db.ts) all call withConnectionRetry(() => ...) with no override args today, so raising the function's own defaults automatically raises the retry budget at all three existing call sites with zero changes to queries.ts or any caller."
---

<objective>
Increase `withConnectionRetry`'s default retry budget in `src/database/db.ts` from `maxRetries=2`/`[300, 800]`ms (~1.1s total, set in quick task 260831-e0z) to `maxRetries=4`/`[300, 800, 1500, 3000]`ms (~5.6s total), based on today's (2026-12-02) recurrence of the same Neon free-tier compute auto-suspend cold-start incident — confirmed via fly logs hitting `findBusinessByWebhookId` and `handleCallbackQuery` on the live client-booking path, and confirmed via `git diff` to be unrelated to any recent deploy. The old budget sometimes exhausted before Neon's resume window completed, propagating a generic Greek error to the client.

Purpose: Give Neon's cold-start resume window (commonly a few seconds, occasionally up to ~5-10s) more headroom to complete before `withConnectionRetry` gives up and rethrows, while staying safely bounded relative to this file's own `connectionTimeoutMillis`/`query_timeout`/`statement_timeout` values and well under Telegram's webhook response window — not a multi-minute hang.

Output: Updated `src/database/db.ts` (new defaults + rationale comment) and updated `tests/db-connection-retry.test.ts` (new assertions proving the new default attempt count and backoff sequence, replacing implicit reliance on the old values).
</objective>

<execution_context>
@$HOME/.claude/gsd-core/workflows/execute-plan.md
@$HOME/.claude/gsd-core/templates/summary.md
</execution_context>

<context>
@.planning/STATE.md

**Prior incident this plan extends (read before touching db.ts):**
`.planning/quick/260831-e0z-add-neon-cold-start-resilience-1-lightwe/260831-e0z-SUMMARY.md` — the original fix added `isTransientConnectionError` (matches the `'Connection terminated'` substring, direct or via `Error.cause` chain) and `withConnectionRetry` (default `maxRetries=2`, `[300, 800]`ms backoff), applied ONLY at three safe boundaries: `runInTransaction`'s bare `pool.connect()` (before any client is checked out, so a retry can never re-execute a transaction callback with side effects), and the two pure-read query functions `findBusinessByWebhookId`/`listAllBusinessIds`. **This plan changes ONLY `withConnectionRetry`'s default parameter values and its explanatory comment — it does not touch `isTransientConnectionError`, `runInTransaction`'s client-release logic, the Pool constructor configs, or any call site.** All three existing call sites (`src/database/queries.ts` lines 124 and 553, and `db.ts`'s own `runInTransaction`) call `withConnectionRetry(() => ...)` with no override arguments, so changing the function's own defaults raises the retry budget everywhere automatically with zero edits to `queries.ts`.

**src/database/db.ts current shape (read in full already, lines 113-132):** `withConnectionRetry<T>(fn: () => Promise<T>, maxRetries = 2, retryDelaysMs: number[] = [300, 800]): Promise<T>` loops `attempt` from 0 to `maxRetries` inclusive, calling `fn()` in a try/catch; on a transient error with attempts remaining it logs a warning and awaits `retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 0` ms via a `setTimeout`-wrapped Promise before looping again; on a non-transient error, or when `attempt === maxRetries`, it rethrows immediately. Directly above it (lines 81-94) sits a "Debug (neon-cold-start-connection-failures...)" comment block explaining the original incident and why the retry is scoped so narrowly — this plan's new comment should sit directly above `withConnectionRetry` itself, in the same explanatory style/density, and must NOT alter the existing block above `isTransientConnectionError`.

**Existing Pool timeouts in the same file (lines 23-25, 27-33, 61-67) — do not change these:** `DB_STATEMENT_TIMEOUT_MS = 10_000`, `DB_QUERY_TIMEOUT_MS = 12_000`, `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = 15_000`; both `pool` and `appPool` use `connectionTimeoutMillis: 5000`. The new retry budget's cumulative *delay* (~5.6s) stays well under these, and a real "Connection terminated" transient error is a fast socket reset (not a full `connectionTimeoutMillis` wait), so the realistic worst-case latency added by exhausting all 4 retries is far below a multi-minute hang.

**tests/db-connection-retry.test.ts current shape (read in full already):** All 5 `withConnectionRetry` tests pass explicit override arguments (`2, [0, 0]` or `0, [0, 0]`) — none currently call `withConnectionRetry` with zero override args, so none exercise or assert the function's own default values. This is the coverage gap this plan closes: after this plan, at least one test must call `withConnectionRetry(fn)` with no overrides and assert the NEW defaults (5 total attempts, `[300, 800, 1500, 3000]`ms backoff sequence) — matching the house pattern already used in `tests/db-keepalive-poller.test.ts`'s `'defaults to a 90000ms interval when called with no argument'` test, which asserts a default via a `jest.spyOn` on the global timer function rather than waiting out real delays.

@src/database/db.ts
@tests/db-connection-retry.test.ts
@tests/db-keepalive-poller.test.ts
</context>

<tasks>

<task type="auto">
  <name>Task 1: Raise withConnectionRetry's default retry budget + rationale comment</name>
  <files>src/database/db.ts</files>
  <action>
In `src/database/db.ts`, change `withConnectionRetry`'s signature (currently `export async function withConnectionRetry<T>(fn: () => Promise<T>, maxRetries = 2, retryDelaysMs: number[] = [300, 800]): Promise<T>`) so the defaults become `maxRetries = 4` and `retryDelaysMs: number[] = [300, 800, 1500, 3000]`. Do not change the function body (the attempt loop, the `isTransientConnectionError` gate, the rethrow-on-non-transient/attempts-exhausted branch, or the `logger.warn` call) — only the two default parameter values change.

Insert a new comment block directly above `export async function withConnectionRetry`, in the same explanatory style/density as the existing "Debug (neon-cold-start-connection-failures...)" block above `isTransientConnectionError` (do not edit that existing block). The new comment must explain: (1) this is a recurrence of the exact same incident on 2026-12-02 (quick task 261202-rvs), hitting `findBusinessByWebhookId` and the live client-booking path (`handleCallbackQuery`), confirmed via fly logs and via `git diff` showing zero recent changes to `db.ts`/`keepalive.ts` — i.e. not a regression, the same known cold-start issue recurring; (2) the original 260831-e0z budget (`maxRetries=2`, `[300, 800]`ms, ~1.1s total) was sometimes insufficient to outlast Neon's free-tier compute resume window (commonly a few seconds, occasionally up to ~5-10s), so retries exhausted and the error propagated to the client; (3) the new budget (`maxRetries=4`, `[300, 800, 1500, 3000]`ms, ~5.6s of added delay across 5 total attempts) gives more headroom while staying bounded — each attempt's own `pool.connect()`/query is still capped by `connectionTimeoutMillis` (5000ms, declared earlier in this file) and the existing `DB_QUERY_TIMEOUT_MS`/`DB_STATEMENT_TIMEOUT_MS`, and in practice a transient "Connection terminated" failure is a fast socket reset rather than a full timeout wait, so the realistic worst case stays well under a caller's own timeout expectations (e.g. Telegram's webhook retry/response window) — this is added delay, not a multi-minute hang.

Do not modify `isTransientConnectionError`, `runInTransaction`, the `Pool` constructor configs for `pool`/`appPool`, or any other function in this file. Do not modify `src/database/queries.ts` or any other file — both existing call sites (`findBusinessByWebhookId`, `listAllBusinessIds`) and `runInTransaction`'s own call all invoke `withConnectionRetry(() => ...)` with no override arguments today, so they pick up the new defaults automatically.
  </action>
  <verify>
    <automated>npx tsc --noEmit && npx jest --testPathPattern=db-connection-retry.test.ts --testTimeout=20000</automated>
  </verify>
  <done>withConnectionRetry's defaults are maxRetries=4 and retryDelaysMs=[300, 800, 1500, 3000]; a new rationale comment sits directly above the function explaining the 2026-12-02 recurrence and the chosen numbers; isTransientConnectionError, runInTransaction, and the Pool configs are byte-for-byte unchanged; tsc reports zero new errors; the pre-existing (not-yet-updated) test suite still passes since all its tests pass explicit override args unaffected by the default change.</done>
</task>

<task type="auto">
  <name>Task 2: Assert the new default retry budget in tests/db-connection-retry.test.ts</name>
  <files>tests/db-connection-retry.test.ts</files>
  <action>
In `tests/db-connection-retry.test.ts`, add two new tests inside the existing `describe('withConnectionRetry', ...)` block (do not remove or alter the 5 existing tests — they pass explicit override args and remain valid, generic-mechanism coverage that is unaffected by the default-value change made in Task 1).

Test A — "uses the new production defaults (maxRetries=4, backoff [300, 800, 1500, 3000]ms) when called with no override args, retrying 5 total attempts before giving up": spy on the global timer with `const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((cb: () => void) => { cb(); return 0 as unknown as NodeJS.Timeout; }) as typeof setTimeout);` so the test never actually waits out the real ~5.6s of delay (mirrors the existing default-assertion pattern already used in `tests/db-keepalive-poller.test.ts`'s `'defaults to a 90000ms interval when called with no argument'` test, which also spies on a global timer rather than letting real time pass). Build `const fn = jest.fn().mockRejectedValue(new Error('Connection terminated unexpectedly'));` and call `withConnectionRetry(fn)` with NO second/third argument (so production defaults apply). Assert it rejects with that same error, assert `fn` was called exactly 5 times (1 initial attempt + 4 retries), and assert the delays actually requested match the new schedule in order: `expect(setTimeoutSpy.mock.calls.map((call) => call[1])).toEqual([300, 800, 1500, 3000]);`. Restore the spy at the end of the test (`setTimeoutSpy.mockRestore();`) so it does not leak into other tests in this file that rely on real (near-zero) delays.

Test B — "resolves on the first call with zero delay when fn always resolves, even using production defaults": `const fn = jest.fn().mockResolvedValue('ok'); await expect(withConnectionRetry(fn)).resolves.toBe('ok'); expect(fn).toHaveBeenCalledTimes(1);` — no override args, no timer spy needed since the success path never calls `setTimeout` at all. This proves the raised defaults don't change behavior on the (common) happy path.

After adding these, the file must contain zero remaining tests whose only coverage of `withConnectionRetry`'s behavior implicitly assumes the old 2-retry/[300,800]ms production defaults — Test A/B are the first tests in the file to exercise the no-override-args (production default) code path at all.
  </action>
  <verify>
    <automated>npx jest --testPathPattern=db-connection-retry.test.ts --testTimeout=20000</automated>
  </verify>
  <done>tests/db-connection-retry.test.ts has 7 withConnectionRetry tests total (5 pre-existing + Test A + Test B), all passing; Test A proves the production default is now maxRetries=4 with backoff [300, 800, 1500, 3000]ms (5 total fn calls, delays asserted in order); Test B proves the happy path is unaffected by the default change; no test in the file would still pass if the defaults were reverted to maxRetries=2/[300, 800].</done>
</task>

</tasks>

<threat_model>
## Trust Boundaries

| Boundary | Description |
|----------|-------------|
| Node process -> Neon Postgres (pool / appPool) | Internal DB connection layer, not user-facing input — but its availability gates every business's booking/onboarding/billing operation, so a resilience change here has wide blast radius. |

## STRIDE Threat Register

| Threat ID | Category | Component | Severity | Disposition | Mitigation Plan |
|-----------|----------|-----------|----------|-------------|-----------------|
| T-quick261202rvs-01 | Denial of Service | withConnectionRetry's raised retry budget | low | mitigate | Total added delay is fixed and bounded at ~5.6s (4 retries, [300, 800, 1500, 3000]ms) regardless of how many requests hit a cold Neon compute simultaneously; a persistent (non-cold-start) failure still surfaces after exhausting the schedule rather than retrying indefinitely, and non-transient errors still bypass the retry loop entirely with zero added delay. |
| T-quick261202rvs-02 | Denial of Service (caller-side pileup) | Webhook handlers awaiting a retried connection (findBusinessByWebhookId, handleCallbackQuery's DB reads, runInTransaction) | low | accept | ~5.6s of added worst-case latency per affected request is a deliberate, bounded trade-off to avoid a generic error reaching the client during a transient cold-start window; this stays well under Telegram's webhook response/retry window, and the existing per-pool connectionTimeoutMillis (5000ms)/query_timeout/statement_timeout values are unchanged, so no single attempt can hang indefinitely. |
</threat_model>

<verification>
Task 1's run confirms the new defaults compile cleanly and don't break the pre-existing override-based test suite (which is unaffected by a default-value-only change). Task 2's run re-confirms the same suite now additionally proves the new defaults themselves: exactly 5 total attempts and the exact `[300, 800, 1500, 3000]`ms backoff sequence are exercised when `withConnectionRetry` is called with no override arguments, plus the happy-path is unaffected. Only the single targeted `--testPathPattern=db-connection-retry.test.ts` run is used in both tasks (per project memory: never run the full `npm test` suite — machine crash risk), alongside `npx tsc --noEmit` in Task 1.
</verification>

<success_criteria>
- `withConnectionRetry` in `src/database/db.ts` defaults to `maxRetries=4` and `retryDelaysMs=[300, 800, 1500, 3000]` (~5.6s total added delay across 5 attempts), up from `maxRetries=2`/`[300, 800]` (~1.1s).
- A new comment directly above the function explains the 2026-12-02 incident recurrence and the rationale for the chosen numbers, in the same style as the existing comment block above `isTransientConnectionError`.
- `isTransientConnectionError`, `runInTransaction`'s client-release logic, and the `Pool` constructor configs (`connectionTimeoutMillis`, `statement_timeout`, `query_timeout`, `idle_in_transaction_session_timeout`) are completely unchanged.
- All three existing call sites (`findBusinessByWebhookId`, `listAllBusinessIds`, `runInTransaction`'s `pool.connect()`) automatically pick up the new, larger retry budget with zero edits to `src/database/queries.ts`.
- `tests/db-connection-retry.test.ts` asserts the new default attempt count (5) and the new default backoff sequence (`[300, 800, 1500, 3000]`ms) directly — the suite would fail if the retry-budget change were silently reverted.
- `npx tsc --noEmit` reports zero new errors; `npx jest --testPathPattern=db-connection-retry.test.ts` passes in full.
</success_criteria>

<output>
Create `.planning/quick/261202-rvs-increase-db-connection-retry-resilience-/261202-rvs-SUMMARY.md` when done
</output>

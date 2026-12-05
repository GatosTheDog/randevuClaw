# DB reliability: connection churn + transactions held across network I/O

**Created:** 2026-12-02
**Status:** queued (user asked to park this; investigation already complete)
**Priority:** high — causes user-visible "Παρουσιάστηκε πρόβλημα" errors during booking

## Context

Investigated 2026-12-02 after clients could not book. Three distinct problems found.
Root causes are confirmed, not hypothetical. Fix work itself is NOT yet done.

## 1. Connection churn (root cause of the connection-timeout errors)

`src/database/db.ts` sets `connectionTimeoutMillis: 5000` on both pools but never
sets `idleTimeoutMillis`, so node-postgres' **10 second** default applies. Every
connection is discarded 10s after use, so the app almost never reuses one — the
90s keep-alive poller opens a brand-new connection every cycle, as does every
webhook arriving >10s after the previous one.

Production errors originate at `pg-pool/index.js:45` = `connectionTimeoutMillis`
firing on a **new** connection attempt, not a stale reused one.

Empirically probed against the live Neon DB: idle connections survive **3s, 8s,
60s and 150s** on both the pooled and direct endpoints with no error (latency
51ms → 504ms). So the churn buys nothing and only maximises exposure to slow
connect windows. This also **disproves** the widely-cited claim that Neon's
PgBouncer drops idle connections at ~5s.

**Fix:** `idleTimeoutMillis: 0` (or ~300000), `keepAlive: true`,
`keepAliveInitialDelayMillis`, a small bounded `max`, and raise
`connectionTimeoutMillis` to ~10000.

Note: quick-261202-rvs (withConnectionRetry maxRetries 2→4) was shipped earlier
the same day and treats the *symptom*. Keep it, but it is not the fix.

## 2. Transactions held open across Telegram + Gemini calls

`withBusinessContext` (`src/database/queries.ts:135`) opens a real Postgres
transaction. `src/webhooks/telegram.ts:518` wraps `routeConversationMessage`
(which calls Gemini) inside it; `:452` and `:111` hold transactions across
Telegram API calls.

Production evidence: `withBusinessContext: exit` with `elapsedMs: 4317`;
`transaction failed/rolled back` caused by a *Telegram* error thrown inside the
DB transaction; handler totals of 13484/21488/22125 ms. `idle_in_transaction_session_timeout`
is 15s, so slow Gemini calls get killed by Postgres.

The owner-onboarding branch was already fixed for exactly this reason — see the
comment at `src/webhooks/telegram.ts:216`. The client free-chat path never got
the same treatment.

**Fix:** move Gemini/Telegram network calls outside `withBusinessContext`,
mirroring the owner-branch pattern.

## 3. RLS is inert (security posture, not an active leak)

Audited the live DB directly:
- RLS enabled on only **2 of 20** tables (`conversation_memory`, `google_oauth_states`).
  `bookings`, `businesses`, `memberships`, `session_instances` etc. all have RLS disabled.
- Production connects as `neondb_owner`, which has `rolbypassrls = true`.
- `randevuclaw_app` exists (`rolbypassrls = false`) but `DATABASE_APP_URL` is **not
  set in fly secrets**, and that role only holds grants on `conversation_memory`,
  so it could not be used today even if set.

Not currently leaking — business queries do filter in SQL (verified
`listClientBookings` uses `eq(bookings.businessId, businessId)`). But tenant
isolation rests entirely on every query remembering its WHERE clause, with no DB
safety net, while code comments describe it as "the security-critical RLS
configuration path".

**Fix:** decide one way or the other — either enable RLS on business tables and
actually use `randevuclaw_app` with proper grants, or drop the per-request
transaction wrapper and document app-level filtering as the real mechanism. The
current middle state pays the transaction cost for no isolation benefit.

## Provider migration — researched, recommendation is DO NOT migrate for this

Comparison done 2026-12-02. Migrating would not fix any of the above; the churn
problem reproduces on any provider. Fly Managed Postgres' $4 Developer tier
suspends after 15 min (worse than Neon). Cost-only options if desired later:
Crunchy Bridge Hobby-0 ~$9/mo (Frankfurt), DigitalOcean ~$15/mo (Amsterdam),
vs Neon always-on ~$19-21/mo. Revisit cost only AFTER fixes 1-2 land and are measured.

---

## RESOLVED 2026-12-05 — quick task 261205-k13

Defects 1 and 2 fixed, verified, deployed.

- `0ce6c4b` pool config: `idleTimeoutMillis=300000`, `keepAlive=true`,
  `keepAliveInitialDelayMillis=10000`, `max=5`, `connectionTimeoutMillis=10000`
  on both pools. `withConnectionRetry`/`isTransientConnectionError`/`runInTransaction`
  deliberately untouched.
- `b0838b0` client free-chat path split into pre-AI transaction → Gemini with NO
  transaction → post-AI transaction; each `executeTool` now opens its own short
  `withBusinessContext` (mirrors the owner-onboarding pattern).
- `1ded3ab` `/start` Telegram sends moved out of transaction; `answerCallbackQuery`
  now fires before `handleCallbackQuery`'s transaction opens — this was the literal
  cause of the "query is too old" rollbacks in the logs.
- `ac94e49` regression tests across 5 files (199 tests green).

Independently verified: all 7 must-haves confirmed against the real codebase,
`markTelegramUpdateProcessed` still runs exactly once per restructured path.

**Defect 3 (RLS inert) is NOT resolved** — deliberately deferred as a policy
decision, not a bug fix. RLS is still enabled on only 2 of 20 tables and the app
still connects as `neondb_owner` (`rolbypassrls = true`). Tenant isolation
continues to rest entirely on application-level `WHERE business_id` filters.

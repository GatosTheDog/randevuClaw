# Decide RLS policy: finish it, or drop the pretence

**Created:** 2026-12-05
**Status:** queued — policy decision, not a bug. No active data leak.
**Priority:** medium — raise to high before onboarding additional paying businesses.

## Current state (audited against the live Neon DB on 2026-12-05)

- RLS is enabled on **2 of 20** tables: `conversation_memory`, `google_oauth_states`.
  `bookings`, `businesses`, `memberships`, `session_instances`, `client_business_relationships`,
  `membership_ledger`, `services`, `business_hours`, `session_catalog` and the rest all have
  `relrowsecurity = false`.
- Production connects as **`neondb_owner`**, which has `rolbypassrls = true` — so RLS would be
  bypassed even where it is enabled.
- The `randevuclaw_app` role exists (`rolbypassrls = false`) but `DATABASE_APP_URL` is **not set
  in fly secrets**, and that role holds grants on `conversation_memory` only (4 privileges) — so
  it could not serve the app today even if wired up.

## Why this matters

`withBusinessContext` sets `app.current_business_id` via `set_config` on every request, and the
code comments call this "the security-critical RLS configuration path". In reality that variable
affects nothing for business data.

Tenant isolation therefore rests **entirely** on every query remembering its `WHERE business_id = ?`
clause. Spot-checked and currently correct (e.g. `listClientBookings` uses
`eq(bookings.businessId, businessId)`), so there is no leak today — but there is no database-level
safety net. One forgotten filter in one future query equals cross-business data exposure.

Note: quick task 261205-k13 (2026-12-05) deliberately left the `withBusinessContext` wrapper in
place while moving network I/O out of it, precisely so this decision stays open and separate.

## Options

1. **Finish it (recommended before multiple paying businesses).** Enable RLS on the business
   tables, write the per-table policies against `app.current_business_id`, grant
   `randevuclaw_app` what it needs, set `DATABASE_APP_URL` in fly secrets so `appPool` actually
   uses it. Consider `FORCE ROW LEVEL SECURITY` so even a table owner is subject to policies.
   Needs careful testing — the admin/owner paths and the pollers use the non-RLS `pool`, and
   `listAllBusinessIds` legitimately reads across tenants.
2. **Drop the pretence.** Remove the per-request transaction wrapper entirely, document
   application-level filtering as the real and only mechanism, and delete the misleading
   "security-critical RLS" comments. Faster requests, honest code, no safety net.
3. **Leave as-is.** Document the gap and revisit later.

The current middle state is the worst of all three: it pays the cost of a per-request transaction
and carries comments claiming a protection that does not exist.

## How to apply

Any schema work follows the existing convention: sequential plain SQL in `migrations/`
(0017 is the latest as of 2026-12-05), applied with
`npm run db:apply-sql -- migrations/<file>.sql`. Note the local `randevuclaw_test` Postgres has
been unreachable in recent sessions, so live-Neon-only application has been the fallback — record
whichever was done.

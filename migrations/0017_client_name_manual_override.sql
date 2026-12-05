-- Migration: 0017_client_name_manual_override.sql
-- Purpose: quick task 261205-i3x — admin "Μετονομασία" (rename) action +
-- Google Calendar event-title refresh.
--
-- client_business_relationships.name_manually_set: this flag lets the admin
-- "rename client" action (quick 261205-i3x) survive the existing D-04
-- auto-upsert in insertClientBusinessRelationship, which otherwise overwrites
-- client_name from Telegram's from.first_name/last_name on every inbound
-- client message. When true, the auto-upsert's onConflictDoUpdate CASE
-- expression preserves the existing (owner-set) client_name instead of
-- overwriting it with the latest Telegram display name; when false (default),
-- today's behavior is unchanged.
--
-- How to apply:
--   npm run db:apply-sql -- migrations/0017_client_name_manual_override.sql
--
-- Applies against BOTH the live Neon DB (DATABASE_URL from .env.local/.env)
-- and the local randevuclaw_test Postgres DB used by the integration suite
-- (same parity convention already documented for migration 0002 in STATE.md).
-- If the local Postgres instance is unreachable in the current environment,
-- the live-Neon apply is still the one that matters for production
-- correctness — see this task's SUMMARY for whether the local-DB apply was
-- possible in the environment this migration was authored in.
--
-- Idempotency: ADD COLUMN IF NOT EXISTS — safe to re-run.

ALTER TABLE client_business_relationships
  ADD COLUMN IF NOT EXISTS name_manually_set BOOLEAN NOT NULL DEFAULT false;

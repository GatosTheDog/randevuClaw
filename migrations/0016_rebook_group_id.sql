-- Migration: 0016_rebook_group_id.sql
-- Purpose: quick task 261102-az0 — rebook last month's recurring slots with
-- one batched owner approval.
--
-- bookings.rebook_group_id: nullable, audit-trail only, no FK. Every booking
-- created by one "rebook last month's recurring slots" client request carries
-- the SAME value (the batch's own anchor booking id), so one Telegram
-- callback (rbk:approve/reject:<groupId>) can resolve every booking in the
-- batch via findBookingsByRebookGroupId(businessId, rebookGroupId), letting
-- the owner approve/reject an entire batch of rebooked classes with exactly
-- ONE Έγκριση/Απόρριψη button pair, regardless of how many classes matched.
--
-- How to apply:
--   npm run db:apply-sql -- migrations/0016_rebook_group_id.sql
--
-- Applies against BOTH the live Neon DB (DATABASE_URL from .env.local/.env)
-- and the local randevuclaw_test Postgres DB used by the integration suite
-- (same parity convention already documented for migration 0002 in STATE.md).
-- If the local Postgres instance is unreachable in the current environment,
-- the live-Neon apply is still the one that matters for production
-- correctness — see this task's SUMMARY for whether the local-DB apply was
-- possible in the environment this migration was authored in.
--
-- Idempotency: ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS — safe
-- to re-run.

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS rebook_group_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_bookings_rebook_group_id
  ON bookings (business_id, rebook_group_id)
  WHERE rebook_group_id IS NOT NULL;

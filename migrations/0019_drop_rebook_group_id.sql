-- Migration: 0019_drop_rebook_group_id.sql
-- Purpose: Quick task 261222-g4h (Phase 0 deletion, brief section 12b,
--   R1) — the "rebook last month's recurring slots" subsystem is removed
--   in full (src/session/rebook-recurring.ts deleted, rbk: approve/reject
--   callbacks deleted, cmenu:rebook entry points deleted). A live-production
--   usage audit (brief 12b, queried 2026-12-22) confirmed 0 rows, 0 batches
--   ever used this column. This migration drops the column it added
--   (migration 0016_rebook_group_id.sql) and its partial index.
--
-- How to apply:
--   npm run db:apply-sql -- migrations/0019_drop_rebook_group_id.sql
--
-- IRREVERSIBLE: dropping a column discards any data in it. Per the 0 rows
-- finding above, there is nothing to lose, but this statement is NOT run
-- until after this quick task's source+test edits (deleting every reader/
-- writer of this column) are independently verified clean.
--
-- Idempotency: DROP INDEX IF EXISTS / DROP COLUMN IF EXISTS — safe to re-run.

DROP INDEX IF EXISTS idx_bookings_rebook_group_id;

ALTER TABLE bookings DROP COLUMN IF EXISTS rebook_group_id;

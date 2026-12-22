-- Migration: 0020_drop_slotless_requests.sql
-- Purpose: Quick task 261222-g4h (Phase 0 deletion, brief section 12a,
--   R2) — the slotless booking requests subsystem is removed in full
--   (src/session/slotless-requests.ts deleted, slotless:req_approve/reject
--   callbacks deleted, the owner settings toggle and the two AI-chat tools
--   — list_slotless_requests / set_slotless_requests — deleted). A live-
--   production audit (brief 12a) found slotless_requests_enabled = true on
--   2 businesses, yet the slotless_requests table has 0 rows ever — the
--   feature was never used once.
--
-- How to apply:
--   npm run db:apply-sql -- migrations/0020_drop_slotless_requests.sql
--
-- IRREVERSIBLE: dropping a table/column discards any data in it. Per the
-- 0 rows finding above, there is nothing to lose, but these statements are
-- NOT run until after this quick task's source+test edits (deleting every
-- reader/writer of this table/column) are independently verified clean.
--
-- Idempotency: DROP TABLE IF EXISTS / DROP COLUMN IF EXISTS — safe to re-run.

DROP TABLE IF EXISTS slotless_requests;

ALTER TABLE businesses DROP COLUMN IF EXISTS slotless_requests_enabled;

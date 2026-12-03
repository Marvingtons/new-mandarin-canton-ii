-- 021_cancel_record.sql: when a cancel happened, and why, for History.
--
-- orders.cancelled_at: when 取消 was confirmed with the manager PIN. done_at
-- cannot stand in for it: an order completed and then cancelled keeps its
-- completion time there. orders.cancel_reason: the note typed in the cancel
-- dialog (it is still appended to staff_note as before). Both NULL on an order
-- that is not cancelled, one cancelled before 021, and after an undo.
--
-- Display only: the 日結 daily report never reads either column.
--
-- Run BEFORE deploying the code: the order reads select both columns. Old
-- code on a database WITH 021 is unaffected (nullable, nothing old names
-- them). Idempotent: safe to run twice. Rollback: down_021_to_020.sql.

begin;
alter table orders add column if not exists cancelled_at timestamptz;
alter table orders add column if not exists cancel_reason text;
commit;

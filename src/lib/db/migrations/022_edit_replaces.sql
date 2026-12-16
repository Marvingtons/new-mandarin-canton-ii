-- 022_edit_replaces.sql: an edit replaces the order (owner, 2026-12-16).
--
-- The kitchen wanted no "edited" marks anywhere: no 改單 change ticket, no
-- 已改 REVISED chip, no edit history. An edit now writes the new contents on
-- the order row and queues a fresh full ticket of them (the 重印 path).
--
-- orders.last_edit_token: the POS's key for the last Save press, so a retry
-- or double tap of a save that already landed gets that save's answer and
-- never a second ticket. It used to be the unique index on order_revisions.
--
-- order_revisions and order_change_tickets are no longer written or read for
-- display. They are left in place (the print claim / confirm bookkeeping still
-- names orders.change_ticket_id and print_deliveries.change_ticket_id, all
-- NULL from now on); drop them in a later migration once no change ticket is
-- pending.
--
-- Run BEFORE deploying the code: the edit save reads and writes the column.
-- Old code on a database WITH 022 is unaffected (nullable, nothing old names
-- it). Idempotent: safe to run twice. Rollback: down_022_to_021.sql.

begin;
alter table orders add column if not exists last_edit_token text;
commit;

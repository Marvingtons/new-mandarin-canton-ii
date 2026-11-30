-- 020_order_revisions_approved_by.sql: 改單 Edit needs the manager PIN.
--
-- order_revisions.approved_by: who authorised the edit that superseded this
-- version ('manager-pin', as orders.cancelled_by). NULL on every edit saved
-- before the gate. `actor` stays who saved it ('kitchen').
--
-- Run BEFORE deploying the code: every edit save writes approved_by. Old code
-- on a database WITH 020 is unaffected (nullable, nothing old names it).
-- Idempotent: safe to run twice. Rollback: down_020_to_019.sql.

begin;
alter table order_revisions add column if not exists approved_by text;
commit;

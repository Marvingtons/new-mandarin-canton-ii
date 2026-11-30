-- down_020_to_019.sql: ROLLBACK of 020_order_revisions_approved_by.
--
-- Deploy the previous code FIRST (it does not write approved_by), then run
-- this. Loses who authorised past edits; the edits themselves are untouched.

begin;
alter table order_revisions drop column if exists approved_by;
commit;

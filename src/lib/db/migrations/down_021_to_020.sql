-- down_021_to_020.sql: ROLLBACK of 021_cancel_record.
--
-- Deploy the previous code FIRST (it does not read cancelled_at or
-- cancel_reason), then run this. Loses when past cancels happened and their
-- typed reasons; the cancels themselves and staff_note are untouched.

begin;
alter table orders drop column if exists cancel_reason;
alter table orders drop column if exists cancelled_at;
commit;

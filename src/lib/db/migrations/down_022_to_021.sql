-- down_022_to_021.sql: undo 022_edit_replaces.sql, after the Worker is rolled
-- back to code that does not read orders.last_edit_token.
begin;
alter table orders drop column if exists last_edit_token;
commit;

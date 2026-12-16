-- ---------------------------------------------------------------------------
-- New Mandarin Canton ordering platform — full schema
--
-- This file is the CURRENT desired state, and is idempotent: running it against
-- a fresh Supabase project creates everything. Incremental changes to an
-- already-deployed database live in src/lib/db/migrations/ and are numbered.
--
-- Multi-tenant by design: every row is scoped by tenant_id so a second
-- restaurant is a new row set, not a new database.
--
-- Money is INTEGER CENTS everywhere. No column here is a float, and nothing in
-- the orders path may introduce one.
--
-- NOTHING in this file is payment-related. Customers pay at the counter; a
-- verified phone number, not a card, is what makes an order real.
-- ---------------------------------------------------------------------------

create table if not exists orders (
  id                bigserial   primary key,
  -- Multi-tenant from day one. Tenant #2 is a new row set, not a new table.
  tenant_id         text        not null,
  -- Customer-facing daily number, e.g. 'A-017'.
  order_number      text        not null,
  -- Restaurant-local date that owns the daily sequence. NOT a UTC date: an
  -- 11pm order in Chula Vista must not roll onto tomorrow's ticket run.
  business_date     date        not null,
  status            text        not null,
  idempotency_key   text        not null,
  -- Resolved line items: nameEn, nameZh, size, modifiers (both languages),
  -- special instructions, and integer-cent unit/line totals.
  items             jsonb       not null,
  -- { subtotalCents, taxCents, tipCents, totalCents } — integers, always.
  totals            jsonb       not null,
  -- { name, phone } with phone in E.164.
  customer          jsonb       not null,
  -- NOT NULL on purpose: an unverified order cannot exist. This column is the
  -- schema-level statement of the anti-abuse rule.
  phone_verified_at timestamptz not null,
  pickup_at         timestamptz not null,
  -- The "ready around 6:45–6:50 PM" window, computed ONCE at order creation
  -- and read by the confirmation, the kitchen board, the ticket, and the
  -- order-ready text. Stored rather than recomputed so all four agree and a
  -- customer re-reading their confirmation does not watch the estimate move.
  -- Nullable: orders predating migration 003 have none and fall back to
  -- pickup_at.
  ready_from        timestamptz,
  ready_to          timestamptz,
  print_attempts    int         not null default 0,
  -- Where we are in a ticket the printer cannot take in one piece. A printer
  -- may declare a maximum decodable image height (Star's mono_len); a ticket
  -- taller than it is cut on blank rows and sent as consecutive jobs, and
  -- these two track that sequence across polls. print_segments is 0 until a
  -- job is handed over, then the total; print_segment is the next piece to
  -- send. Both return to 0 once the last piece is confirmed. The common case
  -- is a ticket that fits, where these stay 0 and 1 and nothing splits.
  print_segment     int         not null default 0,
  print_segments    int         not null default 0,
  -- The R2 object holding the body currently on offer, or NULL when none is
  -- published. The name ends in the sha256 of its own bytes, so it can only be
  -- derived by rendering; keeping it here is what stops every poll re-rendering
  -- a ticket that already exists, and is how a confirmation knows which object
  -- to delete. Cleared with the segment counters whenever the sequence resets.
  print_job_key     text,
  -- The kitchen ticket rendered at order creation (migration 018), or NULL:
  -- {"key", "segments", "fingerprint"}. Taken and cleared by the hand-over that
  -- uses it, only when the fingerprint of what it would render matches.
  print_prerender   jsonb,
  -- When a job body was last handed to the printer with jobReady:true.
  --
  -- Written by exactly one thing — an offer leaving the server — and cleared
  -- whenever the printer stops holding a body for this order (confirmed,
  -- revoked, or advanced to the next piece). NULL therefore means "the printer
  -- has nothing of ours in flight", which is the only state in which offering
  -- is free. Everything else waits out the confirmation window.
  --
  -- Deliberately NOT updated_at, which the offer path's own bookkeeping writes
  -- move: measuring patience against that column is what let one order print
  -- its copy-set several times over. See src/lib/print/entitlement.ts.
  --
  -- KEPT, but now INFORMATIONAL. The offer decision no longer reads this — it
  -- reads print_delivery_id / print_delivery_expires_at below. This column
  -- survives only to drive the "elapsed since offer" figure in the poll logs.
  print_offered_at  timestamptz,
  -- IDENTITY of the hand-over the printer is currently holding, or NULL when it
  -- holds nothing of ours. This — not a self-clearing timestamp — is what the
  -- offer path now measures against: offer only if this is NULL, or the
  -- delivery it names has expired. It points at a row in print_deliveries and
  -- is the token echoed on the confirming DELETE and carried in the job URL.
  -- Stamped and cleared in the same statement as the counters it travels with.
  print_delivery_id         uuid,
  -- When the in-flight delivery's confirmation window closes. Written in the
  -- SAME statement as print_delivery_id so the two can never drift apart, which
  -- is the whole point of moving off print_offered_at. NULL when nothing is in
  -- flight.
  print_delivery_expires_at timestamptz,
  -- Set ONLY by a CloudPRNT DELETE, i.e. the printer's own confirmation that
  -- paper came out. Never set optimistically when a job is handed over. On a
  -- split ticket this waits for the LAST piece, so a sequence that stalls
  -- half-printed stays visible to the board and the unprinted-order alert.
  printed_at        timestamptz,
  last_print_error  text,
  -- Stamped when the unprinted-order alert CLAIMS this order, before the SMS
  -- is sent, so two overlapping sweeps cannot both text about it.
  alerted_at        timestamptz,
  -- Owner-alert send attempts. A failed send releases the claim (alerted_at
  -- back to NULL) so the next sweep retries; this counter is what stops that
  -- becoming an infinite retry against a permanently bad number. At the
  -- ceiling the claim is left in place and the order stays visible on the
  -- kitchen board instead.
  alert_attempts    int         not null default 0,
  -- Where the order came from. 'web' is the online checkout; 'phone' and
  -- 'walk_in' are entered by staff on the POS screen. Same pipeline either way:
  -- same counter, same server-side pricing, same printer path.
  channel           text        not null default 'web',
  -- Free text from the POS, e.g. "paid by phone, card ending 4417". The POS
  -- never takes a card; this only records what happened on the terminal.
  payment_note      text,
  -- Internal staff note. Never printed. Also where a cancellation's reason goes.
  staff_note        text,
  -- Dine-in (migration 010). The table as staff call it, "4" or "4+5" for two
  -- pushed together; the labels a room allows live in lib/kitchen/floorPlan.ts.
  table_label       text,
  -- Party size. Guidance on the ticket, never a cap.
  guest_count       int,
  -- A later round of dishes for a party already seated. Prints 加菜 ADD-ON.
  is_addon          boolean     not null default false,
  -- When staff cleared the table. A dine_in row with this NULL is an open
  -- table; occupancy is derived from exactly that.
  table_cleared_at  timestamptz,
  -- Which printer's queue the ticket is in (migration 011): 'online' (web) or
  -- 'store' (phone, walk_in, dine_in). The mapping lives in
  -- src/config/stations.ts and is applied at insert. A 重印 never changes it
  -- (the copy's printer is on its manual_reprint row).
  print_station     text        not null default 'online',
  -- A 重印 waiting for, or being printed by, a printer (migration 011): the id
  -- of its manual_reprint print_deliveries row, which names the station staff
  -- picked. Set by the reprint, cleared when that copy prints or gives up.
  -- A reprint never touches status, so this is how the printer finds an
  -- ACCEPTED or COMPLETED order that needs another copy.
  reprint_delivery_id uuid,
  -- Timed failover (PRINT_FAILOVER_AFTER_SECONDS, migration 011): the station
  -- this ticket was meant for when its printer went silent and the other
  -- printer took it. print_station is then the printer that actually printed
  -- it. The ticket header says REROUTED FROM <this>. Null = not rerouted.
  rerouted_from     text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  constraint orders_channel_check check (channel in ('web', 'phone', 'walk_in', 'dine_in')),

  constraint orders_print_station_check check (print_station in ('online', 'store')),

  constraint orders_rerouted_from_check check (rerouted_from is null or rerouted_from in ('online', 'store')),

  constraint orders_guest_count_check check (guest_count is null or guest_count >= 1),

  constraint orders_status_check check (
    status in (
      'QUEUED',
      'PRINTED',
      'PRINT_FAILED',
      'ACCEPTED',
      'COMPLETED',
      'CANCELLED'
    )
  )
);

comment on table orders is
  'Pickup orders. Unpaid by design — payment happens at the counter. The unique index on (tenant_id, idempotency_key) is what prevents a double submit becoming two tickets.';

-- Idempotency is enforced HERE, not in application code. A duplicate submit
-- loses this insert and is handed the original confirmation.
create unique index if not exists orders_idempotency_uniq
  on orders (tenant_id, idempotency_key);

-- Two customers can never hold the same number on the same day.
create unique index if not exists orders_number_uniq
  on orders (tenant_id, business_date, order_number);

-- Each printer's head of line: its own stations' live queue, oldest first.
create index if not exists orders_print_station_queue_idx
  on orders (tenant_id, print_station, created_at)
  where status = 'QUEUED';

-- Pending 重印 copies, whatever the order's status. Tiny: rows leave it as
-- soon as their copy prints.
create index if not exists orders_reprint_pending_idx
  on orders (tenant_id, created_at)
  where reprint_delivery_id is not null;

-- Drives the /kitchen board query.
create index if not exists orders_kitchen_idx
  on orders (tenant_id, business_date, status, created_at desc);

-- The board's 4-second change check (migration 013): today's OPEN orders
-- only, carrying updated_at, so the poll is an index-only scan whose cost does
-- not grow with the day's history.
create index if not exists orders_board_version_idx
  on orders (tenant_id, business_date, updated_at)
  where status not in ('COMPLETED', 'CANCELLED');

-- Order history: a date range, newest first, across every status.
create index if not exists orders_history_idx
  on orders (tenant_id, business_date, created_at desc);

-- Repeat-customer lookup on the POS. The phone lives in the customer jsonb.
create index if not exists orders_customer_phone_idx
  on orders (tenant_id, (customer->>'phone'));

-- Table occupancy on the POS floor plan: open dine-in rows only, so it stays
-- tiny however long the history grows.
create index if not exists orders_open_tables_idx
  on orders (tenant_id, table_label)
  where channel = 'dine_in' and table_cleared_at is null;

-- Drives the CloudPRNT claim and the unprinted-order alert sweep. Partial, so
-- it stays small: only orders that still need something to happen to them.
create index if not exists orders_print_queue_idx
  on orders (tenant_id, created_at)
  where status in ('QUEUED', 'PRINT_FAILED');

-- Atomic daily counter, one per station (migration 015): online orders are
-- A-001…, store orders B-001… (src/config/stations.ts). A plain sequence will
-- not do — it does not reset per day, and a read-then-write in application
-- code races under concurrency.
create table if not exists order_counters (
  tenant_id     text not null,
  business_date date not null,
  station       text not null default 'online',
  seq           int  not null default 0,
  constraint order_counters_pkey primary key (tenant_id, business_date, station),
  constraint order_counters_station_check check (station in ('online', 'store'))
);

comment on table order_counters is
  'One row per tenant per business day per station (online = A-, store = B-). Incremented by a single atomic UPSERT so 50 concurrent submissions get 50 distinct numbers.';

-- ---------------------------------------------------------------------------
-- 日結 DAILY REPORT prints (migration 016). A report is not an order but goes
-- to the same printers through the same hand-over, so print_deliveries below
-- names one or the other. Offered ONCE, never retried: see
-- src/lib/reports/prints.ts.
-- ---------------------------------------------------------------------------
create table if not exists report_prints (
  -- App-generated, like print_deliveries.id.
  id                   uuid        primary key,
  tenant_id            text        not null,
  -- Which report. Only the daily one exists; the column is so a weekly view
  -- (out of scope today) is a new value, not a new table.
  kind                 text        not null default 'daily',
  -- The restaurant-local business day reported on (orders.business_date).
  business_date        date        not null,
  -- #1, #2 … per (tenant, business_date): which print of that day this is.
  -- The header prints it; a reprint after orders changed is visible by it.
  sequence             int         not null,
  -- The printer it was sent to.
  station              text        not null,
  -- The optional blocks (trays, top, hours) as the sheet had them. Since 日結
  -- v2 (2026-11-27) nothing is optional and every print writes '{}'; kept so
  -- no migration is needed and older rows still read.
  blocks               jsonb       not null,
  -- The DailyReport exactly as it was summed when Print was pressed. The job
  -- is rendered from THIS, never re-summed at hand-over, so the paper carries
  -- the numbers and code the person asked for.
  report               jsonb       not null,
  -- Its fingerprint (DailyReport.code), kept as a column for a human query.
  code                 text        not null,
  -- The client's key for the Print press: a retried request with the same key
  -- is the same print, never a second one.
  request_key          text        not null,
  -- QUEUED → OFFERED → PRINTED, or FAILED. No path leads back to QUEUED.
  status               text        not null default 'QUEUED',
  -- The hand-over, as on orders: the delivery in flight and when its
  -- confirmation window closes. Kept after FAILED so a late confirmation can
  -- still be matched to it.
  delivery_id          uuid,
  delivery_expires_at  timestamptz,
  -- The R2 object holding the job body, deleted on confirmation.
  job_key              text,
  printed_at           timestamptz,
  last_error           text,
  requested_at         timestamptz not null default now(),
  updated_at           timestamptz not null default now(),

  constraint report_prints_kind_check    check (kind in ('daily')),
  constraint report_prints_station_check check (station in ('online', 'store')),
  constraint report_prints_status_check  check (status in ('QUEUED', 'OFFERED', 'PRINTED', 'FAILED')),
  constraint report_prints_sequence_check check (sequence >= 1)
);

comment on table report_prints is
  'One row per 日結 report print request. Offered to its printer once, never retried; a failure is reprinted by a person as the next #sequence.';

-- #N is unique per day; the print route is idempotent on it.
create unique index if not exists report_prints_sequence_uniq
  on report_prints (tenant_id, kind, business_date, sequence);

-- A retried Print press with the same key is the same print.
create unique index if not exists report_prints_request_uniq
  on report_prints (tenant_id, request_key);

-- Each printer's waiting or in-flight report. Tiny: rows leave it as soon as
-- they print or fail.
create index if not exists report_prints_queue_idx
  on report_prints (tenant_id, station, requested_at)
  where status in ('QUEUED', 'OFFERED');

-- ---------------------------------------------------------------------------
-- One row per HAND-OVER of a job body to the printer.
--
-- The record the database could not previously produce. An order printed its
-- copy-set and then printed it again, and nothing said why: the re-offer loop
-- decided from a timestamp it also cleared itself, so it could not tell a dead
-- print from a merely-late confirmation, and a printer that fetched the same
-- body twice on its own wrote nothing at all.
--
-- Each hand-over is now a row here with its own id. That id is the token the
-- printer is handed, echoes back on the confirming DELETE, and carries in the
-- job URL — so a confirmation closes the SPECIFIC delivery it names, a re-fetch
-- is counted, and "how many tickets did this order actually cause, and why?"
-- becomes a question SQL can answer. orders.print_delivery_id points at the row
-- currently in flight.
-- ---------------------------------------------------------------------------
create table if not exists print_deliveries (
  -- App-generated (crypto.randomUUID) so orders.print_delivery_id can be stamped
  -- in the same statement that claims the job, with no round-trip to read a
  -- server-side default back.
  id           uuid        primary key,
  -- Cascade so deleting an order takes its deliveries with it rather than
  -- leaving orphans behind an FK error.
  -- The order this hand-over printed, or NULL for a 日結 report hand-over
  -- (report_print_id below, migration 016). Exactly one of the two is set.
  order_id     bigint      references orders (id) on delete cascade,
  tenant_id    text        not null,
  -- When this hand-over went out, and when its confirmation window closes.
  offered_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  -- When the printer first fetched the body, and how many times in total. A
  -- second fetch before confirmation is the silent double-print; it was
  -- invisible before because the GET path wrote nothing. fetch_count > 1 badges
  -- the kitchen card.
  fetched_at   timestamptz,
  fetch_count  int         not null default 0,
  -- Set by the confirming DELETE, with the code it carried. Once confirmed_at
  -- is set the delivery can never print again: its GET answers 410 Gone and a
  -- second confirmation is treated as a stale replay.
  confirmed_at timestamptz,
  confirm_code text,
  -- WHY this hand-over happened. 'manual_reprint' is the ONLY legitimate marker
  -- of a second ticket — an order that produced one without a manual_reprint
  -- delivery is a bug by definition.
  reason       text        not null,
  -- Who caused it: 'printer' for automatic offers, 'kitchen' for a manual 重印.
  -- ⚠️ TODO(confirm): the board is one shared password with no per-person
  -- identity (see src/lib/auth/kitchenSession.ts), so 'kitchen' is as
  -- fine-grained as this gets until real accounts exist.
  actor        text,
  -- The printer this hand-over went to (migration 011); for a manual_reprint
  -- marker, the station staff picked. NULL on rows from the one-printer days.
  station      text,
  created_at   timestamptz not null default now(),

  constraint print_deliveries_reason_check
    check (reason in ('first-offer', 'retry', 'manual_reprint', 'report')),
  constraint print_deliveries_station_check
    check (station is null or station in ('online', 'store'))
);

-- 016: a hand-over of a report instead of an order. Added here rather than
-- in the create above so this file and the migration agree on column order.
alter table print_deliveries
  add column if not exists report_print_id uuid references report_prints (id) on delete cascade;
alter table print_deliveries drop constraint if exists print_deliveries_subject_check;
alter table print_deliveries
  add constraint print_deliveries_subject_check
  check ((order_id is null) <> (report_print_id is null));

comment on table print_deliveries is
  'One row per hand-over of a job body to the printer. The audit trail behind duplicate-ticket diagnosis: offered/fetched/confirmed timestamps, a fetch count, and the reason. orders.print_delivery_id points at the in-flight row.';

-- The board aggregates deliveries per order each time it fetches its list.
create index if not exists print_deliveries_order_idx
  on print_deliveries (tenant_id, order_id);

-- ---------------------------------------------------------------------------
-- What the printer is telling us, remembered between polls.
--
-- The CloudPRNT poll carries the printer's own state, and the server used to
-- read one bit of it. So a printer out of paper looked exactly like a healthy
-- one: it kept being handed jobs it could not print, each hand-over spent part
-- of a retry budget, and paper came back to a queue whose orders had already
-- been condemned. One row per PRINTER, keyed (tenant, station) — the online
-- printer and the store printer — each rewritten every three seconds by its
-- own poll. Mutable state, not a log; the transitions go to the Workers Logs.
--
-- Migration 012 created this table. Databases that predate it also have
-- printer_status (one row per tenant), the pre-two-printer table, which the new
-- code reads only when this one is missing. A fresh project does not need it.
-- ---------------------------------------------------------------------------
create table if not exists printer_station_status (
  tenant_id          text        not null,
  -- Which printer: 'online' or 'store' (src/config/stations.ts). Identified on
  -- each poll by its MAC (src/lib/print/printerIdentity.ts).
  station            text        not null,
  -- The poll clock. "Offline" is not a flag the printer sets; it is this
  -- column going stale.
  last_seen_at       timestamptz not null default now(),
  online             boolean     not null default true,
  paper_out          boolean     not null default false,
  cover_open         boolean     not null default false,
  paper_low          boolean     not null default false,
  -- Verbatim, both fields, because the parser in lib/print/printerStatus.ts is
  -- deliberately conservative: when it misses a condition, this is the
  -- evidence needed to teach it.
  status_code        text,
  status_raw         text,
  printer_mac        text,
  -- When the current blocked spell began; cleared when it ends. The window the
  -- paper-restored requeue looks back over.
  blocked_since      timestamptz,
  -- Alert-once stamps, one per condition so an offline alert and a paper alert
  -- cannot silence each other. Cleared when the condition clears.
  offline_alerted_at timestamptz,
  paper_alerted_at   timestamptz,
  -- The near-end spell, and its once-per-roll owner text. Paper-low never
  -- withholds jobs; it is a heads-up.
  paper_low_since      timestamptz,
  paper_low_alerted_at timestamptz,
  -- Timed failover: when the OTHER printer first took one of this printer's
  -- tickets because this one had gone silent. Cleared by this printer's own
  -- next poll. failover_alerted_at is the owner text about it: set when the
  -- "rerouting" text goes, cleared when the "back" text goes.
  failover_since       timestamptz,
  failover_alerted_at  timestamptz,
  updated_at         timestamptz not null default now(),

  constraint printer_station_status_pkey primary key (tenant_id, station),
  constraint printer_station_status_station_check check (station in ('online', 'store'))
);

-- ---------------------------------------------------------------------------
-- Row Level Security
--
-- Defense in depth ONLY. The real boundary is that the browser never talks to
-- this database at all: every write goes through a server route handler using
-- the service-role key, which bypasses RLS anyway. No policy is defined, so a
-- leaked anon key grants nothing here.
-- ---------------------------------------------------------------------------
alter table orders            enable row level security;
alter table order_counters    enable row level security;
alter table printer_station_status enable row level security;
alter table print_deliveries  enable row level security;
alter table report_prints     enable row level security;

-- Run after 011, 012 and 013, before deploying the Recently done board.
-- Prepared only; not applied to any live database.
alter table orders add column if not exists done_previous_status text;
alter table orders add column if not exists done_at timestamptz;
create index if not exists orders_recent_done_idx
  on orders (tenant_id, done_at desc, id desc)
  where status in ('COMPLETED', 'CANCELLED');

-- 改單 EDIT ORDER (migration 017; 016 is the daily report, PR #14). The
-- comments that explain each column live in 017_order_revisions.sql.
alter table orders add column if not exists revision int not null default 0;
-- When the last edit was saved. NULL = never edited.
alter table orders add column if not exists edited_at timestamptz;
-- The revision the FIRST kitchen ticket was handed to a printer at, stamped by
-- the claim in the same statement that creates the first delivery. NULL means
-- no body was ever offered, which is the only state in which the kitchen
-- certainly has no paper (the printer fetches bodies from R2 directly, so a
-- delivery's fetched_at cannot say it). While it is NULL an edit simply
-- replaces the contents; once set, retries of that ticket render THAT
-- revision and an edit prints a change ticket instead.
alter table orders add column if not exists ticket_revision int;
-- 022: the POS's key for the last Save press (idempotent retries). Since 022 an
-- edit replaces the order and queues a fresh full ticket; nothing below this
-- line in the 改單 block is written or read for display any more (see
-- 022_edit_replaces.sql), it stays until a later migration drops it.
alter table orders add column if not exists last_edit_token text;
-- A change ticket waiting for, or being printed by, a printer: the id of its
-- order_change_tickets row. Set by the save, cleared when it prints or gives up.
alter table orders add column if not exists change_ticket_id uuid;

create table if not exists order_revisions (
  id          bigserial   primary key,
  order_id    bigint      not null references orders (id) on delete cascade,
  tenant_id   text        not null,
  -- The version this row holds: a snapshot of version `revision`, written by
  -- the save that produced revision + 1. Revision 0 is the order as placed.
  revision    int         not null,
  items       jsonb       not null,
  totals      jsonb       not null,
  staff_note  text,
  -- The edit that superseded this version: when, by whom, and what it changed
  -- (OrderLinesDiff, revision -> revision + 1). History reads these.
  created_at  timestamptz not null default now(),
  actor       text        not null,
  diff        jsonb       not null,
  -- The POS's key for one Save press: a retried or double-tapped Save with the
  -- same key is the same edit, never a second revision or a second ticket.
  edit_token  text        not null,
  constraint order_revisions_revision_check check (revision >= 0)
);

comment on table order_revisions is
  'Every previous version of an edited order. orders holds the current one; each 改單 save copies the version it replaces here, with the diff and who saved it.';

create unique index if not exists order_revisions_order_rev_uniq
  on order_revisions (tenant_id, order_id, revision);
create unique index if not exists order_revisions_token_uniq
  on order_revisions (tenant_id, edit_token);

-- What a change ticket prints, frozen when it is saved, so every print of it
-- (the first, a retry, a 重印) is the same bytes.
create table if not exists order_change_tickets (
  id               uuid        primary key,
  order_id         bigint      not null references orders (id) on delete cascade,
  tenant_id        text        not null,
  -- The kitchen's paper was at from_revision; this ticket brings it to
  -- to_revision. Widened (to_revision moved up, payload recomputed) by a
  -- further edit while the ticket has never been handed to a printer.
  from_revision    int         not null,
  to_revision      int         not null,
  -- OrderChangeTicket (lib/orders/revisionDiff.ts).
  payload          jsonb       not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  -- First hand-over. NULL = never offered, so a further edit may widen it.
  first_offered_at timestamptz,
  -- Set by the printer's confirmation.
  printed_at       timestamptz,
  -- The offer cap was reached without a confirmation. The card turns red and
  -- the unprinted-order alert texts the owner (alerted_at, once).
  failed_at        timestamptz,
  alerted_at       timestamptz,
  constraint order_change_tickets_range_check check (to_revision > from_revision)
);

comment on table order_change_tickets is
  'One row per 改單 change ticket: the diff the kitchen gets after an edit, under the original order number.';

create index if not exists order_change_tickets_order_idx
  on order_change_tickets (tenant_id, order_id);

-- Which body a hand-over carried. Both NULL on every existing row, which keeps
-- meaning "the kitchen ticket, as the order stood".
--   change_ticket_id: this hand-over (or this 重印 request) is that change ticket.
--   ticket_revision:  the revision of the full ticket this hand-over rendered.
alter table print_deliveries add column if not exists change_ticket_id uuid;
alter table print_deliveries add column if not exists ticket_revision int;

-- Pending change tickets, whatever the order's status. Tiny: rows leave it as
-- soon as their ticket prints or gives up.
create index if not exists orders_change_pending_idx
  on orders (tenant_id, created_at)
  where change_ticket_id is not null;

alter table order_revisions      enable row level security;
alter table order_change_tickets enable row level security;

-- 019: 取消 needs the manager PIN (CANCEL_PIN). Who authorised a cancel, for
-- History: 'manager-pin'. NULL on orders not cancelled, cancelled before 019,
-- or cancelled and then undone.
alter table orders add column if not exists cancelled_by text;

-- 021: when a cancel happened and the reason typed with it, for History.
-- done_at is not it (a completed-then-cancelled order keeps its completion
-- time there). NULL when not cancelled, cancelled before 021, or undone.
alter table orders add column if not exists cancelled_at timestamptz;
alter table orders add column if not exists cancel_reason text;

-- Wrong CANCEL_PIN attempts, per board session (a hash of the kitchen cookie,
-- never the cookie). 5 inside 10 minutes locks that tablet's cancel for 60s.
-- In Postgres, not in memory, so every Worker isolate sees the same count.
-- Rows older than a day are deleted as new ones are written.
create table if not exists cancel_pin_failures (
  id           bigserial   primary key,
  tenant_id    text        not null,
  session_key  text        not null,
  failed_at    timestamptz not null default now()
);
create index if not exists cancel_pin_failures_session_idx
  on cancel_pin_failures (tenant_id, session_key, failed_at);
alter table cancel_pin_failures enable row level security;

-- 020: 改單 needs the manager PIN. Who authorised the edit that superseded
-- this version: 'manager-pin'. NULL on edits saved before 020.
alter table order_revisions add column if not exists approved_by text;

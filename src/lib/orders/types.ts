/**
 * Order types — the shape the repository, the ticket renderer, and the kitchen
 * board all agree on.
 *
 * TYPES + PURE HELPERS ONLY. No env reads, no `server-only`, no database
 * import, so the client /kitchen board can share them with the server.
 *
 * Money is INTEGER CENTS everywhere. There is no float anywhere in this file
 * and none may be added: the ticket, the board, and the customer's quoted
 * total all read these same numbers.
 */

import type { Station } from "@/config/stations";

/**
 * Order lifecycle.
 *
 * There are no payment states. Nothing is charged online — the customer pays
 * cash or card at the counter — so an order is REAL the moment it is stored
 * with a verified phone number. That is the whole point of the OTP: it is the
 * cost an abuser has to pay, standing in for the card that used to be one.
 *
 *   QUEUED       — stored, verified, waiting for the printer to claim it.
 *                  An order sitting here too long is the dangerous case, and
 *                  is exactly what the unprinted-order alert watches for.
 *   PRINTED      — the printer sent a CloudPRNT DELETE confirming it printed.
 *   PRINT_FAILED — handed out too many times without confirmation, or the
 *                  render failed. Sorts to the top of the kitchen board.
 *   ACCEPTED     — kitchen tapped 接單.
 *   COMPLETED    — kitchen tapped 完成; handed over.
 *   CANCELLED    — voided by staff.
 */
export const ORDER_STATUSES = [
  "QUEUED",
  "PRINTED",
  "PRINT_FAILED",
  "ACCEPTED",
  "COMPLETED",
  "CANCELLED",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export function isOrderStatus(value: string): value is OrderStatus {
  return (ORDER_STATUSES as readonly string[]).includes(value);
}

/**
 * Where an order came from.
 *
 *   web:     the online checkout, with an OTP-verified phone.
 *   phone:   taken by staff on the POS while the customer was on the phone.
 *   walk_in: taken by staff on the POS with the customer at the counter.
 *   dine_in: RETIRED. The POS took seated tables until 2026-11-14; nothing
 *            creates one now, but rows from before remain in the database
 *            (the channel check still allows the value) and must still read
 *            and render. They render as a plain store order.
 *
 * One pipeline regardless: the same daily number sequence, the same
 * server-side price recompute, the same printer path. The channel only changes
 * what the ticket header says and how the board badges the card.
 */
export const ORDER_CHANNELS = ["web", "phone", "walk_in", "dine_in"] as const;

export type OrderChannel = (typeof ORDER_CHANNELS)[number];

/** The channels an order can be placed through today: every one but the retired dine_in. */
export const LIVE_CHANNELS = ["web", "phone", "walk_in"] as const satisfies readonly OrderChannel[];

export type LiveChannel = (typeof LIVE_CHANNELS)[number];

export function isLiveChannel(value: string): value is LiveChannel {
  return (LIVE_CHANNELS as readonly string[]).includes(value);
}

/** The channels staff can choose on the POS. */
export const STAFF_CHANNELS = ["phone", "walk_in"] as const satisfies readonly OrderChannel[];

export type StaffChannel = (typeof STAFF_CHANNELS)[number];

export function isOrderChannel(value: string): value is OrderChannel {
  return (ORDER_CHANNELS as readonly string[]).includes(value);
}

/** Statuses the kitchen still has work to do on. */
export const ACTIVE_STATUSES: OrderStatus[] = [
  "QUEUED",
  "PRINTED",
  "PRINT_FAILED",
  "ACCEPTED",
];

/**
 * Statuses a print job may be claimed from. Only QUEUED — a PRINT_FAILED order
 * is re-queued explicitly by staff pressing 重印 rather than retried forever
 * against a printer that is plainly not working.
 */
export const PRINTABLE_STATUSES: OrderStatus[] = ["QUEUED"];

/**
 * How long a ticket may go unconfirmed before the board says it did not print.
 * A healthy print confirms in about 20 seconds (2 copies), so 2 minutes is
 * well past normal and well before anyone at the pass would notice. Here, not
 * in the repository, because the board applies it too (KitchenLive).
 */
export const PRINT_STUCK_SECONDS = 120;

/** A modifier as it appears on the ticket — bilingual where we have it. */
export interface OrderLineModifier {
  id: string;
  nameEn: string;
  /** null when no override exists; the ticket then marks it visibly. */
  nameZh: string | null;
  priceCents: number;
}

/**
 * A resolved line item. Prices are the SERVER's recomputed values (see
 * /api/checkout) — never anything the client sent.
 */
export interface OrderLine {
  itemId: string;
  nameEn: string;
  /** null when the menu has no 中文 for this item. The ticket flags it. */
  nameZh: string | null;
  sizeId: string;
  sizeLabel: string;
  /** 中文 size label, when one is configured. */
  sizeLabelZh: string | null;
  modifiers: OrderLineModifier[];
  quantity: number;
  unitCents: number;
  lineCents: number;
  specialInstructions?: string;
  /**
   * A POS custom charge (自訂 Custom): named and priced by staff, not from the
   * menu. itemId is "custom". Absent on every other line. Stored in the same
   * `items` jsonb as any line, so it needed no migration; see
   * lib/kitchen/customCharge.ts.
   */
  custom?: true;
}

/** Every amount an order carries. Integers, cents. */
export interface OrderTotals {
  subtotalCents: number;
  taxCents: number;
  /**
   * DORMANT BY DESIGN — not a payment remnant, do not delete.
   *
   * This is the origin of the tip surface: `tipCents` here, the TIP line in
   * the ticket renderer, and TIP_PRESETS -> `tipPresets` in the tenant config.
   * Every writer hardcodes 0 today and TIP_PRESETS ships empty, so the whole
   * surface is inert.
   *
   * It is retained for counter-tip support, which is a real thing a register
   * may want, and NOT because the cancelled prepaid checkout left it behind.
   * An audit that greps for payment words will land here — this comment is the
   * answer. Enabling tipping later is a config change, not a migration.
   */
  tipCents: number;
  totalCents: number;
  /**
   * 九折: cents taken off the pre-tax subtotal (lib/orders/discount.ts).
   * Absent on every order without one, including all orders from before
   * discounts existed: read it through discountCentsOf(), which gives 0.
   * `subtotalCents` above stays the pre-discount figure; tax is on the
   * discounted amount.
   */
  discountCents?: number;
  /** What prints: "九折". Present exactly when discountCents is. */
  discountLabel?: string;
  /** The preset ("10off"), so 改單 can load the toggle. */
  discountId?: string;
}

export interface OrderCustomer {
  name: string;
  /**
   * E.164, e.g. "+16195550148". Normalized before storage, never as typed.
   * Empty string for a walk-in who gave no number; every reader must cope.
   */
  phone: string;
  /**
   * The pickup time the customer (web) or staff (POS "Scheduled for") CHOSE,
   * ISO-8601, or absent when the order was ASAP and its time was only
   * estimated. Only the ticket reads it: a chosen time prints in a box
   * (取餐時間 PICKUP on a web order, 預訂 SCHEDULED on a store order), an
   * estimated one prints nothing, except that a staff ASAP order prints 盡快
   * (pickupAsap below). The board keeps reading readyFrom/readyTo.
   *
   * Stored inside the `customer` jsonb column rather than a column of its own,
   * so it needed no migration. Orders written before it existed have no key
   * and print no time box, which is what a web ASAP order prints.
   */
  scheduledFor?: string;
  /**
   * True on a STAFF order taken as ASAP (盡快). The ticket prints 盡快 in the
   * pickup box and the board card reads "盡快 · placed 8:41". Absent on web
   * orders and on staff orders written before it existed: those print as before.
   */
  pickupAsap?: boolean;
}

/** A full order row, as the repository returns it. */
export interface Order {
  id: number;
  tenantId: string;
  orderNumber: string;
  /** Restaurant-local YYYY-MM-DD. */
  businessDate: string;
  status: OrderStatus;
  idempotencyKey: string;
  items: OrderLine[];
  totals: OrderTotals;
  customer: OrderCustomer;
  /** When the customer's phone was proved by OTP. Never null: no verification, no order. */
  phoneVerifiedAt: string;
  /** Absolute instant, serialized ISO-8601. Render it in the tenant timezone. */
  pickupAt: string;
  /**
   * The "ready around 6:45–6:50 PM" window, computed once at order creation
   * (lib/order/readyWindow.ts) and stored. The confirmation and the kitchen
   * board read THESE. Neither recomputes, so they agree and do not drift as
   * time passes. The ticket and the order-ready text do not show them.
   *
   * Null for orders placed before migration 003; readers fall back to
   * pickupAt rather than inventing a window.
   */
  readyFrom: string | null;
  readyTo: string | null;
  /**
   * Hand-overs of this job to the printer. NOT polls: a poll inside the
   * confirmation window is refused without counting (see lib/print/entitlement).
   */
  printAttempts: number;
  /**
   * When a job body was last handed over with jobReady:true, or null when the
   * printer holds nothing of ours.
   *
   * INFORMATIONAL now. The offer path no longer decides from this — it decides
   * from `printDeliveryId` / `printDeliveryExpiresAt` below. This survives only
   * to report "elapsed since offer" in the poll logs.
   */
  offeredAt: string | null;
  /**
   * IDENTITY of the hand-over the printer is currently holding, or null when it
   * holds nothing of ours. The offer path re-offers only when this is null or
   * the delivery it names has expired — never while an unexpired, unconfirmed
   * delivery exists. It is the token echoed on the confirming DELETE.
   */
  printDeliveryId: string | null;
  /** When the in-flight delivery's confirmation window closes, or null. */
  printDeliveryExpiresAt: string | null;
  /**
   * Board-only aggregates over this order's print_deliveries rows. Populated by
   * `listActiveOrders`; left undefined on every other read, because the print
   * path has no use for them and would pay for the join on every poll.
   */
  deliveryCount?: number;
  /** Total fetches across every delivery. > 1 means a body was fetched twice. */
  fetchCount?: number;
  /** How many manual 重印 hand-overs this order has had. */
  reprintCount?: number;
  /**
   * Board only. When the CURRENT attempt to get this ticket on paper began
   * (the order arriving, or the last 重印), if no delivery since then has been
   * confirmed. Null once the printer confirms. The board shows a red "did not
   * print" banner when this is more than 2 minutes old.
   */
  printPendingSince?: string | null;
  /**
   * Board only. True when printPendingSince is over PRINT_STUCK_SECONDS old.
   * Computed by the server at read time and again by the board against the
   * server's clock (X-Server-Time), because it turns on by time alone.
   */
  printStuck?: boolean;
  /** Set only by a CloudPRNT DELETE — the printer's own confirmation. */
  printedAt: string | null;
  lastPrintError: string | null;
  /** Set once an unprinted-order alert has been sent, so it fires exactly once. */
  alertedAt: string | null;
  /** Where the order came from. 'web' for every row predating migration 009. */
  channel: OrderChannel;
  /**
   * The printer whose queue this ticket is in (migration 011). Set from the
   * channel at creation (config/stations.ts). A 重印 never changes it: the
   * printer a copy went to is on that copy's manual_reprint delivery row.
   */
  station: Station;
  /**
   * A 重印 copy is waiting for, or being printed by, a printer. A reprint
   * never changes `status`, so an ACCEPTED order stays where it is on the
   * board while this is true; it clears when the copy prints or gives up.
   */
  reprintPending: boolean;
  /**
   * Timed failover: the station this ticket was meant for, when its printer
   * had gone silent and the other printer took it (`station` is then the one
   * that printed it). The ticket header says REROUTED FROM it. Null when not.
   */
  reroutedFrom: Station | null;
  /** POS payment note, e.g. "paid by phone, card ending 4417". Never a card number field. */
  paymentNote: string | null;
  /** Internal staff note. Never printed. */
  staffNote: string | null;
  createdAt: string;
  updatedAt: string;
  donePreviousStatus?: OrderStatus | null;
  doneAt?: string | null;
  /**
   * Who cancelled it (migration 019): "manager-pin" for a cancel authorised
   * with CANCEL_PIN on the board. Null on an order that is not cancelled, on
   * one cancelled before the PIN existed, and after an undo.
   */
  cancelledBy?: string | null;
  /**
   * When the cancel was confirmed (migration 021). Null as cancelledBy is,
   * and on an order cancelled before 021: History then shows no time.
   */
  cancelledAt?: string | null;
  /** The reason typed in the cancel dialog (migration 021), or null. */
  cancelReason?: string | null;
  /**
   * 改單 (migration 017). The version the row holds: 0 as placed, +1 per saved
   * edit. Earlier versions are in order_revisions.
   */
  revision: number;
  /** When the last edit was saved, or null when never edited. */
  editedAt: string | null;
  /**
   * The revision the first kitchen ticket was handed to a printer at, or null
   * when no body was ever offered (then an edit replaces the contents and
   * prints no change ticket). See docs/edit-order.md.
   */
  ticketRevision: number | null;
  /** A 改單 change ticket is waiting for, or being printed by, a printer. */
  changePending: boolean;
  /** Board only: change tickets this order has caused (改 ×N). */
  changeCount?: number;
  /** Board only: a change ticket gave up without printing. */
  changeFailed?: boolean;
}

/**
 * How long after 完成 an order may still be edited: an owner correcting a
 * mistake, not a second round of cooking. Server and board both read this.
 */
export const EDIT_AFTER_DONE_MINUTES = 30;

/**
 * May this order be opened in 改單 Edit? Any order the kitchen still has work
 * on; a COMPLETED one for EDIT_AFTER_DONE_MINUTES after it was done; never a
 * cancelled one. `now` in ms, so the board can pass its server-synced clock.
 */
export function isEditable(
  order: Pick<Order, "status" | "doneAt">,
  now: number,
): boolean {
  if (order.status === "CANCELLED") return false;
  if (order.status !== "COMPLETED") return true;
  if (!order.doneAt) return false;
  return now - new Date(order.doneAt).getTime() <= EDIT_AFTER_DONE_MINUTES * 60_000;
}

/** What createOrder needs to reserve a row. The number is allocated for you. */
export interface NewOrderInput {
  /** Stored pickup window; see Order.readyFrom. */
  readyFrom?: Date | null;
  readyTo?: Date | null;
  tenantId: string;
  businessDate: string;
  /**
   * The ONLINE station's prefix (the tenant's ORDER_NUMBER_PREFIX). A store
   * order is numbered with the store prefix from config/stations instead;
   * createOrder picks which from the channel's station.
   */
  orderNumberPrefix: string;
  idempotencyKey: string;
  items: OrderLine[];
  totals: OrderTotals;
  customer: OrderCustomer;
  /**
   * Proof the phone was verified. The route supplies it; the client cannot.
   * For a staff channel it is the moment staff took the order.
   */
  phoneVerifiedAt: Date;
  pickupAt: Date;
  /** Defaults to 'web'. */
  channel?: OrderChannel;
  paymentNote?: string | null;
  staffNote?: string | null;
}

/**
 * Result of an insert attempt.
 *
 * `created: false` means this idempotency key already had a row — the caller
 * MUST return that original order's confirmation rather than making a second.
 */
export interface CreateOrderResult {
  order: Order;
  created: boolean;
}

/** "A" + 17 -> "A-017". Zero-padded to three, as the counter tickets do. */
export function formatOrderNumber(prefix: string, seq: number): string {
  return `${prefix}-${String(seq).padStart(3, "0")}`;
}

/**
 * Why a hand-over happened.
 *
 *   first-offer    — the first time an order is handed to the printer.
 *   retry          — a confirmation window expired unconfirmed; presumed dead.
 *   manual_reprint — staff pressed 重印. The ONLY legitimate marker of a second
 *                    ticket; any second ticket without one is a bug by definition.
 */
export type PrintDeliveryReason = "first-offer" | "retry" | "manual_reprint";

/** One hand-over of a job body to the printer, as the repository returns it. */
export interface PrintDelivery {
  id: string;
  orderId: number;
  tenantId: string;
  offeredAt: string;
  expiresAt: string;
  fetchedAt: string | null;
  fetchCount: number;
  confirmedAt: string | null;
  confirmCode: string | null;
  reason: PrintDeliveryReason;
  actor: string | null;
  /**
   * The printer this hand-over went to. For a manual_reprint marker, the
   * station staff sent it to. Null on rows written before migration 011, when
   * there was one printer.
   */
  station: Station | null;
  /**
   * 改單 (migration 017): this hand-over carried that change ticket (or, on a
   * manual_reprint marker, staff asked for that change ticket again). Null =
   * the full kitchen ticket.
   */
  changeTicketId: string | null;
  /** The revision of the full ticket this hand-over rendered, when recorded. */
  ticketRevision: number | null;
}

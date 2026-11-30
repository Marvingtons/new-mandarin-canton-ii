/**
 * 九折 ORDER DISCOUNTS: whole-order, staff-only, server-priced.
 *
 * The POS sends a preset id ("10off") and nothing else: no amount, no rate.
 * The server looks the preset up here and does the arithmetic in compose.ts,
 * exactly as it prices every dish. The web's order schema has no field for a
 * discount, so a website order can never carry one (a body with `discount` is
 * a hard 400 there, like any other unknown key).
 *
 * THE MATH (owner's rule, 2026-11-29):
 *   subtotal     the pre-tax subtotal INCLUDING 加價 / 自訂 charges
 *   discount     subtotal x rate, rounded half-up to the cent
 *   tax          on (subtotal - discount)
 *   total        subtotal - discount + tax
 *
 * The stored `subtotalCents` stays the PRE-discount figure, so the 日結 report
 * reads Subtotal + Charges - Discounts + Tax = TOTAL.
 *
 * The model is general (a kind and a rate in basis points) so a second preset
 * is one line in DISCOUNT_PRESETS; the POS shows exactly one button today.
 *
 * Client-safe: the POS reads the same table to quote the total.
 */

import { basisPointsOf } from "@/lib/money";
import type { OrderTotals } from "@/lib/orders/types";

export interface DiscountPreset {
  kind: "percent";
  /** The rate in basis points: 1000 = 10%. */
  bps: number;
  /** What prints and shows: 中文 first. */
  label: string;
  labelEn: string;
}

export const DISCOUNT_PRESETS = {
  "10off": { kind: "percent", bps: 1000, label: "九折", labelEn: "10% off" },
} as const satisfies Record<string, DiscountPreset>;

export type DiscountId = keyof typeof DISCOUNT_PRESETS;

export const DISCOUNT_IDS = Object.keys(DISCOUNT_PRESETS) as [DiscountId, ...DiscountId[]];

/** The one preset the POS button toggles. */
export const POS_DISCOUNT_ID: DiscountId = "10off";

export function isDiscountId(value: unknown): value is DiscountId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(DISCOUNT_PRESETS, value);
}

/** The cents a preset takes off a pre-tax subtotal. Never more than the subtotal. */
export function discountAmountCents(subtotalCents: number, id: DiscountId): number {
  const preset: DiscountPreset = DISCOUNT_PRESETS[id];
  if (subtotalCents <= 0) return 0;
  return Math.min(subtotalCents, basisPointsOf(subtotalCents, preset.bps));
}

/**
 * Totals for a pre-tax subtotal, with or without a discount. THE one place
 * the discount meets tax: compose.ts, editPricing.ts and the POS quote all
 * call this, so the three cannot disagree by a cent.
 */
export function priceTotals(
  subtotalCents: number,
  taxRateBps: number,
  discount: DiscountId | null | undefined,
): OrderTotals {
  const discountCents = discount ? discountAmountCents(subtotalCents, discount) : 0;
  const taxable = subtotalCents - discountCents;
  const tax = basisPointsOf(taxable, taxRateBps);
  const totals: OrderTotals = {
    subtotalCents,
    taxCents: tax,
    // Payment happens at the counter, so tipping is the register's job.
    tipCents: 0,
    totalCents: taxable + tax,
  };
  if (discount && discountCents > 0) {
    totals.discountCents = discountCents;
    totals.discountLabel = DISCOUNT_PRESETS[discount].label;
    totals.discountId = discount;
  }
  return totals;
}

/** A stored order's discount in cents; 0 for every order from before discounts. */
export function discountCentsOf(totals: Partial<OrderTotals> | null | undefined): number {
  const v = Number(totals?.discountCents ?? 0);
  return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

/** The preset a stored order carries, if any (what 改單 loads the toggle from). */
export function discountIdOf(totals: Partial<OrderTotals> | null | undefined): DiscountId | null {
  if (discountCentsOf(totals) === 0) return null;
  return isDiscountId(totals?.discountId) ? totals.discountId : POS_DISCOUNT_ID;
}

/** The printed / shown label of a stored discount, 中文 then English. */
export function discountLineLabel(totals: Partial<OrderTotals> | null | undefined): string {
  const id = discountIdOf(totals);
  const preset = id ? DISCOUNT_PRESETS[id] : null;
  const zh = totals?.discountLabel || preset?.label || DISCOUNT_PRESETS[POS_DISCOUNT_ID].label;
  return preset ? `${zh} ${preset.labelEn}` : zh;
}

/**
 * 改單: did an edit turn the discount on or off? Null when it did not (an edit
 * that only moves the discounted AMOUNT, by changing dishes, is a line change
 * and its NEW TOTAL says the rest).
 *
 * A discount change is money only: it prints on the REGISTER copy and never
 * on the kitchen copy (the 2026-11-20 rule: kitchen copies carry no money).
 */
export interface DiscountChange {
  /** "九折 10% off". */
  label: string;
  /** Cents off before and after the edit; one of them is 0. */
  beforeCents: number;
  afterCents: number;
}

export function discountChange(
  before: Partial<OrderTotals> | null | undefined,
  after: Partial<OrderTotals> | null | undefined,
): DiscountChange | null {
  const was = discountIdOf(before);
  const now = discountIdOf(after);
  if (was === now) return null;
  return {
    label: discountLineLabel(now ? after : before),
    beforeCents: discountCentsOf(before),
    afterCents: discountCentsOf(after),
  };
}

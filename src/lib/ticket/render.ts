import "server-only";

import { Resvg, ensureResvg } from "@/lib/ticket/resvg";
import { isPrintable, loadTicketFonts } from "@/lib/ticket/font";
import { loadTicketMetrics } from "@/lib/ticket/measure";
import { encodeMonochromePng, findSegmentCuts } from "@/lib/ticket/png";
import { JOB_BUDGET_BYTES, jobBytesFor, planSegments } from "@/lib/ticket/segments";
import { encodeStarPrntCopies, maxStarPrntRows } from "@/lib/ticket/starprnt";
import { BLACK, Canvas, MIN_RULE_PX, WHITE } from "@/lib/ticket/layout";
import type { PlacedLine } from "@/lib/ticket/layout";
import { copyProfile, defaultCopyRoles } from "@/lib/ticket/copies";
import type { TicketCopyProfile, TicketCopyRole } from "@/lib/ticket/copies";
import { TICKET_LABELS as L } from "@/lib/ticket/glyphs";
import { formatPickupTime } from "@/lib/orders/businessDate";
import { formatCents } from "@/lib/money";
import { formatPhoneNational } from "@/lib/phone";
import { stationForChannel } from "@/config/stations";
import { isPreparationModifierId } from "@/lib/menu/preparation";
import { splitBeverages } from "@/lib/menu/beverages";
import type { Order, OrderLine } from "@/lib/orders/types";
import { isDiscountOnlyChange, type ChangedLine, type OrderChangeTicket } from "@/lib/orders/revisionDiff";
import { discountCentsOf, discountLineLabel } from "@/lib/orders/discount";
import { SURCHARGE_MODIFIER_ID } from "@/lib/kitchen/customCharge";
import { RICE_BOTH_ID, RICE_FRIED_ID, RICE_NONE_ID, RICE_STEAMED_ID } from "@/lib/menu/rice";

/**
 * Kitchen ticket renderer: order -> 80mm PNG.
 *
 * WHY AN IMAGE AND NOT ESC/POS TEXT: thermal printers' CJK code-page support
 * is a lottery — the same bytes render as 中文 on one printer, mojibake on the
 * next, and nothing at all on a third. A bitmap sidesteps the question. What
 * we send is what prints.
 *
 * WHY HAND-COMPOSED SVG AND NOT satori: satori@0.29.0 inlines the Emscripten
 * build of yoga-layout as a base64 data URI and instantiates those bytes at
 * runtime. workerd forbids that ("Wasm code generation disallowed by
 * embedder"), and satori's `init()` export is a no-op — `function Gu(A){}` — so
 * there is no hand-off that would let it accept a pre-compiled module the way
 * resvg does. A receipt is a fixed-width vertical stack; measuring advance
 * widths and stacking blocks (see layout.ts, measure.ts) is the whole job that
 * a CSS layout engine was doing here.
 *
 * THERMAL CONSTRAINTS drive the whole layout:
 *   - Pure black on pure white. No greys: thermal paper renders midtones as
 *     mud, and a dithered 50% grey is unreadable across a hot line.
 *   - No hairlines. Every rule is >= 3px so it survives the print head.
 *   - Big type. This is read at arm's length, fast, by someone cooking.
 *
 * 中文 FIRST, ENGLISH UNDER IT (2026-12-09). Every dish prints its 中文 on one
 * line, bold and the largest type in the item block, then the English under it
 * in regular weight, free to wrap. The 中文 is what the wok reads. A dish with
 * no 中文 prints its English alone, bold. (An earlier revision led with the
 * English; before that, a ⚠ EN marker flagged every missing translation.)
 * Missing glyphs are still reported — to the server log, never to paper.
 *
 * A SET MENU (a Lunch Special) prints its DISHES, not its name: each chosen
 * dish is a full-size row with its own ×N badge, and the set's name shrinks to
 * a small tag above them that carries the price. See drawSetMenu.
 */

/** 80mm at 203dpi. The standard receipt printer raster width. */
export const TICKET_WIDTH_PX = 576;

const PAD = 20;
/** Everything is laid out inside the padding. */
const CONTENT_WIDTH = TICKET_WIDTH_PX - 2 * PAD;

/** Quantity badge, and the indent every per-item detail line hangs off. */
const QTY_WIDTH = 74;
const QTY_GAP = 14;
const QTY_HEIGHT = 48;
const INDENT = QTY_WIDTH + QTY_GAP;

/**
 * Item name type, 中文 first (2026-12-09):
 *
 *   NAME_ZH_SIZE  40 bold     the 中文, ONE line, shrunk to fit rather than wrapped
 *   NAME_EN_SIZE  28 regular  the English under it, wraps freely
 *   NAME_SIZE     34 bold     the English when there is no 中文 to lead with
 *
 * The 中文 never wraps or truncates: if it is wider than its column at 40 it
 * steps down in 2px steps to NAME_ZH_MIN_SIZE. Only a name still too wide at
 * the floor (none on the menu is) is allowed to wrap, because a second line
 * is better than a cut-off dish.
 */
const NAME_ZH_SIZE = 40;
const NAME_ZH_MIN_SIZE = 28;
const NAME_EN_SIZE = 28;
const NAME_SIZE = 34;
const NAME_LINE_HEIGHT = 1.2;

/**
 * A set menu's own name, as a tag over its dishes. It was 20 regular, under
 * the 21px 落單 line, and on paper (B-005, 2026-12-10) the owner could not
 * read which set it was. Now the English dish line's size, bold: a heading
 * the register reads at arm's length, still clearly smaller than the 40px
 * dish it heads. 26 is the largest that keeps "午市套餐 Lunch Special" on one line
 * beside the money column on the register copy.
 */
const SET_TAG_SIZE = 26;
const SET_TAG_WEIGHT = 700;
/** Space between the dishes of one set; the set as a whole ends with 18. */
const SET_DISH_GAP = 8;
/** Extra space above a set's tag when an item precedes it: one English line. */
const SET_GAP_ABOVE = Math.round(NAME_EN_SIZE * NAME_LINE_HEIGHT);

/**
 * The 備註 NOTE box: a small label, and the note itself at dish-name size in
 * bold, because the kitchen reads 加辣 from arm's length.
 */
const NOTE_LABEL_SIZE = 18;
const NOTE_SIZE = 34;

/**
 * The money column on an item row.
 *
 * Fixed rather than fitted, so the amounts line up down the ticket and a
 * cashier can read the column instead of hunting for each number. 128px holds
 * "$1068.00" at 28px bold — more than six of the most expensive thing on the
 * menu — with room to spare.
 */
const PRICE_SIZE = 28;
const PRICE_WIDTH = 128;
const PRICE_GAP = 14;

/**
 * Size tiers that are the DEFAULT and therefore print nothing.
 *
 * "Individual" is what most of the menu is, and "Regular" is the implicit
 * single tier an item with no size choice resolves to (and what normalizeOrder
 * fills in for a row that carries no size at all). Printing either of them cost
 * a whole row per item and told the kitchen nothing it did not already assume.
 * Everything else — tray, cup, half a duck — prints a chip.
 */
const DEFAULT_SIZE_LABELS = new Set(["individual", "regular", ""]);

/**
 * Short English for a size chip, where the catalogue's label is too long to sit
 * inline. Anything not listed prints its own label, uppercased.
 */
const SIZE_CHIP_EN: Record<string, string> = {
  "party tray": "TRAY",
  // Not "HALF": Roasted Duck's half bird already prints 【半隻 HALF】.
  "half tray": "HALF TRAY",
};

/* ------------------------------------------------------ shape normalizer -- */

/**
 * Coerce an order into the shape the layout code assumes.
 *
 * `mapOrder` casts the JSONB columns straight through — `items: row.items as
 * OrderLine[]` (repository.ts) — so whatever is in the column IS the object
 * this renderer gets. Orders arrive here from three places and only one of them
 * is typed: the order route builds lines through `resolveOrderLine`, /kitchen
 * reprints replay a stored row, and operators write rows by hand during
 * incidents. A hand-written `items` array carries what a human types — name,
 * qty, price — and none of the fields the layout iterates.
 *
 * That is what took printing down: an item without `nameEn` put `undefined`
 * into the measurer, and `for (const ch of text)` threw "text is not iterable"
 * (minified: "A11 is not iterable"). Attempts then climbed to PRINT_FAILED and
 * the printer 520'd every download.
 *
 * A ticket is the last thing standing between a customer and food nobody
 * cooked. It renders what it has and marks what it lacks; it does not refuse
 * the order because a column was terse.
 */

/** Missing/blank text renders as this rather than throwing or printing "undefined". */
const UNNAMED = "(unnamed item)";

function asText(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (value == null) return fallback;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return fallback;
}

/** Nullable 中文: anything non-string becomes null, i.e. "fall back to English". */
function asZh(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asCount(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** An ISO instant that parses, or undefined. A bad value prints no time rather than "Invalid Date". */
function asInstant(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return Number.isNaN(new Date(value).getTime()) ? undefined : value;
}

function asCents(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/**
 * `items` may not even be an array. A jsonb column can hold an object, and a
 * TEXT column holding JSON comes back as a string — which IS iterable, so it
 * would silently render one ticket line per character.
 */
function asLines(value: unknown): OrderLine[] {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = [];
    }
  }
  if (!Array.isArray(raw)) {
    // An object keyed "0","1",… is what a malformed insert usually produces.
    raw = raw && typeof raw === "object" ? Object.values(raw) : [];
  }
  return (raw as unknown[])
    .filter((line): line is Record<string, unknown> => !!line && typeof line === "object")
    .map((line) => {
      const mods = Array.isArray(line.modifiers) ? line.modifiers : [];
      return {
        itemId: asText(line.itemId, "unknown"),
        nameEn: asText(line.nameEn).trim() || UNNAMED,
        nameZh: asZh(line.nameZh),
        sizeId: asText(line.sizeId, "regular"),
        // "regular" is the tier the layout treats as implicit, so an absent
        // size prints nothing rather than an empty size line.
        sizeLabel: asText(line.sizeLabel, "regular"),
        sizeLabelZh: asZh(line.sizeLabelZh),
        quantity: asCount(line.quantity, 1),
        modifiers: mods
          .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
          .map((m, i) => ({
            id: asText(m.id, `mod-${i}`),
            nameEn: asText(m.nameEn).trim() || UNNAMED,
            nameZh: asZh(m.nameZh),
            priceCents: asCents(m.priceCents),
          })),
        specialInstructions: asZh(line.specialInstructions),
        unitCents: asCents(line.unitCents),
        lineCents: asCents(line.lineCents),
      } as OrderLine;
    });
}

/** The subset of the order this renderer reads, guaranteed well-formed. */
function normalizeOrder(order: Order): Order {
  const customer = (order.customer ?? {}) as unknown as Record<string, unknown>;
  const totals = (order.totals ?? {}) as unknown as Record<string, unknown>;
  return {
    ...order,
    orderNumber: asText(order.orderNumber, "-"),
    items: asLines(order.items),
    customer: {
      ...(order.customer ?? {}),
      name: asText(customer.name).trim() || "-",
      phone: asText(customer.phone).trim() || "-",
      scheduledFor: asInstant(customer.scheduledFor),
      pickupAsap: customer.pickupAsap === true,
    },
    totals: {
      ...(order.totals ?? {}),
      subtotalCents: asCents(totals.subtotalCents),
      taxCents: asCents(totals.taxCents),
      tipCents: asCents(totals.tipCents),
      totalCents: asCents(totals.totalCents),
      // 九折: absent on every order without one; 0 then, and no line prints.
      discountCents: discountCentsOf(order.totals),
    },
  } as Order;
}

/**
 * The 中文 when we have it AND can draw it, otherwise null.
 *
 * A null here means "print the English alone". It is NOT marked on paper any
 * more: with the catalogue fully translated a missing 中文 is either a
 * hand-written row or a forgotten `npm run build:ticket-font`, and both of
 * those are reported to the server log by rasterizeTicket. A ⚠ on a ticket is
 * a warning to someone who cannot act on it.
 */
function zhIfPrintable(zh: string | null, coverage: Set<number>): string | null {
  if (zh && zh.trim().length > 0 && isPrintable(zh, coverage)) return zh;
  return null;
}

/**
 * The size chip, or null for a default tier.
 *
 * Exception-based on purpose: individual is what most of the menu is, so
 * marking it cost one row on every single item. `【餐盤 TRAY】` is one bracketed
 * token that rides along at the end of the English name — the wrapper treats a
 * 【…】 run as a single atom, so it moves whole or wraps whole, and it can never
 * split across two lines.
 */
function sizeChip(line: OrderLine, coverage: Set<number>): string | null {
  const label = line.sizeLabel.trim();
  if (DEFAULT_SIZE_LABELS.has(label.toLowerCase())) return null;
  const en = SIZE_CHIP_EN[label.toLowerCase()] ?? label.toUpperCase();
  const zh = zhIfPrintable(line.sizeLabelZh, coverage);
  return zh ? `【${zh} ${en}】` : `【${en}】`;
}

/** One name row as drawn, so a REMOVED line can be struck through it. */
interface NameRow {
  x: number;
  y: number;
  width: number;
  h: number;
}

/**
 * Text placed inside a group whose top is `groupTop` on the main canvas,
 * recording each wrapped line as a NameRow.
 */
function textWithRows(
  col: Canvas,
  groupTop: number,
  text: string,
  opts: Parameters<Canvas["text"]>[1],
  rows: NameRow[],
): void {
  const before = col.placed.length;
  const top = groupTop + col.height + (opts.marginTop ?? 0);
  col.text(text, opts);
  const lh = opts.size * (opts.lineHeight ?? NAME_LINE_HEIGHT);
  col.placed.slice(before).forEach((p, i) => {
    rows.push({ x: p.x, y: top + i * lh, width: p.width, h: lh });
  });
}

/** The largest 中文 size, in 2px steps, at which `zh` fits on one line. */
function zhFitSize(c: Canvas, zh: string, width: number): number {
  let size = NAME_ZH_SIZE;
  while (size > NAME_ZH_MIN_SIZE && c.measure(zh, size, 700) > width) size -= 2;
  return size;
}

/**
 * One dish row: the ×N badge, the 中文 on one line, the English under it.
 *
 *   ×2  招牌大拼盤                              $49.90
 *       Mandarin Special 【餐盤 TRAY】
 *
 * The line total, when there is one, rides the FIRST row (the 中文),
 * right-aligned in the fixed money column; the English below it runs the full
 * width. Shared by a standalone item and by each dish of a set menu, so the two
 * are the same size by construction.
 */
function drawDishRow(
  c: Canvas,
  dish: { quantity: number; zh: string | null; en: string },
  priceCents: number | null,
  rows: NameRow[],
): void {
  const column = CONTENT_WIDTH - INDENT;
  // The money column is reserved on the name's FIRST line only.
  const firstLine = priceCents !== null ? column - PRICE_WIDTH - PRICE_GAP : column;

  // The badge and the name sit on one row, so the row's height is whichever is
  // taller — a two-line name pushes the row, a short one leaves the badge's
  // 48px as the floor.
  const rowTop = c.height;
  c.rect(0, rowTop, QTY_WIDTH, QTY_HEIGHT);
  c.place(0, rowTop + 4, QTY_WIDTH, (badge) => {
    badge.text(`×${dish.quantity}`, {
      size: 34,
      weight: 700,
      color: WHITE,
      align: "center",
    });
  });

  const firstSize = dish.zh ? zhFitSize(c, dish.zh, firstLine) : NAME_SIZE;
  const nameHeight = c.group(INDENT, column, (col) => {
    if (dish.zh) {
      textWithRows(col, rowTop, dish.zh, {
        size: firstSize,
        weight: 700,
        lineHeight: NAME_LINE_HEIGHT,
        firstLineMaxWidth: firstLine,
      }, rows);
      textWithRows(col, rowTop, dish.en, {
        size: NAME_EN_SIZE,
        weight: 400,
        lineHeight: NAME_LINE_HEIGHT,
        marginTop: 2,
      }, rows);
    } else {
      textWithRows(col, rowTop, dish.en, {
        size: NAME_SIZE,
        weight: 700,
        lineHeight: NAME_LINE_HEIGHT,
        firstLineMaxWidth: firstLine,
      }, rows);
    }
  });
  if (nameHeight < QTY_HEIGHT) c.space(QTY_HEIGHT - nameHeight);

  // `lineCents` IS qty × unit: resolveLinePrice does that multiplication in
  // integer cents, once, at order time, and stores the result — which is also
  // the number that was summed into the subtotal below. Multiplying again here
  // would be the same arithmetic on a good row and a column that does not add
  // up to its own subtotal on a hand-written one. ticket:sample asserts both.
  if (priceCents !== null) {
    const drop = ((firstSize - PRICE_SIZE) * NAME_LINE_HEIGHT) / 2;
    c.place(CONTENT_WIDTH - PRICE_WIDTH, rowTop + drop, PRICE_WIDTH, (money) => {
      money.text(formatCents(priceCents), {
        size: PRICE_SIZE,
        weight: 700,
        align: "right",
      });
    });
  }
}

/**
 * Side line type (2026-12-09): "● 炒飯" in bold at 32, then the English after it
 * on the same baseline at 24 regular. Indented under the dish and led by the
 * bullet, so it still reads as part of the dish above and not as an item of
 * its own; its 中文 is a step under the dish's 40. The 中文 follows the dish
 * rule: one line, shrunk to fit, never wrapped or cut.
 */
const SIDE_ZH_SIZE = 32;
const SIDE_ZH_MIN_SIZE = 24;
const SIDE_EN_SIZE = 24;
/**
 * A side with no 中文 prints its English alone, bold, at the bilingual line's
 * English size: never larger than a side that has 中文 ("No onions" must not
 * outshout "● 炒飯 Fried Rice").
 */
const SIDE_EN_ONLY_SIZE = SIDE_EN_SIZE;
const SIDE_LINE_HEIGHT = 1.25;
const SIDE_GAP = 10;
/** Narrower than this beside the 中文, and the English drops to its own line. */
const SIDE_EN_MIN_WIDTH = 140;

/** ● side lines: what a dish comes with, and a POS surcharge's amount. */
function drawSides(
  c: Canvas,
  mods: OrderLine["modifiers"],
  coverage: Set<number>,
  showPrice: boolean,
): void {
  const column = CONTENT_WIDTH - INDENT;
  for (const [i, mod] of mods.entries()) {
    const zh = zhIfPrintable(mod.nameZh, coverage);
    // A POS surcharge (加價) says what it added, on the copy that shows money;
    // the line total above already includes it.
    const added =
      showPrice && mod.id === SURCHARGE_MODIFIER_ID && mod.priceCents > 0
        ? ` +${formatCents(mod.priceCents)}`
        : "";
    const en = `${mod.nameEn}${added}`;
    if (i === 0) c.space(5);

    if (!zh) {
      c.text(`● ${en}`, {
        size: SIDE_EN_ONLY_SIZE,
        weight: 700,
        lineHeight: SIDE_LINE_HEIGHT,
        x: INDENT,
        maxWidth: column,
      });
      continue;
    }

    const lead = `● ${zh}`;
    let size = SIDE_ZH_SIZE;
    while (size > SIDE_ZH_MIN_SIZE && c.measure(lead, size, 700) > column) size -= 2;
    const top = c.height;
    c.text(lead, { size, weight: 700, lineHeight: SIDE_LINE_HEIGHT, x: INDENT, maxWidth: column });
    const zhBox = c.height - top;

    const enX = INDENT + c.measure(lead, size, 700) + SIDE_GAP;
    const enWidth = CONTENT_WIDTH - enX;
    if (enWidth >= SIDE_EN_MIN_WIDTH) {
      // Same baseline as the 中文; a long English wraps under itself.
      const dy = c.baseline(size, SIDE_LINE_HEIGHT) - c.baseline(SIDE_EN_SIZE, SIDE_LINE_HEIGHT);
      const enHeight = c.place(enX, top + dy, enWidth, (col) => {
        col.text(en, { size: SIDE_EN_SIZE, weight: 400, lineHeight: SIDE_LINE_HEIGHT });
      });
      if (dy + enHeight > zhBox) c.space(dy + enHeight - zhBox);
    } else {
      c.text(en, {
        size: SIDE_EN_SIZE,
        lineHeight: SIDE_LINE_HEIGHT,
        x: INDENT + c.measure("● ", size, 700),
        maxWidth: column - c.measure("● ", size, 700),
      });
    }
  }
}

function drawNote(c: Canvas, note: string | undefined): void {
  if (!note) return;
  c.box(
    { x: INDENT, width: CONTENT_WIDTH - INDENT, border: 3, padding: 8, marginTop: 8 },
    (box) => {
      box.text(`${L.note} NOTE`, { size: NOTE_LABEL_SIZE, weight: 700 });
      box.text(note, { size: NOTE_SIZE, weight: 700, lineHeight: 1.25 });
    },
  );
}

/** The rice choice: a component of a set, but never what makes a line one. */
const RICE_MODIFIER_IDS = new Set([RICE_STEAMED_ID, RICE_FRIED_ID, RICE_BOTH_ID, RICE_NONE_ID]);

/**
 * A SET MENU: a combo line whose modifiers include a real dish choice.
 *
 * Today that is the Lunch Special, whose entrée is a modifier (see
 * data/combo-items.ts). Family and Big Family dinners are combos too, but
 * their only modifier is the rice: their dishes are fixed by the set's NAME,
 * so dropping the name would leave the kitchen a ticket that says "Steamed
 * Rice". They keep the ordinary layout, and become set menus here on their own
 * the day they carry dish choices.
 */
function isSetMenuLine(line: OrderLine): boolean {
  return (
    line.itemId.startsWith("combo-") &&
    line.modifiers.some(
      (m) =>
        !RICE_MODIFIER_IDS.has(m.id) &&
        m.id !== SURCHARGE_MODIFIER_ID &&
        !isPreparationModifierId(m.id),
    )
  );
}

/**
 * A set menu, as the kitchen cooks it (2026-12-09):
 *
 *   午市套餐 Lunch Special                        $16.25
 *   ×1  炒飯
 *       Fried Rice
 *   ×1  椒鹽雞翼
 *       Salt Pepper Chicken Wings
 *
 * The set's name was the big line and its dishes were 26px ● bullets under
 * it, which put the type the wok needs at the size it does not read. Now each
 * dish is a full-size row (drawDishRow, the same call a standalone item makes)
 * and the name is a small tag that only says which set, and what it cost.
 * The price prints ONCE, on the tag, so the money column still adds up.
 */
function drawSetMenu(
  c: Canvas,
  line: OrderLine,
  coverage: Set<number>,
  showPrice: boolean,
  rows: NameRow[],
  afterItem: boolean,
): void {
  const zh = zhIfPrintable(line.nameZh, coverage);
  const chip = sizeChip(line, coverage);
  const tag = [zh, line.nameEn, chip].filter(Boolean).join(" ");
  const priceWidth = showPrice ? PRICE_WIDTH + PRICE_GAP : 0;

  // A set under another item opens with an English line's worth of air, so
  // its tag reads as the head of the dishes below, not the tail of the dish
  // above. The tag-to-first-dish gap stays tight.
  if (afterItem) c.space(SET_GAP_ABOVE);
  const top = c.height;
  c.group(INDENT, CONTENT_WIDTH - INDENT, (col) => {
    textWithRows(col, top, tag, {
      size: SET_TAG_SIZE,
      weight: SET_TAG_WEIGHT,
      lineHeight: NAME_LINE_HEIGHT,
      firstLineMaxWidth: CONTENT_WIDTH - INDENT - priceWidth,
    }, rows);
  });
  if (showPrice) {
    c.place(CONTENT_WIDTH - PRICE_WIDTH, top, PRICE_WIDTH, (money) => {
      money.text(formatCents(line.lineCents), {
        size: SET_TAG_SIZE,
        weight: 700,
        lineHeight: NAME_LINE_HEIGHT,
        align: "right",
      });
    });
  }
  c.space(4);

  // The rice is what the set COMES WITH, not a dish the customer ordered. As
  // a full "×1 炒飯 Fried Rice" row (B-003, 2026-12-10) it read as a second,
  // separately charged item. It prints as a ● side under the entrée instead,
  // exactly as an à la carte entrée prints its included rice, so the set's
  // one price on the tag is visibly the whole of it.
  const dishes = line.modifiers.filter(
    (m) => m.id !== SURCHARGE_MODIFIER_ID && !RICE_MODIFIER_IDS.has(m.id),
  );
  const extras = line.modifiers.filter(
    (m) => RICE_MODIFIER_IDS.has(m.id) || m.id === SURCHARGE_MODIFIER_ID,
  );
  for (const [i, dish] of dishes.entries()) {
    if (i > 0) c.space(SET_DISH_GAP);
    drawDishRow(
      c,
      { quantity: line.quantity, zh: zhIfPrintable(dish.nameZh, coverage), en: dish.nameEn },
      null,
      rows,
    );
  }
  drawSides(c, extras, coverage, showPrice);
}

/**
 * One order line. Returns its name rows, for the strike on a REMOVED line.
 *
 *   ×2  招牌大拼盤                              $49.90
 *       Mandarin Special 【餐盤 TRAY】
 *       ● 加辣 / Extra Spicy
 *       ┌ 備註 NOTE ─────────────────┐
 *
 * A set menu prints as its dishes instead; see drawSetMenu.
 *
 * `showPrice` is false on the kitchen copy, which takes the money column back
 * and gives the whole width to the name. `afterItem` is true when another item
 * was drawn just above, in the same block.
 */
function drawLine(
  c: Canvas,
  line: OrderLine,
  coverage: Set<number>,
  showPrice: boolean,
  afterItem = false,
): NameRow[] {
  const rows: NameRow[] = [];

  if (isSetMenuLine(line)) {
    drawSetMenu(c, line, coverage, showPrice, rows, afterItem);
  } else {
    // The preparation choice (steamed vs fried rice on #116) IS the dish: the
    // menu name is a "Fried/Steamed" either/or the customer just resolved, so
    // the resolved rice prints ON the item line and is lifted out of the ●
    // side loop below. Any OTHER modifiers still print beneath as sides. See
    // lib/menu/preparation.ts.
    const prep = line.modifiers.find((m) => isPreparationModifierId(m.id)) ?? null;
    const sideModifiers = prep
      ? line.modifiers.filter((m) => m.id !== prep.id)
      : line.modifiers;

    // The size chip rides the English line: 【…】 wraps as one atom.
    const chip = sizeChip(line, coverage);
    const baseEn = prep ? prep.nameEn : line.nameEn;
    drawDishRow(
      c,
      {
        quantity: line.quantity,
        zh: zhIfPrintable(prep ? prep.nameZh : line.nameZh, coverage),
        en: chip ? `${baseEn} ${chip}` : baseEn,
      },
      showPrice ? line.lineCents : null,
      rows,
    );
    drawSides(c, sideModifiers, coverage, showPrice);
  }

  drawNote(c, line.specialInstructions);
  c.space(18);
  return rows;
}

/** A block heading: "+ 加 ADDED", ruled under so it reads as a section. */
function blockHeading(c: Canvas, mark: string, zh: string, en: string, coverage: Set<number>): void {
  const z = zhIfPrintable(zh, coverage);
  c.text(`${mark} ${z ? `${z} ` : ""}${en}`, { size: 40, weight: 700, marginTop: 10 });
  c.rule(MIN_RULE_PX, 4, 14);
}

/** The size as the 改 line names it: 中文 when printable, else English. */
function sizeName(line: OrderLine, coverage: Set<number>): string {
  if (line.custom) return formatCents(line.unitCents);
  const zh = zhIfPrintable(line.sizeLabelZh, coverage);
  const label = line.sizeLabel.trim();
  const en = SIZE_CHIP_EN[label.toLowerCase()] ?? label;
  return zh ?? en;
}

function modifierNames(line: OrderLine, coverage: Set<number>): string {
  const names = line.modifiers.map((m) => zhIfPrintable(m.nameZh, coverage) ?? m.nameEn);
  return names.length > 0 ? names.join(" ") : "-";
}

/** "2 → 3", "餐盤 → 半盤", "備註 加辣 → 走辣": one line per field that moved. */
function changeSummary(ch: ChangedLine, coverage: Set<number>): string[] {
  const out: string[] = [];
  for (const field of ch.fields) {
    if (field === "quantity") out.push(`${ch.before.quantity} → ${ch.after.quantity}`);
    if (field === "size") out.push(`${sizeName(ch.before, coverage)} → ${sizeName(ch.after, coverage)}`);
    if (field === "modifiers") {
      out.push(`${modifierNames(ch.before, coverage)} → ${modifierNames(ch.after, coverage)}`);
    }
    if (field === "note") {
      const before = (ch.before.specialInstructions ?? "").trim() || "-";
      const after = (ch.after.specialInstructions ?? "").trim() || "-";
      out.push(`${L.note} ${before} → ${after}`);
    }
  }
  return out;
}

/**
 * The body of a 改單 CHANGE TICKET: only the blocks that have something in
 * them, then one footer line. ADDED lines print exactly like a kitchen line.
 * REMOVED lines print the same way with a heavy strike through the name, so
 * a torn-off half still says "not this". A CHANGED line is the dish as it is
 * NOW, then the move in large type ("2 → 3").
 */
function drawChangeBlocks(
  c: Canvas,
  change: OrderChangeTicket,
  coverage: Set<number>,
  showPrice: boolean,
): void {
  const { diff } = change;
  if (diff.added.length > 0) {
    blockHeading(c, "+", L.added, "ADDED", coverage);
    for (const [i, line] of diff.added.entries()) drawLine(c, line, coverage, showPrice, i > 0);
  }
  if (diff.removed.length > 0) {
    blockHeading(c, "-", L.removed, "REMOVED", coverage);
    for (const [i, line] of diff.removed.entries()) {
      // Removed lines carry no price: the money is in the new total.
      const rows = drawLine(c, line, coverage, false, i > 0);
      /* A heavy strike through the middle of every NAME row — the 中文, the
         English, and on a set menu its tag and every dish — at the rows
         drawLine reports. Sides and notes are left readable. */
      for (const row of rows) {
        const weight = Math.max(MIN_RULE_PX, Math.round(row.h * 0.12));
        c.rect(row.x, row.y + row.h * 0.52 - weight / 2, row.width, weight);
      }
    }
  }
  if (diff.changed.length > 0) {
    blockHeading(c, L.changed, "", "CHANGED", coverage);
    for (const [i, ch] of diff.changed.entries()) {
      // A note that moved is printed once, as "備註 old → new", not twice.
      const now = ch.fields.includes("note") ? { ...ch.after, specialInstructions: undefined } : ch.after;
      drawLine(c, now, coverage, false, i > 0);
      c.space(-12);
      for (const move of changeSummary(ch, coverage)) {
        c.box({ x: INDENT, width: CONTENT_WIDTH - INDENT, border: 4, padding: 6, marginTop: 4 }, (b) => {
          b.text(move, { size: 38, weight: 700, lineHeight: 1.2 });
        });
      }
      c.space(18);
    }
  }
  const zh = zhIfPrintable(L.unchanged, coverage);
  c.rule(5);
  c.text(
    `${zh ? `${zh} ` : ""}OTHER ${diff.unchangedCount} ITEM${diff.unchangedCount === 1 ? "" : "S"} UNCHANGED`,
    { size: 28, weight: 700, marginTop: 4 },
  );
}

export interface RenderTicketOptions {
  timezone: string;
  /**
   * How many copies this order prints. Defaults to 1 here so scripts and
   * fixtures stay single; the print route passes the tenant setting.
   *
   * On the starprnt path this is NOT a stacking instruction — each copy is
   * rendered separately and cut from the last (see renderCutCopies). It is
   * still used here to pick each copy's profile, which needs to know the total.
   */
  copies?: number;
  /**
   * Which copy this render IS, 0-based. Set only by renderCutCopies; when
   * absent the compositor falls back to stacking, which is what the PNG path
   * and the preview still do.
   */
  copyIndex?: number;
  /**
   * Which copy is which, and therefore what each shows. The print route passes
   * the tenant's configured roles; everything else takes the default sequence
   * for `copies`. See lib/ticket/copies.ts.
   */
  copyRoles?: TicketCopyRole[] | null;
  /** Printed in the header so a reprint is obvious at the pass. */
  reprint?: boolean;
  /**
   * 改單: render a CHANGE TICKET instead of the full ticket. Same header,
   * copies and money rules; the items become the + / - / 改 blocks of this
   * stored diff. See docs/edit-order.md and lib/orders/revisionDiff.ts.
   */
  change?: OrderChangeTicket | null;
  /**
   * A FULL ticket of an order that has been edited (the Receipt view, a
   * 重印): its revision, printed as 已改 REVISED 第N次 beside the number.
   * 0 or absent prints nothing, so every unedited order is unchanged.
   */
  revision?: number;
}

/** What a composed ticket actually printed in money terms. */
export interface TicketMoney {
  /** The profile this copy rendered under. */
  role: TicketCopyRole;
  /** Line totals as printed, in order. Empty when the copy shows no prices. */
  lineCents: number[];
  /** The totals block as printed, or null when the copy omits it. */
  totals: { subtotal: number; discount: number; tax: number; tip: number; total: number } | null;
}

/**
 * The copies a job really prints. Normally exactly what was configured; a 改單
 * change ticket that only turns 九折 on or off is MONEY ONLY, so its kitchen
 * copy is dropped and the register copy prints alone (kitchen copies carry no
 * money, 2026-11-20). Applied at both entry points; idempotent.
 */
export function effectiveCopyPlan(options: RenderTicketOptions): RenderTicketOptions {
  if (!isDiscountOnlyChange(options.change)) return options;
  const copies = Math.max(1, options.copies ?? 1);
  const plan = (options.copyRoles && options.copyRoles.length === copies
    ? options.copyRoles
    : defaultCopyRoles(copies)
  ).filter((r) => r !== "kitchen");
  const roles: TicketCopyRole[] = plan.length > 0 ? plan.map((r) => (r === "all" ? "register" : r)) : ["register"];
  if (roles.length === copies) return options;
  // A caller asking for one copy by index (the board's ticket view) gets the
  // register copy whichever it asked for: there is no kitchen copy to show.
  const copyIndex =
    options.copyIndex === undefined ? undefined : Math.min(options.copyIndex, roles.length - 1);
  return { ...options, copies: roles.length, copyRoles: roles, copyIndex };
}

/** The takeout order number: bold, but a clear step under the phone. */
export const TAKEOUT_NUMBER_SIZE = 60;
/** The register copy's "$" square: the order number's line box, 60 x 1.1. */
const PAID_BADGE_SIZE = Math.round(TAKEOUT_NUMBER_SIZE * 1.1);
/** The "$" inside it. */
const PAID_BADGE_GLYPH = 48;
/** The phone's ceiling; a NANP number lands at 72, the most 536px holds. */
const PHONE_MAX_SIZE = 96;
/** Never at or below the number: a long foreign number wraps instead. */
const PHONE_MIN_SIZE = TAKEOUT_NUMBER_SIZE + 6;

/** The largest size, in even steps, at which `phone` fits on one line. */
export function phoneSize(
  phone: string,
  metrics: { measure(text: string, size: number, weight: 400 | 700): number },
): number {
  let size = PHONE_MAX_SIZE;
  while (size > PHONE_MIN_SIZE && metrics.measure(phone, size, 700) > CONTENT_WIDTH) size -= 2;
  return size;
}

/**
 * Compose the ticket as SVG and report what was laid out.
 *
 * Exported separately from the rasterizer so tests and scripts can assert on
 * geometry — line widths, total height — without paying for a PNG.
 */
export async function composeTicketSvg(
  raw: Order,
  options: RenderTicketOptions,
): Promise<{
  svg: string;
  height: number;
  /** Every line as placed, so callers can assert none overflows its column. */
  lines: PlacedLine[];
  /** Codepoints drawn as .notdef because the subset lacks them. */
  missing: number[];
  /** What each composed copy printed in money terms, in copy order. */
  money: TicketMoney[];
}> {
  // Every field the layout reads is made well-formed HERE, once, before any
  // measurement runs. Nothing below this line may assume a typed order.
  const order = normalizeOrder(raw);
  options = effectiveCopyPlan(options);

  const [fonts, metrics] = await Promise.all([
    loadTicketFonts(),
    loadTicketMetrics(),
  ]);
  const { coverage } = fonts;

  /* A TIME PRINTS ONLY WHEN SOMEONE CHOSE IT. An ASAP order's ready window is
     an estimate the board already shows; printing it put a big, confident
     time on paper that nobody had agreed to. A chosen time (the customer's
     slot online, staff's "Scheduled for" on the POS) is a promise, so it
     prints as one time, not a window. */
  const chosenTime = order.customer.scheduledFor
    ? formatPickupTime(order.customer.scheduledFor, options.timezone)
    : null;
  const placedLabel = formatPickupTime(order.createdAt, options.timezone);

  const c = new Canvas(CONTENT_WIDTH, metrics);

  /**
   * How many copies this composer draws.
   *
   * THE CUT MOVED. This used to stack every copy into one tall image with a
   * printed tear line between them, because a mid-job cut looked undocumented
   * for image media. It is documented for COMMAND media: Star's CloudPRNT
   * media-type appendix routes cut control "in print data" for the vnd.star
   * formats, and StarPRNT Rev. 4.01's Auto-cutter gives the bytes. So on the
   * starprnt path each copy is now rendered on its own and separated by a real
   * full cut — see renderCutCopies and lib/ticket/starprnt.ts.
   *
   * This loop still stacks when asked to, which is what the PNG path and the
   * preview do: a browser cannot act on a cut command, so a tear line remains
   * the honest thing to draw there. `copyIndex` is how renderCutCopies asks
   * for exactly one copy, drawn as the Nth.
   */
  const copies = Math.max(1, options.copies ?? 1);
  const only = options.copyIndex;
  const first = only ?? 0;
  const last = only ?? copies - 1;
  const printed: TicketMoney[] = [];

  for (let copy = first; copy <= last; copy++) {
    /**
     * WHAT THIS COPY IS. Everything below reads these flags; there is no second
     * renderer for the kitchen copy. See lib/ticket/copies.ts.
     */
    const profile: TicketCopyProfile = copyProfile(copy, copies, options.copyRoles);

    // The tear line, only when this composer is actually stacking. A single
    // requested copy is its own piece of paper and needs no tear mark; drawing
    // one at the top of copy 2 of 3 would print a dashed rule above a ticket
    // that a cutter already separated.
    if (copy > first && only === undefined) {
      // Generous whitespace so a slightly-off tear still misses the type, and
      // a dashed rule so it reads as "tear here" rather than as another
      // section divider.
      c.space(26);
      c.tearLine();
      c.space(26);
    }

  /* NO COPY BAR. The 廚房 KITCHEN and 收銀 REGISTER bars, top and bottom,
     came off both copies at the owner's request (2026-11-20): the register
     copy is told apart by its "$" badge beside the number and by its money,
     and the kitchen copy carries no marker at all. */

  /* ---------------- rerouted (timed failover) ---------------- */
  /* ONE LINE, boxed rather than inverted so it cannot be read as the
     channel band below it, and before the header so it is seen first: this ticket
     came out of the other printer because its own had gone silent, and it
     still belongs to the station it names (a web order rerouted to the
     counter still goes in a takeout bag). */
  if (order.reroutedFrom) {
    const zhFrom = zhIfPrintable(
      `${L.reroutedFrom}${order.reroutedFrom === "online" ? L.stationOnline : L.stationStore}`,
      coverage,
    );
    const en = `REROUTED FROM ${order.reroutedFrom === "online" ? "ONLINE" : "STORE"}`;
    const line = zhFrom ? `${zhFrom} ${en}` : en;
    // One line, always: the largest size that fits inside the box.
    let size = 34;
    while (size > 20 && metrics.measure(line, size, 700) > CONTENT_WIDTH - 24) size -= 2;
    c.box({ border: 4, padding: 4, marginTop: 0 }, (box) => {
      box.text(line, { size, weight: 700, align: "center" });
    });
    c.space(10);
  }

  /* ---------------- header ---------------- */
  /* The order number first, in plain black type over white, then who it is
     for. (There used to be a second, inverted dine-in header for a table;
     dine-in is retired, and a historical dine_in row prints this header like
     any other store order.) */
  const reprintChip = (top: number, right: number) => {
    // Right-aligned inverted chip, overlaid on a row that is already drawn.
    const label = `${L.reprint} REPRINT`;
    const w = metrics.measure(label, 24, 700) + 20;
    c.rect(right - w, top, w, 24 * 1.2 + 6);
    c.place(right - w, top + 3, w, (chip) => {
      chip.text(label, { size: 24, weight: 700, color: WHITE, align: "center" });
    });
  };

  // No 外賣 TAKEOUT line: the channel line below already says what this
  // ticket is, and the pass reads the number first. One step down from the
  // old 96: the phone below is the largest type on the ticket, and the
  // number must not compete with it.
  const change = options.change ?? null;
  let numberTop = c.height;
  if (change) {
    /* 改單 CHANGE · A-002 is the largest thing on a change ticket, inverted,
       so nobody at the pass can take it for a new order. The order number is
       the original's: an edit never renumbers. The revision and the time it
       was saved sit under it, where the badge and chips go. */
    const zh = zhIfPrintable(L.change, coverage);
    const band = `${zh ? `${zh} ` : ""}CHANGE · ${order.orderNumber}`;
    let size = TAKEOUT_NUMBER_SIZE;
    while (size > 30 && metrics.measure(band, size, 700) > CONTENT_WIDTH - 24) size -= 2;
    c.banner(band, { size, padY: 10 });
    const revZh = zhIfPrintable(`${L.revisionBefore}${change.revision}${L.revisionAfter}`, coverage);
    numberTop = c.height + 10;
    c.text(
      `${revZh ? `${revZh} ` : ""}REV ${change.revision} · ${formatPickupTime(change.savedAt, options.timezone)}`,
      { size: 34, weight: 700, lineHeight: 1.1, marginTop: 10 },
    );
    c.space(Math.max(0, numberTop + PAID_BADGE_SIZE - c.height));
  } else {
    c.text(order.orderNumber, { size: TAKEOUT_NUMBER_SIZE, weight: 700, lineHeight: 1.1 });
  }
  /* THE REGISTER COPY'S BADGE: a filled square with a white "$", the height
     of the order number, in the top-right corner of the number's row. No
     words with it. The kitchen copy has nothing here. A reprint chip, when
     there is one, sits to its left. */
  let chipRight = CONTENT_WIDTH;
  if (profile.paidBadge) {
    const side = PAID_BADGE_SIZE;
    c.rect(CONTENT_WIDTH - side, numberTop, side, side);
    c.place(CONTENT_WIDTH - side, numberTop + (side - PAID_BADGE_GLYPH * 1.2) / 2, side, (badge) => {
      badge.text("$", { size: PAID_BADGE_GLYPH, weight: 700, color: WHITE, align: "center" });
    });
    chipRight = CONTENT_WIDTH - side - 12;
  }
  if (options.reprint) {
    reprintChip(numberTop, chipRight);
    chipRight -= metrics.measure(`${L.reprint} REPRINT`, 24, 700) + 20 + 10;
  }
  /* 已改 REVISED 第2次 on a FULL ticket of an edited order, so a receipt or a
     reprint is never mistaken for the contents the kitchen first saw. */
  if (!change && (options.revision ?? 0) > 0) {
    const zh = zhIfPrintable(
      `${L.revised} ${L.revisionBefore}${options.revision}${L.revisionAfter}`,
      coverage,
    );
    const label = zh ? `${zh} REVISED` : `REVISED ${options.revision}`;
    const w = metrics.measure(label, 24, 700) + 20;
    c.rect(chipRight - w, numberTop, w, 24 * 1.2 + 6);
    c.place(chipRight - w, numberTop + 3, w, (chip) => {
      chip.text(label, { size: 24, weight: 700, color: WHITE, align: "center" });
    });
  }

  /* A staff-entered order says so, inverted, under the number: there is no
     customer refreshing a confirmation page for it, and the person at the
     counter may be the one who took the call. Web orders print nothing here. */
  if (order.channel === "phone" || order.channel === "walk_in") {
    const zh = zhIfPrintable(order.channel === "phone" ? L.phoneOrder : L.walkIn, coverage);
    const en = order.channel === "phone" ? "PHONE ORDER" : "WALK-IN";
    c.banner(zh ? `${zh} ${en}` : en, { size: 30, marginTop: 6 });
  }

  /* THE PHONE IS THE BIGGEST THING ON THE TICKET. It is what the counter
     calls out and what the customer recognises, so it prints as
     (858) 207-7770 at the largest size that keeps it on one line, with a
     small 電話 label above it. A walk-in who gave no number prints none. */
  if (order.customer.phone !== "-") {
    const phone = formatPhoneNational(order.customer.phone);
    c.text(L.phone, { size: 24, weight: 700, marginTop: 8 });
    c.text(phone, { size: phoneSize(phone, metrics), weight: 700, lineHeight: 1.1 });
  }

  const storeOrder = stationForChannel(order.channel ?? "web") === "store";

  /* SCHEDULED, right under the phone, on a store order staff set a time
     for. Heavier border than any other box on the ticket: a phone order for
     5:30 that gets cooked at 4:15 is the mistake this exists to stop. The
     time stays a step under the phone, which remains the largest type. */
  if (storeOrder && chosenTime) {
    c.box({ border: 6, padding: 10, marginTop: 8 }, (box) => {
      box.text(`${L.scheduled} SCHEDULED`, { size: 28, weight: 700 });
      box.text(chosenTime, { size: 60, weight: 700, lineHeight: 1.1 });
    });
  } else if (storeOrder && order.customer.pickupAsap) {
    /* A staff order taken as ASAP (盡快): said in words, never as an
       estimated clock time, so nobody reads a promise that was not made.
       ONE PLAIN LINE, no box (2026-12-09): ASAP is the ordinary case and
       the old 52px box spent a band of paper saying so. The right of the
       line stays empty on purpose — staff handwrite the price there. A
       chosen time keeps its big box above. */
    c.text(`${L.pickupShort} ${L.asap} ASAP`, {
      size: 24,
      weight: 700,
      lineHeight: 1.2,
      marginTop: 10,
      marginBottom: 4,
    });
  }

  /* The name only on a website order. A store order (phone, walk-in) is
     called by its number and phone at the counter, so it prints no 客人
     line at all. Decided by the CHANNEL'S station, not order.station: a
     reprint or a failover that moves a web ticket to the counter printer
     is still a web order and keeps its name. */
  if (!storeOrder) {
    c.text(`${L.customer} ${order.customer.name}`, { size: 34, weight: 700, marginTop: 4 });
  }

  /* PICKUP only when the customer picked a slot. ASAP prints no box. */
  if (!storeOrder && chosenTime) {
    c.box({ border: 4, padding: 10, marginTop: 8 }, (box) => {
      box.text(`${L.pickup} PICKUP`, { size: 24, weight: 700 });
      box.text(chosenTime, { size: 52, weight: 700 });
    });
  }

  c.rule(5);

  /* ---------------- items ---------------- */
  if (change) {
    drawChangeBlocks(c, change, coverage, profile.linePrices);
  } else {
    /* Drinks print last, in their own 飲品 DRINKS block, so the wok reads
       its dishes without a tea in the middle (lib/menu/beverages.ts). The
       lines themselves draw exactly as before. */
    const { food, drinks } = splitBeverages(order.items);
    for (const [i, line] of food.entries()) drawLine(c, line, coverage, profile.linePrices, i > 0);
    if (drinks.length > 0) {
      if (food.length > 0) c.rule();
      const zh = zhIfPrintable(L.drinks, coverage);
      c.text(zh ? `${zh} DRINKS` : "DRINKS", { size: 26, weight: 700, marginTop: food.length > 0 ? 8 : 0 });
      c.space(8);
      for (const [i, line] of drinks.entries()) drawLine(c, line, coverage, profile.linePrices, i > 0);
    }
  }

  c.rule(5);

  /* ---------------- placed ---------------- */
  // The customer is in the header above.
  c.text(`${L.placed} ${placedLabel}`, { size: 21, marginTop: 6 });

  /* A CHANGE TICKET'S MONEY is one line on the copy that shows money: the
     new total and what it was. The kitchen copy carries none (copies.ts). */
  if (change && profile.priceBlock) {
    c.rule();
    /* 九折 on or off in this edit: money, so only here, on the copy that
       shows money. "九折 10% off  -$4.20" when added; struck through as
       "取消 九折 10% off  +$4.20" when removed. */
    if (change.discount) {
      const d = change.discount;
      const on = d.afterCents > 0;
      const label = on ? d.label : `${L.discountRemoved} ${d.label}`;
      const amount = on ? formatCents(-d.afterCents) : formatCents(d.beforeCents);
      const dTop = c.height;
      c.text(label, { size: 26, weight: 700 });
      c.place(0, dTop, CONTENT_WIDTH, (v) => {
        v.text(amount, { size: 26, weight: 700, align: "right" });
      });
      c.space(8);
    }
    const top = c.height;
    c.text(`${L.newTotal} NEW TOTAL`, { size: 36, weight: 700 });
    c.place(0, top, CONTENT_WIDTH, (v) => {
      v.text(formatCents(change.newTotalCents), { size: 36, weight: 700, align: "right" });
    });
    c.text(`${L.was} WAS ${formatCents(change.oldTotalCents)}`, { size: 24, weight: 700, align: "right" });
    c.banner(`${L.payAtCounter} · COLLECT PAYMENT`, { size: 30, marginTop: 12 });
  }

  /* ---------------- totals ---------------- */
  /* THE KITCHEN COPY STOPS HERE. No subtotal, no tax, no total, no COLLECT
     PAYMENT bar: a cook does not ring the order, so every one of those lines
     is paper spent on something nobody on the line reads. */
  if (profile.priceBlock && !change) {
    c.rule();

    const money = (
      label: string,
      cents: number,
      size: number,
      weight: 400 | 700,
      marginTop: number,
    ) => {
      const top = c.height + marginTop;
      c.text(label, { size, weight, marginTop });
      // The amount rides the same row, right-aligned, without moving the cursor.
      c.place(0, top, CONTENT_WIDTH, (v) => {
        v.text(formatCents(cents), { size, weight, align: "right" });
      });
    };

    money(`${L.subtotal} SUBTOTAL`, order.totals.subtotalCents, 22, 400, 0);
    /* 九折: one line between the subtotal and the tax, which is on the
       discounted amount (lib/orders/discount.ts). */
    const discount = discountCentsOf(order.totals);
    if (discount > 0) money(discountLineLabel(order.totals), -discount, 22, 400, 2);
    money(`${L.tax} TAX`, order.totals.taxCents, 22, 400, 2);
    if (order.totals.tipCents > 0) {
      money(`${L.tip} TIP`, order.totals.tipCents, 22, 400, 2);
    }
    money(`${L.total} TOTAL`, order.totals.totalCents, 36, 700, 6);

    /* The single most consequential string on the ticket. Nothing is paid
       online any more, so this must read as "COLLECT PAYMENT" — an earlier
       revision inherited "PAID ONLINE" from the cancelled prepaid flow, which
       would have had staff hand over food without taking money. */
    c.banner(`${L.payAtCounter} · COLLECT PAYMENT`, { size: 30, marginTop: 12 });
  }

    printed.push({
      role: profile.role,
      lineCents: profile.linePrices && !change ? order.items.map((l) => l.lineCents) : [],
      totals: profile.priceBlock && !change
        ? {
            subtotal: order.totals.subtotalCents,
            discount: discountCentsOf(order.totals),
            tax: order.totals.taxCents,
            tip: order.totals.tipCents,
            total: order.totals.totalCents,
          }
        : null,
    });
  }

  const { svg, height } = c.toSvg(TICKET_WIDTH_PX, PAD);
  return { svg, height, lines: c.placed, missing: [...c.missing], money: printed };
}

/**
 * Compose and rasterize, stopping short of encoding.
 *
 * `free()` releases the wasm-side bitmap; callers must invoke it in a finally.
 * Waiting for GC is how a 128 MB isolate holding several 576x4401 RGBA buffers
 * OOMs at cold start.
 */
export async function rasterizeTicket(
  order: Order,
  options: RenderTicketOptions,
): Promise<{ pixels: Uint8Array; width: number; height: number; free: () => void }> {
  const fonts = await loadTicketFonts();
  const { svg, missing } = await composeTicketSvg(order, options);

  // The subset is built from glyphs.ts, but ticket-font-coverage.json records
  // the codepoints REQUESTED rather than the ones the subsetter emitted, so
  // isPrintable() can pass for a glyph the font does not actually contain.
  // This is the ground truth — the font's own cmap — and it is loud, because
  // the failure it catches otherwise prints as an empty box on the kitchen's
  // only copy of the order.
  if (missing.length > 0) {
    console.warn(
      `[ticket] order ${order.orderNumber}: ${missing.length} codepoint(s) absent ` +
        `from the subset font and drawn as .notdef: ` +
        missing
          .map((cp) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")} ${String.fromCodePoint(cp)}`)
          .join(", ") +
        `. Re-run \`npm run build:ticket-font\`.`,
    );
  }

  // resvg is wasm here, not the native addon — it must be initialized once per
  // isolate before the first construction. ensureResvg() is idempotent and
  // cheap after the first call.
  await ensureResvg();

  // Unlike satori, which emitted glyphs as vector paths, this SVG carries real
  // <text>, so resvg needs the fonts. They are the SAME buffers measure.ts
  // measured with, which is what makes the composed geometry match the ink.
  // loadSystemFonts stays false — there are no system fonts on workerd, and
  // asking for them costs a scan that finds nothing.
  const rendered = new Resvg(svg, {
    fitTo: { mode: "width", value: TICKET_WIDTH_PX },
    background: WHITE,
    font: {
      fontBuffers: [new Uint8Array(fonts.regular), new Uint8Array(fonts.bold)],
      defaultFontFamily: "NotoTicket",
      loadSystemFonts: false,
    },
  }).render();

  return {
    pixels: rendered.pixels,
    width: rendered.width,
    height: rendered.height,
    free: () => rendered.free(),
  };
}

/**
 * What to wrap the raster in.
 *
 * "starprnt" is the primary path: printer-ready commands, no on-device
 * conversion, and therefore no 511. "png" is the 1-bit PNG, which serves both
 * the vnd.star.png fallback and every human-facing surface (/kitchen, the
 * preview route) — a browser cannot display StarPRNT commands.
 */
export type TicketFormat = "starprnt" | "png";

/**
 * N copies, each rasterized on its own and cut from the one before.
 *
 * Rendered one at a time and encoded as we go: three 576x1500 RGBA buffers
 * held together is ~10MB, and this runs in an isolate that also holds a wasm
 * renderer. Each raster is freed before the next is made.
 *
 * The 512KB cap is on the DOWNLOAD, i.e. per job — so a copy set too tall
 * to travel at once goes as consecutive jobs rather than being refused.
 * This used to throw ("reduce TICKET_COPIES"), which meant a ten-line
 * family order simply never printed. Splitting at COPY boundaries is what
 * makes that safe: a copy is a whole ticket with its own cut, so a split
 * job tears exactly where an unsplit one would have. See lib/ticket/
 * segments.ts for the plan and verify:print-split for the proof that no
 * order can reach a throw.
 */
async function renderCutCopies(
  order: Order,
  options: RenderTicketOptions,
  copies: number,
  maxHeight: number | null,
  segment: number,
  compactBlankRows = false,
): Promise<TicketJob> {
  const width = TICKET_WIDTH_PX;

  /* THE PLAN IS DERIVED FROM COMPOSED HEIGHTS, NOT FROM RASTERS.
     composeTicketSvg reports the height it laid out without going near
     resvg, and at fitTo width == the SVG's own width the scale is exactly
     1, so composed height IS raster height. That matters twice over: the
     plan costs no rasters, and this function now rasterizes only the
     copies belonging to the segment it was asked for. The old loop
     rendered all three copies on every poll and then threw them away —
     a three-piece sequence would have cost nine rasters. */
  const heights: number[] = [];
  for (let copy = 0; copy < copies; copy++) {
    const composed = await composeTicketSvg(order, { ...options, copies, copyIndex: copy });
    heights.push(composed.height);
  }

  // null means "no ceiling": the preview and ticket:sample rely on getting
  // one job carrying every copy, and a cap invented here would be
  // indistinguishable from one the printer asked for.
  const budget = maxHeight === null ? 0 : JOB_BUDGET_BYTES;

  /* Slicing INSIDE a copy needs the raster, because a cut may only land on
     a row that is entirely paper (findSegmentCuts). Hoisted into a cache so
     the planner can ask for a slice count without this running twice, and
     so it runs at all only for a copy that does not fit alone — which needs
     roughly 35 lines on ONE ticket and has never been produced by any
     fixture. */
  const sliceCache = new Map<number, number[]>();
  const cutsForCopy = async (copyIndex: number): Promise<number[]> => {
    const hit = sliceCache.get(copyIndex);
    if (hit) return hit;
    const raster = await rasterizeTicket(order, { ...options, copies, copyIndex });
    try {
      const rowCeiling = maxStarPrntRows(width);
      const cuts = findSegmentCuts(raster.pixels, raster.width, raster.height, rowCeiling);
      sliceCache.set(copyIndex, cuts);
      return cuts;
    } finally {
      raster.free();
    }
  };

  // Pre-warm the cache for any copy that cannot fit alone, so the planner
  // itself stays synchronous and pure.
  for (let copy = 0; copy < copies; copy++) {
    if (budget > 0 && jobBytesFor([heights[copy]], width) > budget) {
      await cutsForCopy(copy);
    }
  }

  const plan = planSegments(heights, width, budget, (copyIndex) => {
    const cuts = sliceCache.get(copyIndex) ?? [];
    return cuts.length + 1;
  });

  if (segment < 0 || segment >= plan.length) {
    throw new Error(
      `segment ${segment} requested of a ${plan.length}-segment ${copies}-copy job`,
    );
  }

  const spec = plan[segment];
  const totalHeight = heights.reduce((n, h) => n + h, 0);
  const parts: { pixels: Uint8Array; width: number; height: number }[] = [];

  try {
    if (spec.kind === "copies") {
      for (const copyIndex of spec.copyIndices) {
        const raster = await rasterizeTicket(order, { ...options, copies, copyIndex });
        try {
          // Copied out of the wasm buffer so it survives free().
          parts.push({
            pixels: new Uint8Array(raster.pixels),
            width: raster.width,
            height: raster.height,
          });
        } finally {
          raster.free();
        }
      }
    } else {
      // One slice of one oversized copy. The cut rows come from
      // findSegmentCuts, which only ever cuts on a row that is entirely
      // paper, so a slice never tears through a line of type.
      const raster = await rasterizeTicket(order, {
        ...options,
        copies,
        copyIndex: spec.copyIndex,
      });
      try {
        const cuts = sliceCache.get(spec.copyIndex) ?? [];
        const bounds = [0, ...cuts, raster.height];
        const from = bounds[spec.sliceIndex];
        const rows = bounds[spec.sliceIndex + 1] - from;
        parts.push({
          pixels: new Uint8Array(
            raster.pixels.subarray(from * raster.width * 4, (from + rows) * raster.width * 4),
          ),
          width: raster.width,
          height: rows,
        });
      } finally {
        raster.free();
      }
    }

    const body = Buffer.from(encodeStarPrntCopies(parts, { compactBlankRows }));

    /* LAST LINE OF DEFENCE, and it must never fire. The plan is sized with
       the byte-exact encoder model, so this is here to catch the model
       drifting from the encoder rather than to catch a tall ticket. It
       throws because a job over the cap is a 521 the printer cannot use —
       but unlike the error this replaces, reaching it is a bug in this
       file, not a property of the order. */
    if (budget > 0 && body.length > budget) {
      throw new Error(
        `segment ${segment + 1}/${plan.length} encoded to ${body.length} bytes, over the ` +
          `${budget}-byte cap the plan sized it against — planSegments and ` +
          `starPrntJobBytes have drifted from encodeStarPrntCopies`,
      );
    }

    return {
      body,
      format: "starprnt",
      segment,
      segments: plan.length,
      height: parts.reduce((n, p) => n + p.height, 0),
      totalHeight,
    };
  } finally {
    parts.length = 0;
  }
}

/** One piece of a ticket, plus how many pieces there turned out to be. */
export interface TicketJob {
  /** The job body, in the requested format. */
  body: Buffer;
  format: TicketFormat;
  /** 0-based index of the piece in this buffer. */
  segment: number;
  /** Total pieces. 1 means the ticket was not split. */
  segments: number;
  /** Height of THIS piece, in pixels. */
  height: number;
  /** Height of the whole ticket, in pixels. */
  totalHeight: number;
}

export interface TicketJobOptions {
  format?: TicketFormat;
  /** The printer's OWN declared height ceiling, or null for none. */
  maxHeight?: number | null;
  segment?: number;
  /** StarPRNT only: send blank rows as 1-byte blocks (PRINT_COMPACT_BLANK_ROWS). */
  compactBlankRows?: boolean;
}

/**
 * Render one printable job for an order, splitting only if forced to.
 *
 * `maxHeight` is the printer's OWN declared ceiling or null. Null means send
 * the whole ticket — there is no constant here to fall back on, because a
 * height limit we invented would be indistinguishable from one the printer
 * asked for and would silently start tearing tickets in half.
 *
 * The raster is produced once and only the requested piece is encoded, so a
 * three-piece ticket costs three renders across three polls rather than one
 * render held in memory between them. That trade is deliberate: an isolate
 * that has to hold a 576x4401 RGBA buffer between requests is how cold-start
 * OOM begins, and the render is 77ms.
 *
 * Everything above the final encode is shared by both formats — same SVG, same
 * resvg raster, same threshold — so the two can never drift apart in what they
 * put on paper.
 */
export async function renderTicketJob(
  order: Order,
  options: RenderTicketOptions,
  job: TicketJobOptions = {},
): Promise<TicketJob> {
  const format = job.format ?? "starprnt";
  const maxHeight = job.maxHeight ?? null;
  const segment = job.segment ?? 0;
  // A 九折-only change ticket prints its register copy alone.
  options = effectiveCopyPlan(options);

  // SEPARATE TICKETS, NOT ONE TALL ONE. On the starprnt path each copy is its own
  // raster with its own full cut after it, so the copies drop as separate
  // pieces of paper. The copies are NOT stacked into a single image here —
  // that is what produced one long strip with a printed tear line, and a
  // strip is what this replaces.
  //
  // Still one job: one claim, one confirmation, one R2 object. How many pieces
  // of paper the body produces is a property of the bytes.
  const copies = Math.max(1, options.copies ?? 1);
  if (format === "starprnt" && copies > 1) {
    return renderCutCopies(order, options, copies, maxHeight, segment, job.compactBlankRows === true);
  }

  const { pixels, width, height, free } = await rasterizeTicket(order, options);
  try {
    const cuts = maxHeight === null ? [] : findSegmentCuts(pixels, width, height, maxHeight);
    const bounds = [0, ...cuts, height];
    const segments = bounds.length - 1;
    if (segment < 0 || segment >= segments) {
      throw new Error(`segment ${segment} requested of a ${segments}-segment ticket`);
    }
    const from = bounds[segment];
    const rows = bounds[segment + 1] - from;

    let body: Buffer;
    if (format === "starprnt") {
      // The slice is taken here rather than inside the encoder so both formats
      // are cut at exactly the same rows.
      const slice = pixels.subarray(from * width * 4, (from + rows) * width * 4);
      body = Buffer.from(
        encodeStarPrntCopies([{ pixels: slice, width, height: rows }], {
          compactBlankRows: job.compactBlankRows === true,
        }),
      );
    } else {
      body = Buffer.from(await encodeMonochromePng(pixels, width, height, from, rows));
    }

    return { body, format, segment, segments, height: rows, totalHeight: height };
  } finally {
    free();
  }
}

/**
 * Render an order to an 80mm-wide PNG.
 *
 * PNG is the printer's own media type — CloudPRNT streams these bytes to the
 * printer untouched and the firmware rasterizes them. There is no ESC/POS
 * conversion step anywhere in this system, which is why the CJK code-page
 * problem simply does not arise.
 */
export async function renderTicket(
  order: Order,
  options: RenderTicketOptions,
): Promise<Buffer> {
  const { pixels, width, height, free } = await rasterizeTicket(order, options);
  try {
    // NOT rendered.asPng(). resvg only emits colour type 6 — 8-bit truecolour
    // WITH an alpha channel — and the TSP143IV answered that with `code=511
    // Media Decoding Error`. Re-encoding without alpha, as 24-bit colour, did
    // not clear it. We now emit 1 bit per pixel (see png.ts), which is the
    // format Star names first and the only one that describes this artifact
    // honestly: the ticket is black on white, and the thermal head has no
    // midtone to print even if we sent one.
    return Buffer.from(await encodeMonochromePng(pixels, width, height));
  } finally {
    free();
  }
}

/** Re-exported so callers keep importing one module. */
export { BLACK };

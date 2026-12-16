/**
 * Prove 改單 EDIT ORDER end to end against a real database.
 *
 *   npm run verify:edit-order
 *
 * In the shape of verify:staff-orders: a real embedded Postgres with the real
 * schema.sql, the real repository, and the REAL route handlers (POS order
 * create, the edit route, the board's 重印, the CloudPRNT poll / fetch /
 * confirm). What it asserts (docs/edit-order.md, as of 2026-12-16: an edit
 * REPLACES the order; no change ticket, no history, no "edited" marks):
 *
 *   1. the save is one transaction: the row rewritten, revision bumped, a
 *      fresh full ticket queued, and it PRINTS through the CloudPRNT path
 *      without moving the order's status; nothing is written to
 *      order_revisions or order_change_tickets; the paper carries no
 *      改單 / 已改 / REVISED mark
 *   2. idempotent on the edit token: a double tap is one save, one ticket
 *   3. the optimistic lock: a stale tablet gets 409 conflict
 *   4. lunch is judged at the ORIGINAL order time
 *   5. untouched lines keep their stored price; new lines are priced fresh
 *   6. never handed over: the queued ticket is replaced, nothing extra
 *   7. handed over but unconfirmed: refused inside the delivery window; once
 *      the window passes the retry itself carries the new contents
 *   8. two edits before the printer collects: one fresh ticket, not two
 *   9. a plain 重印 after an edit prints the current contents, unmarked
 *  10. the confirm sheet's diff; empty and no-change refusals; cancelled and
 *      long-done orders refused; a just-done order records without printing
 *      unless asked; a web order gets no staff note
 *  13. 九折 on or off is an edit; the fresh ticket's register copy shows it
 *  14. the manager PIN: no approval is a 403 and nothing is written; a wrong
 *      PIN leaves the order untouched; one order, one save, one tablet,
 *      30 minutes; migration 022 up, again and down
 *
 * ⚠️ WINDOWS: PostgreSQL refuses to start under an administrative token; run
 * from a NON-ELEVATED shell.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";

const PORT = 55453;
const DB_NAME = "nmc_edit_test";
const TENANT = "edit-test";
const PASSWORD = "verify-edit-order-password";
const PIN = "2468";
const BYPASS = "verify-edit-order-bypass";
const PRINT_SECRET = "verify-edit-order-print";
const MAC = "00:11:62:00:00:17";
const TIMEZONE = "America/Los_Angeles";

let failures = 0;
let passes = 0;
function check(name: string, passed: boolean, detail = ""): void {
  if (passed) passes++;
  else failures++;
  console.log(`   ${passed ? "✓" : "✗"} ${name}${detail ? ` (${detail})` : ""}`);
}

type Ctx = { params: Promise<{ id: string }> };
interface Mods {
  repo: typeof import("../src/lib/orders/repository");
  pool: typeof import("../src/lib/db/postgres");
  catalog: typeof import("../src/lib/menu/catalog");
  types: typeof import("../src/lib/menu/types");
  rice: typeof import("../src/lib/menu/rice");
  render: typeof import("../src/lib/ticket/render");
  session: typeof import("../src/lib/auth/kitchenSession");
  rate: typeof import("../src/lib/http/rateLimit");
  kitchenOrders: { POST: (r: Request) => Promise<Response> };
  webOrders: { POST: (r: Request) => Promise<Response> };
  otp: typeof import("../src/lib/otp/session");
  edit: { POST: (r: Request, ctx: Ctx) => Promise<Response> };
  orderAction: { POST: (r: Request, ctx: Ctx) => Promise<Response> };
  print: {
    POST: (r: Request, ctx: { params: Promise<{ secret: string }> }) => Promise<Response>;
    GET: (r: Request, ctx: { params: Promise<{ secret: string }> }) => Promise<Response>;
    DELETE: (r: Request, ctx: { params: Promise<{ secret: string }> }) => Promise<Response>;
  };
  manager: { POST: (r: Request) => Promise<Response> };
}

let cookie = "";
function kitchenRequest(path: string, init: RequestInit = {}, bypass = true): Request {
  const headers = new Headers(init.headers);
  headers.set("cookie", cookie);
  if (init.body) headers.set("content-type", "application/json");
  if (bypass) headers.set("x-gate-bypass", BYPASS);
  return new Request(`http://localhost${path}`, { ...init, headers });
}
const ctx = (id: number): Ctx => ({ params: Promise.resolve({ id: String(id) }) });

let keySeq = 0;
const nextKey = () => `edit-verify-${Date.now()}-${++keySeq}`;

interface Line {
  lineId?: string;
  itemId: string;
  sizeId: string;
  modifierIds: string[];
  quantity: number;
  specialInstructions?: string;
}

function line(m: Mods, itemId: string, sizeId?: string, quantity = 1, note?: string): Line {
  const item = m.types.indexItems(m.catalog.catalogMenu()).get(itemId);
  if (!item) throw new Error(`no such item ${itemId}`);
  const size = sizeId ?? m.types.itemSizes(item)[0].id;
  const modifierIds = m.rice
    .groupsForSize(item, size)
    .filter((g) => g.minRequired > 0)
    .map((g) => g.modifiers[0].id);
  return { itemId, sizeId: size, modifierIds, quantity, ...(note ? { specialInstructions: note } : {}) };
}

/** The POS's view of a stored order: every line, tagged orig:<index>. */
function loaded(order: { items: { itemId: string; sizeId: string; modifiers: { id: string }[]; quantity: number; specialInstructions?: string }[] }): Line[] {
  return order.items.map((l, i) => ({
    lineId: `orig:${i}`,
    itemId: l.itemId,
    sizeId: l.sizeId,
    modifierIds: l.modifiers.map((x) => x.id),
    quantity: l.quantity,
    ...(l.specialInstructions ? { specialInstructions: l.specialInstructions } : {}),
  }));
}

async function place(m: Mods, lines: Line[], channel = "phone"): Promise<number> {
  const res = await m.kitchenOrders.POST(
    kitchenRequest("/api/kitchen/orders", {
      method: "POST",
      body: JSON.stringify({
        lines,
        channel,
        customer: { name: "Edit Test", phone: "(619) 555-0117" },
        pickup: { time: "asap" },
        idempotencyKey: nextKey(),
      }),
    }),
  );
  const body = (await res.json()) as { ok: boolean; order?: { id: number }; error?: string };
  if (!body.ok || !body.order) throw new Error(`place: ${JSON.stringify(body)}`);
  return body.order.id;
}

interface EditAnswer {
  status: number;
  body: {
    ok: boolean;
    code?: string;
    revision?: number;
    duplicate?: boolean;
    replaced?: boolean;
    reprinted?: boolean;
    diff?: { added: unknown[]; removed: unknown[]; changed: { fields: string[] }[]; unchangedCount: number };
    totals?: { totalCents: number };
    print?: string;
    noChanges?: boolean;
  };
}

/** The PIN, as the prompt sends it. */
async function authorize(m: Mods, id: number, pin?: string): Promise<{ status: number; code?: string; approval: string | null }> {
  const res = await m.orderAction.POST(
    kitchenRequest(`/api/kitchen/orders/${id}`, { method: "POST", body: JSON.stringify({ action: "authorize_edit", pin }) }),
    ctx(id),
  );
  const body = (await res.json()) as { code?: string };
  return { status: res.status, code: body.code, approval: res.headers.get("set-cookie")?.split(";")[0] ?? null };
}
/** Run `fn` with extra cookies on the tablet, as after the right PIN. */
async function withCookie<T>(extra: string | null, fn: () => Promise<T>): Promise<T> {
  const board = cookie;
  if (extra) cookie = `${board}; ${extra}`;
  try {
    return await fn();
  } finally {
    cookie = board;
  }
}

/** An edit by a manager: the PIN for this order, then the request. */
async function edit(
  m: Mods,
  id: number,
  baseRevision: number,
  lines: Line[],
  extra: Record<string, unknown> = {},
  bypass = true,
): Promise<EditAnswer> {
  const { approval } = await authorize(m, id, PIN);
  return withCookie(approval, () => rawEdit(m, id, baseRevision, lines, extra, bypass));
}

/** The request alone, with whatever the tablet's cookies are. */
async function rawEdit(
  m: Mods,
  id: number,
  baseRevision: number,
  lines: Line[],
  extra: Record<string, unknown> = {},
  bypass = true,
): Promise<EditAnswer> {
  const res = await m.edit.POST(
    kitchenRequest(
      `/api/kitchen/orders/${id}/edit`,
      { method: "POST", body: JSON.stringify({ baseRevision, editToken: nextKey(), lines, ...extra }) },
      bypass,
    ),
    ctx(id),
  );
  return { status: res.status, body: (await res.json()) as EditAnswer["body"] };
}

const printParams = Promise.resolve({ secret: PRINT_SECRET });
const PRINT_BASE = `https://example.test/api/print/${PRINT_SECRET}`;

async function poll(m: Mods): Promise<string | null> {
  const res = await m.print.POST(
    new Request(PRINT_BASE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ statusCode: "200 OK", printerMAC: MAC }),
    }),
    { params: printParams },
  );
  const body = (await res.json()) as { jobReady?: boolean; jobToken?: string };
  return body.jobReady ? (body.jobToken ?? null) : null;
}
async function fetchBody(m: Mods, token: string): Promise<Buffer> {
  const res = await m.print.GET(
    new Request(`${PRINT_BASE}?token=${encodeURIComponent(token)}&mac=${encodeURIComponent(MAC)}&type=application/vnd.star.starprnt`),
    { params: printParams },
  );
  if (res.status !== 200) throw new Error(`GET ${token}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
async function confirm(m: Mods, token: string): Promise<void> {
  await m.print.DELETE(
    new Request(`${PRINT_BASE}?mac=${encodeURIComponent(MAC)}&code=OK&token=${encodeURIComponent(token)}`, { method: "DELETE" }),
    { params: printParams },
  );
}
/** One full print: poll, fetch, confirm. Returns the bytes, or null if nothing was offered. */
async function printNext(m: Mods): Promise<{ token: string; bytes: Buffer } | null> {
  const token = await poll(m);
  if (!token) return null;
  const bytes = await fetchBody(m, token);
  await confirm(m, token);
  return { token, bytes };
}
async function drain(m: Mods): Promise<number> {
  let n = 0;
  while ((await printNext(m)) && n < 10) n++;
  return n;
}
/** The body a delivery renders, as text lines (single copy). */
async function deliveryText(m: Mods, orderId: number, token: string): Promise<string[]> {
  const order = (await m.repo.getOrderById(TENANT, orderId))!;
  const body = await m.repo.printBodyFor(TENANT, order, token);
  const svg = await m.render.composeTicketSvg(body.order, { timezone: TIMEZONE });
  return svg.lines.map((l) => l.text);
}
/** No 改單 CHANGE band, no 已改 REVISED chip: the paper never says "edited". */
const unmarked = (text: string[]) => !text.some((t) => t.includes("CHANGE") || t.includes("REVISED") || t.includes("已改") || t.includes("改單"));
/** The tables the old design wrote. Must stay empty. */
async function historyRows(m: Mods, orderId: number): Promise<number> {
  const a = await q(m, "select count(*)::int as n from order_revisions where order_id = $1", [orderId]);
  const b = await q(m, "select count(*)::int as n from order_change_tickets where order_id = $1", [orderId]);
  return a.rows[0].n + b.rows[0].n;
}

async function reset(m: Mods): Promise<void> {
  await m.pool.ordersPool().query("delete from orders where tenant_id = $1", [TENANT]);
  await m.pool.ordersPool().query("delete from order_counters where tenant_id = $1", [TENANT]);
  m.rate.resetRateLimits();
}
const q = (m: Mods, sql: string, params: unknown[] = []) => m.pool.ordersPool().query(sql, params);

/* ------------------------------------------------------------ scenarios -- */

async function s1_transaction(m: Mods): Promise<void> {
  console.log("\n1. one transaction; a fresh full ticket prints; status does not move; no history");
  await reset(m);
  const id = await place(m, [line(m, "beef-broccoli", undefined, 2), line(m, "mandarin-special", "party-tray")]);
  check("the first ticket prints", (await drain(m)) === 1);
  const before = (await m.repo.getOrderById(TENANT, id))!;
  await m.orderAction.POST(kitchenRequest(`/api/kitchen/orders/${id}`, { method: "POST", body: JSON.stringify({ action: "accept" }) }), ctx(id));

  const res = await edit(m, id, 0, [...loaded(before), line(m, "egg-rolls", undefined, 2)]);
  check("the edit saves", res.status === 200 && res.body.ok && res.body.revision === 1, JSON.stringify(res.body).slice(0, 200));
  check("it answers with the diff for the POS (one + line) and reprinted", res.body.diff?.added.length === 1 && res.body.diff.removed.length === 0 && res.body.reprinted === true);

  const after = (await m.repo.getOrderById(TENANT, id))!;
  check("nothing in order_revisions or order_change_tickets", (await historyRows(m, id)) === 0);
  check("orders holds the new contents, revision 1", after.revision === 1 && after.items.length === 3);
  check("the order number never changes", after.orderNumber === before.orderNumber);
  check("status stays ACCEPTED", after.status === "ACCEPTED");
  check("a 重印 copy is pending, no change ticket", after.reprintPending && !after.changePending);

  const token = await poll(m);
  check("the printer is offered the fresh ticket", token !== null);
  const text = await deliveryText(m, id, token!);
  check("it is a plain full ticket under the same number", text.includes(after.orderNumber), text.slice(0, 3).join(" | "));
  check("with the egg rolls on it", text.some((t) => t.includes("Egg Rolls")));
  check("and no 改單 / 已改 / REVISED anywhere", unmarked(text), text.join(" | ").slice(0, 200));
  await fetchBody(m, token!);
  await confirm(m, token!);
  const printed = (await m.repo.getOrderById(TENANT, id))!;
  check("confirmed: nothing pending, status still ACCEPTED", !printed.reprintPending && printed.status === "ACCEPTED");
  check("nothing more is offered", (await poll(m)) === null);
}

async function s2_idempotency(m: Mods): Promise<void> {
  console.log("\n2. a double tap is one save and one ticket");
  await reset(m);
  const id = await place(m, [line(m, "beef-broccoli")]);
  await drain(m);
  const order = (await m.repo.getOrderById(TENANT, id))!;
  const body = JSON.stringify({ baseRevision: 0, editToken: "double-tap-token-1", lines: [...loaded(order), line(m, "egg-rolls")] });
  const board = cookie;
  cookie = `${board}; ${(await authorize(m, id, PIN)).approval}`;
  const [a, b] = await Promise.all([
    m.edit.POST(kitchenRequest(`/api/kitchen/orders/${id}/edit`, { method: "POST", body }), ctx(id)),
    m.edit.POST(kitchenRequest(`/api/kitchen/orders/${id}/edit`, { method: "POST", body }), ctx(id)),
  ]);
  const ja = (await a.json()) as EditAnswer["body"];
  const jb = (await b.json()) as EditAnswer["body"];
  const statuses = [a.status, b.status].sort().join(",");
  check("both taps answer 200 (one saved, one its repeat)", statuses === "200,200", `${statuses} ${JSON.stringify([ja.code, jb.code])}`);
  check("exactly one says duplicate", [ja.duplicate, jb.duplicate].filter(Boolean).length === 1);
  const retry = await m.edit.POST(kitchenRequest(`/api/kitchen/orders/${id}/edit`, { method: "POST", body }), ctx(id));
  cookie = board;
  const jr = (await retry.json()) as EditAnswer["body"];
  check("a later retry of the same token is the same save, not a conflict", retry.status === 200 && jr.duplicate === true && jr.revision === 1);
  const { rows } = await q(m, "select revision, last_edit_token from orders where id = $1", [id]);
  check("revision 1, the token kept on the row", rows[0].revision === 1 && rows[0].last_edit_token === "pos-edit:double-tap-token-1", JSON.stringify(rows[0]));
  check("one print job results", (await drain(m)) === 1);
}

async function s3_lock(m: Mods): Promise<void> {
  console.log("\n3. two tablets: the second save is refused");
  await reset(m);
  const id = await place(m, [line(m, "beef-broccoli")]);
  await drain(m);
  const order = (await m.repo.getOrderById(TENANT, id))!;
  const first = await edit(m, id, 0, [...loaded(order), line(m, "egg-rolls")]);
  const second = await edit(m, id, 0, [...loaded(order), line(m, "hot-sour-soup")]);
  check("the first tablet saves", first.status === 200);
  check("the second gets 409 conflict", second.status === 409 && second.body.code === "conflict", `${second.status} ${second.body.code}`);
  const stalePreview = await edit(m, id, 0, [...loaded(order), line(m, "hot-sour-soup")], { dryRun: true });
  check("its confirm sheet (dry run) says so too, never a diff against a version it did not load", stalePreview.status === 409 && stalePreview.body.code === "conflict");
  const after = (await m.repo.getOrderById(TENANT, id))!;
  check("the order is at revision 1 with the first tablet's dish", after.revision === 1 && after.items.some((l) => l.itemId === "egg-rolls") && !after.items.some((l) => l.itemId === "hot-sour-soup"));
}

async function s4_lunch(m: Mods): Promise<void> {
  console.log("\n4. lunch is judged at the ORIGINAL order time");
  await reset(m);
  const lunchItem = m.catalog.catalogMenu().categories.flatMap((c) => c.items).find((i) => i.lunchSpecial);
  if (!lunchItem) {
    check("the catalogue has a lunch special", false);
    return;
  }
  const id = await place(m, [line(m, "beef-broccoli")]);
  await drain(m);
  const order = (await m.repo.getOrderById(TENANT, id))!;
  // Placed at 11:30 local, edited now (whatever now is), with NO bypass.
  await q(m, "update orders set created_at = (current_date + time '11:30') at time zone $2 where id = $1", [id, TIMEZONE]);
  const ok = await edit(m, id, 0, [...loaded(order), line(m, lunchItem.id)], {}, false);
  check("an 11:30 order may still take a lunch special", ok.status === 200, `${ok.status} ${ok.body.code}`);
  const late = await place(m, [line(m, "beef-broccoli")]);
  await drain(m);
  const lateOrder = (await m.repo.getOrderById(TENANT, late))!;
  await q(m, "update orders set created_at = (current_date + time '16:30') at time zone $2 where id = $1", [late, TIMEZONE]);
  const refused = await edit(m, late, 0, [...loaded(lateOrder), line(m, lunchItem.id)], {}, false);
  check("a 4:30 order may not", refused.status === 400 && refused.body.code === "rejected", `${refused.status} ${refused.body.code}`);
}

async function s5_storedPrices(m: Mods): Promise<void> {
  console.log("\n5. untouched lines keep their stored price; new lines are priced fresh");
  await reset(m);
  const id = await place(m, [line(m, "beef-broccoli", undefined, 1), line(m, "egg-rolls")]);
  await drain(m);
  // Pretend the menu has moved since: the stored line says $9.99 a unit.
  await q(
    m,
    `update orders set items = jsonb_set(jsonb_set(items, '{0,unitCents}', '999'), '{0,lineCents}', '999') where id = $1`,
    [id],
  );
  const order = (await m.repo.getOrderById(TENANT, id))!;
  const lines = loaded(order);
  lines[0].quantity = 3;
  const res = await edit(m, id, 0, [...lines, line(m, "egg-rolls", undefined, 1, "extra sauce")]);
  const after = (await m.repo.getOrderById(TENANT, id))!;
  check("the edit saves", res.status === 200, `${res.status} ${res.body.code}`);
  check("the untouched dish keeps $9.99 a unit, now x3", after.items[0].unitCents === 999 && after.items[0].lineCents === 2997, JSON.stringify(after.items[0]).slice(0, 120));
  const egg = m.types.indexItems(m.catalog.catalogMenu()).get("egg-rolls")!;
  const eggPrice = m.types.itemSizes(egg)[0].priceCents;
  check("the new line is priced from the menu", after.items[2].unitCents === eggPrice);
  const subtotal = after.items.reduce((n, l) => n + l.lineCents, 0);
  check("totals are the sum, with tax", after.totals.subtotalCents === subtotal && after.totals.taxCents === Math.round((subtotal * 875) / 10_000));
  const tampered = await edit(m, id, 1, [{ ...loaded(after)[0], unitCents: 1 } as unknown as Line]);
  check("a line carrying a price is a hard 400", tampered.status === 400);
  await drain(m);
  const moved = loaded(after);
  moved[0] = { ...moved[0], sizeId: "party-tray", modifierIds: [] };
  const resized = await edit(m, id, 1, moved);
  const r = (await m.repo.getOrderById(TENANT, id))!;
  check("a line whose size changed is priced fresh, not carried", resized.status === 200 && r.items[0].unitCents !== 999 && r.items[0].sizeId === "party-tray", `${resized.status} ${resized.body.code}`);
}

async function s6_unprinted(m: Mods): Promise<void> {
  console.log("\n6. never handed over (printer offline): the queued ticket is replaced");
  await reset(m);
  const id = await place(m, [line(m, "beef-broccoli")]);
  const order = (await m.repo.getOrderById(TENANT, id))!;
  check("no body was ever offered (ticket_revision null)", order.ticketRevision === null);
  const res = await edit(m, id, 0, [...loaded(order), line(m, "egg-rolls")]);
  check("saved as a replace, nothing extra queued", res.status === 200 && res.body.replaced === true && res.body.reprinted === false);
  check("no 重印 pending", !(await m.repo.getOrderById(TENANT, id))!.reprintPending);
  const token = await poll(m);
  const text = await deliveryText(m, id, token!);
  check("the first ticket the kitchen sees already has the egg rolls", text.some((t) => t.includes("Egg Rolls")), text.join(" | ").slice(0, 200));
  check("and is a normal, unmarked ticket", unmarked(text));
  await fetchBody(m, token!);
  await confirm(m, token!);
  check("exactly one paper ticket", (await poll(m)) === null);

  console.log("   PRINT_FAILED: replaced too, and the next 重印 prints it current");
  const failed = await place(m, [line(m, "beef-broccoli")]);
  const t1 = await poll(m);
  await q(m, "update orders set status = 'PRINT_FAILED', print_delivery_expires_at = now() - interval '1 second' where id = $1", [failed]);
  const f = (await m.repo.getOrderById(TENANT, failed))!;
  check("a failed order had been handed over", t1 !== null && f.ticketRevision === 0);
  const fr = await edit(m, failed, 0, [...loaded(f), line(m, "egg-rolls")]);
  check("its edit replaces, nothing extra queued", fr.status === 200 && fr.body.replaced === true && fr.body.reprinted === false);
  await m.orderAction.POST(kitchenRequest(`/api/kitchen/orders/${failed}`, { method: "POST", body: JSON.stringify({ action: "reprint" }) }), ctx(failed));
  const rt = await poll(m);
  const rtext = rt ? await deliveryText(m, failed, rt) : [];
  check("the 重印 prints the current contents, unmarked", rtext.some((t) => t.includes("Egg Rolls")) && unmarked(rtext));
}

async function s7_handedOver(m: Mods): Promise<void> {
  console.log("\n7. handed over, not confirmed: refused in the window; after it, the retry carries the new contents");
  await reset(m);
  const id = await place(m, [line(m, "beef-broccoli")]);
  const first = await poll(m);
  const order = (await m.repo.getOrderById(TENANT, id))!;
  check("the first ticket is out (ticket_revision 0)", first !== null && order.ticketRevision === 0);
  const held = await edit(m, id, 0, [...loaded(order), line(m, "egg-rolls")]);
  check("inside the delivery window the edit is refused (409 change_printing)", held.status === 409 && held.body.code === "change_printing", `${held.status} ${held.body.code}`);
  // The window passes unconfirmed: the printer never took it.
  await q(m, "update orders set print_delivery_expires_at = now() - interval '1 second' where id = $1", [id]);
  const res = await edit(m, id, 0, [...loaded(order), line(m, "egg-rolls")]);
  check("after the window the edit saves as a replace (the retry carries it)", res.status === 200 && res.body.replaced === true && res.body.reprinted === false, JSON.stringify(res.body).slice(0, 160));
  const retry = await poll(m);
  const text = await deliveryText(m, id, retry!);
  check("the retry renders the current contents: egg rolls on it", text.some((t) => t.includes("Egg Rolls")), text.join(" | ").slice(0, 200));
  check("unmarked", unmarked(text));
  await fetchBody(m, retry!);
  await confirm(m, retry!);
  check("exactly one ticket in all", (await poll(m)) === null);
}

async function s8_twoEdits(m: Mods): Promise<void> {
  console.log("\n8. two edits before the printer collects: one fresh ticket, not two");
  await reset(m);
  const id = await place(m, [line(m, "beef-broccoli")]);
  await drain(m);
  const o0 = (await m.repo.getOrderById(TENANT, id))!;
  const e1 = await edit(m, id, 0, [...loaded(o0), line(m, "egg-rolls")]);
  const o1 = (await m.repo.getOrderById(TENANT, id))!;
  const e2 = await edit(m, id, 1, [...loaded(o1), line(m, "hot-sour-soup")]);
  check("two edits saved, both reprinted", e1.status === 200 && e2.status === 200 && e1.body.reprinted === true && e2.body.reprinted === true, `${e2.status} ${e2.body.code}`);
  const { rows } = await q(m, "select count(*)::int as n from print_deliveries where order_id = $1 and reason = 'manual_reprint'", [id]);
  check("one 重印 request row, not two", rows[0].n === 1, `${rows[0].n}`);
  const token = await poll(m);
  const text = await deliveryText(m, id, token!);
  check("the one ticket carries both dishes", text.some((t) => t.includes("Egg Rolls")) && text.some((t) => t.includes("Hot") || t.includes("Sour")), text.join(" | ").slice(0, 240));
  await fetchBody(m, token!);
  await confirm(m, token!);
  check("nothing more", (await poll(m)) === null);

  // A 重印 copy in flight holds the next edit, like the first ticket does.
  const o2 = (await m.repo.getOrderById(TENANT, id))!;
  await edit(m, id, 2, [...loaded(o2), line(m, "egg-rolls")]);
  const offered = await poll(m);
  const o3 = (await m.repo.getOrderById(TENANT, id))!;
  const busy = await edit(m, id, 3, loaded(o3).slice(0, 1));
  check("an offered copy refuses the next edit (409 change_printing)", offered !== null && busy.status === 409 && busy.body.code === "change_printing", `${busy.status} ${busy.body.code}`);
  await fetchBody(m, offered!);
  await confirm(m, offered!);
  const after = await edit(m, id, 3, loaded(o3).slice(0, 1));
  check("once it prints, the next edit queues another fresh ticket", after.status === 200 && after.body.reprinted === true);
  check("still nothing in the history tables", (await historyRows(m, id)) === 0);
}

async function s9_reprint(m: Mods): Promise<void> {
  console.log("\n9. a plain 重印 after an edit prints the current contents, unmarked");
  await reset(m);
  const id = await place(m, [line(m, "beef-broccoli", undefined, 2), line(m, "mandarin-special", "party-tray")]);
  await drain(m);
  const o = (await m.repo.getOrderById(TENANT, id))!;
  const lines = loaded(o);
  lines[0].quantity = 3;
  await edit(m, id, 0, lines);
  const first = await printNext(m);
  check("the fresh ticket prints", first !== null);
  const rep = await m.orderAction.POST(
    kitchenRequest(`/api/kitchen/orders/${id}`, { method: "POST", body: JSON.stringify({ action: "reprint" }) }),
    ctx(id),
  );
  check("staff ask for a copy", rep.status === 200, `${rep.status}`);
  const job = await poll(m);
  const text = job ? await deliveryText(m, id, job) : [];
  check("the copy has the new quantity and no 已改 chip", text.some((t) => t.includes("3")) && unmarked(text), text.join(" | ").slice(0, 200));
  const stale = await m.orderAction.POST(
    kitchenRequest(`/api/kitchen/orders/${id}`, { method: "POST", body: JSON.stringify({ action: "reprint", changeTicketId: "00000000-0000-4000-8000-000000000000" }) }),
    ctx(id),
  );
  check("the old changeTicketId field is no longer accepted", stale.status === 400, `${stale.status}`);
}

async function s10_cases(m: Mods): Promise<void> {
  console.log("\n10. the confirm sheet's diff, the refusals, done orders, web orders");
  await reset(m);
  const id = await place(m, [line(m, "beef-broccoli", undefined, 2, "加辣"), line(m, "mandarin-special", "party-tray")]);
  await drain(m);
  const o = (await m.repo.getOrderById(TENANT, id))!;

  const removed = await edit(m, id, 0, loaded(o).slice(1), { dryRun: true });
  check("dry run: remove one line gives one - block, print 'reprint', nothing written", removed.status === 200 && removed.body.diff?.removed.length === 1 && removed.body.print === "reprint" && (await m.repo.getOrderById(TENANT, id))!.revision === 0);
  const sized = loaded(o);
  sized[1] = { ...sized[1], sizeId: "half-tray" };
  const size = await edit(m, id, 0, sized, { dryRun: true });
  check("餐盤 -> 半盤 is one 改 line with the size field", size.body.diff?.changed.length === 1 && size.body.diff.changed[0].fields.join() === "size");
  const noted = loaded(o);
  noted[0] = { ...noted[0], specialInstructions: "走辣" };
  const note = await edit(m, id, 0, noted);
  check("a note-only edit saves and queues a fresh ticket", note.status === 200 && note.body.reprinted === true);
  const nt = await poll(m);
  const ntext = nt ? await deliveryText(m, id, nt) : [];
  check("the fresh ticket carries the new note", ntext.some((t) => t.includes("走辣")) && !ntext.some((t) => t.includes("加辣")), ntext.join(" | ").slice(0, 200));
  await fetchBody(m, nt!);
  await confirm(m, nt!);

  const o1 = (await m.repo.getOrderById(TENANT, id))!;
  const same = await edit(m, id, 1, loaded(o1));
  check("an identical ticket is refused: 422 no_changes", same.status === 422 && same.body.code === "no_changes");
  const empty = await edit(m, id, 1, []);
  check("no lines is refused: 422 empty (use Cancel)", empty.status === 422 && empty.body.code === "empty");

  await m.orderAction.POST(kitchenRequest(`/api/kitchen/orders/${id}`, { method: "POST", body: JSON.stringify({ action: "complete" }) }), ctx(id));
  await drain(m);
  const done = (await m.repo.getOrderById(TENANT, id))!;
  const quiet = await edit(m, id, 1, [...loaded(done), line(m, "egg-rolls")]);
  check("a just-done order saves without printing", quiet.status === 200 && quiet.body.reprinted === false && !(await m.repo.getOrderById(TENANT, id))!.reprintPending);
  check("  (the old printChange flag is refused)", (await edit(m, id, 2, loaded(done), { printChange: true })).status === 400);
  const d2 = (await m.repo.getOrderById(TENANT, id))!;
  const loud = await edit(m, id, 2, [...loaded(d2), line(m, "hot-sour-soup")], { printTicket: true });
  check("unless staff ask to print it", loud.status === 200 && loud.body.reprinted === true);
  check("then one ticket prints", (await drain(m)) === 1);
  check("a done order stays COMPLETED", (await m.repo.getOrderById(TENANT, id))!.status === "COMPLETED");
  await q(m, "update orders set done_at = now() - interval '31 minutes' where id = $1", [id]);
  const stale = await edit(m, id, 3, [...loaded((await m.repo.getOrderById(TENANT, id))!), line(m, "egg-rolls")]);
  check("31 minutes after done: 409 not_editable", stale.status === 409 && stale.body.code === "not_editable");

  const cancelled = await place(m, [line(m, "beef-broccoli")]);
  await m.orderAction.POST(kitchenRequest(`/api/kitchen/orders/${cancelled}`, { method: "POST", body: JSON.stringify({ action: "cancel", pin: "2468" }) }), ctx(cancelled));
  const c = (await m.repo.getOrderById(TENANT, cancelled))!;
  const ce = await edit(m, cancelled, 0, [...loaded(c), line(m, "egg-rolls")]);
  check("a cancelled order: 409 not_editable", ce.status === 409 && ce.body.code === "not_editable");

  const web = await m.webOrders.POST(
    new Request("http://localhost/api/orders", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `nmc_phone=${m.otp.mintToken("+16195550188")}`,
        "x-gate-bypass": BYPASS,
        "x-forwarded-for": "10.0.0.88",
      },
      body: JSON.stringify({ lines: [line(m, "beef-broccoli")], pickup: { name: "Web", phone: "6195550188", time: "asap" }, idempotencyKey: nextKey() }),
    }),
  );
  const wb = (await web.json()) as { ok: boolean; orderNumber: string };
  const { rows } = await q(m, "select id from orders where order_number = $1 and tenant_id = $2", [wb.orderNumber, TENANT]);
  const webId = Number(rows[0].id);
  await drain(m);
  const w = (await m.repo.getOrderById(TENANT, webId))!;
  const we = await edit(m, webId, 0, [...loaded(w), line(m, "egg-rolls")]);
  const w1 = (await m.repo.getOrderById(TENANT, webId))!;
  check("a web order is editable", we.status === 200, `${we.status} ${we.body.code}`);
  check("no 'edited by staff' note is appended", !(w1.staffNote ?? "").includes("edited by staff"), w1.staffNote ?? "none");
  check("the fresh ticket is unmarked", unmarked(await deliveryText(m, webId, (await poll(m)) ?? "")));
}

async function s13_discount(m: Mods): Promise<void> {
  console.log("\n13. 九折 on or off is an edit; the fresh ticket's register copy shows it");
  await reset(m);
  const id = await place(m, [line(m, "beef-broccoli", undefined, 2)]);
  check("the first ticket prints", (await drain(m)) === 1);
  const before = (await m.repo.getOrderById(TENANT, id))!;
  const halfUp = (cents: number, bps: number) => Number((BigInt(cents) * BigInt(bps) * BigInt(2) + BigInt(10000)) / BigInt(20000));
  const sub = before.totals.subtotalCents;

  const same = await edit(m, id, 0, loaded(before), { dryRun: true });
  check("the same lines without the flag are still no change", same.status === 200 && same.body.noChanges === true);

  const dry = await edit(m, id, 0, loaded(before), { discount: "10off", dryRun: true });
  check(
    "the dry run sees 九折 as a change, priced by the server",
    dry.status === 200 && dry.body.noChanges === false && dry.body.totals?.totalCents === sub - halfUp(sub, 1000) + halfUp(sub - halfUp(sub, 1000), 875),
    JSON.stringify(dry.body).slice(0, 240),
  );

  const on = await edit(m, id, 0, loaded(before), { discount: "10off" });
  check("turning 九折 on alone saves and queues a fresh ticket", on.status === 200 && on.body.reprinted === true, JSON.stringify(on.body).slice(0, 240));
  const after = (await m.repo.getOrderById(TENANT, id))!;
  check("the order's totals carry the discount", after.totals.discountCents === halfUp(sub, 1000) && after.totals.subtotalCents === sub);

  const token = await poll(m);
  check("the ticket is offered", token !== null);
  const body = await m.repo.printBodyFor(TENANT, after, token!);
  const composed = await m.render.composeTicketSvg(body.order, { timezone: TIMEZONE, copies: 2, copyRoles: ["kitchen", "register"] });
  const text = composed.lines.map((l) => l.text);
  check(
    "both copies print; the register copy carries the 九折 line and the discounted total",
    composed.money.length === 2 && composed.money[1].role === "register" && composed.money[1].totals?.discount === halfUp(sub, 1000) &&
      text.some((t) => t.includes("九折")) && text.includes(`-$${(halfUp(sub, 1000) / 100).toFixed(2)}`),
    text.join(" | ").slice(-300),
  );
  check("unmarked", unmarked(text));
  await fetchBody(m, token!);
  await confirm(m, token!);

  // A dish change while 九折 is on keeps the discount, on the new subtotal.
  const dish = await edit(m, id, 1, [...loaded(after), line(m, "egg-rolls")], { discount: "10off" });
  const after2 = (await m.repo.getOrderById(TENANT, id))!;
  check(
    "adding a dish with 九折 kept on: the discount follows the new subtotal",
    dish.status === 200 && after2.totals.discountCents === halfUp(after2.totals.subtotalCents, 1000),
    JSON.stringify(after2.totals),
  );
  await drain(m);

  // A tablet still on the page from before 九折 sends no flag at all: that
  // must KEEP the discount. Only an explicit null takes it off.
  const stale = await edit(m, id, 2, loaded(after2), { dryRun: true });
  check("no flag at all (an old tablet): nothing changed, the discount stays", stale.body.noChanges === true && stale.body.totals?.totalCents === after2.totals.totalCents, JSON.stringify(stale.body.totals));
  const staleDish = await edit(m, id, 2, [...loaded(after2), line(m, "egg-rolls")], { dryRun: true });
  const staleTotals = staleDish.body.totals as unknown as { subtotalCents: number; discountCents?: number } | undefined;
  check("an old tablet adding a dish keeps 九折, on the new subtotal", !!staleTotals && staleTotals.discountCents === halfUp(staleTotals.subtotalCents, 1000), JSON.stringify(staleTotals));
  const badOff = await edit(m, id, 2, loaded(after2), { discount: "", dryRun: true });
  check("only null means off: an empty string is a 400", badOff.status === 400);

  const off = await edit(m, id, 2, loaded(after2), { discount: null });
  check("turning 九折 off alone is an edit too", off.status === 200 && off.body.reprinted === true, JSON.stringify(off.body).slice(0, 200));
  const after3 = (await m.repo.getOrderById(TENANT, id))!;
  check("and the order is back to full price", after3.totals.discountCents === undefined && after3.totals.taxCents === halfUp(after3.totals.subtotalCents, 875));
  const t3 = await poll(m);
  const body3 = await m.repo.printBodyFor(TENANT, after3, t3!);
  const offText = (await m.render.composeTicketSvg(body3.order, { timezone: TIMEZONE, copies: 2, copyRoles: ["kitchen", "register"] })).lines.map((l) => l.text);
  check("its register copy shows full price, no 九折 line", !offText.some((t) => t.includes("九折")) && offText.some((t) => t.includes("TOTAL")), offText.join(" | ").slice(-200));
  await fetchBody(m, t3!);
  await confirm(m, t3!);

  const nothing = await edit(m, id, 3, loaded(after3));
  check("the same lines and no flag again is no change", nothing.status === 422 && nothing.body.code === "no_changes");
}

async function s14_managerPin(m: Mods): Promise<void> {
  console.log("\n14. 改單 needs the manager PIN, for one save of one order");
  const approvals = await import("../src/lib/auth/editApproval");
  await reset(m);
  const id = await place(m, [line(m, "beef-broccoli")]);
  const other = await place(m, [line(m, "beef-broccoli")]);
  await drain(m);
  const before = (await m.repo.getOrderById(TENANT, id))!;
  const lines = [...loaded(before), line(m, "egg-rolls")];
  const untouched = async (label: string) => {
    const now = (await m.repo.getOrderById(TENANT, id))!;
    check(`${label}: order and print queue unchanged`,
      JSON.stringify(now) === JSON.stringify(before) && (await poll(m)) === null);
  };
  const denied = (r: EditAnswer) => r.status === 403 && r.body.code === "pin_required";

  // --- rejected without the PIN
  check("edit without the PIN: 403 pin_required", denied(await rawEdit(m, id, 0, lines)));
  check("a dry run without it: 403", denied(await rawEdit(m, id, 0, lines, { dryRun: true })));
  const smuggled = await rawEdit(m, id, 0, lines, { pin: PIN });
  check("the PIN in the edit body is not an approval: 403", denied(smuggled));
  const unlock = await m.manager.POST(kitchenRequest("/api/kitchen/manager", { method: "POST", body: JSON.stringify({ pin: PIN }) }));
  const history = unlock.headers.get("set-cookie")!.split(";")[0];
  check("the History unlock does not open an edit", denied(await withCookie(history, () => rawEdit(m, id, 0, lines))));
  check("  nor renamed as an approval",
    denied(await withCookie(history.replace("nmc_manager", "nmc_edit_approval"), () => rawEdit(m, id, 0, lines))));
  await untouched("without the PIN");

  // --- wrong PIN
  const wrong = await authorize(m, id, "1111");
  check("a wrong PIN: 403 pin_wrong, no approval", wrong.status === 403 && wrong.code === "pin_wrong" && wrong.approval === null);
  const none = await authorize(m, id);
  check("no PIN: no approval", none.code === "pin_required" && none.approval === null);
  check("an edit after the wrong PIN is still 403", denied(await rawEdit(m, id, 0, lines)));
  await untouched("after a wrong PIN");

  // --- bound to the order, the tablet and the clock
  const elsewhere = await authorize(m, other, PIN);
  check("another order's approval: 403", denied(await withCookie(elsewhere.approval, () => rawEdit(m, id, 0, lines))));
  const key = m.session.kitchenSessionKey(kitchenRequest("/"))!;
  const forged = (token: string | null) => withCookie(`nmc_edit_approval=${token}`, () => rawEdit(m, id, 0, lines));
  check("another tablet's approval: 403", denied(await forged(approvals.mintEditApproval("another-session", id, 0))));
  check("an expired approval: 403", denied(await forged(approvals.mintEditApproval(key, id, 0, Date.now() - 31 * 60_000))));
  check("one that outlives 30 minutes, though signed: 403", denied(await forged(approvals.mintEditApproval(key, id, 0, Date.now() + 60_000))));
  const good = approvals.mintEditApproval(key, id, 0)!;
  check("a tampered signature: 403", denied(await forged(good.slice(0, -1) + (good.endsWith("0") ? "1" : "0"))));
  check("the order id swapped: 403", denied(await forged(approvals.mintEditApproval(key, other, 0)!.replace(String(other), String(id)))));
  await untouched("after every bad approval");

  // --- the right PIN: one edit session, one save
  const ok = await authorize(m, id, PIN);
  check("the right PIN answers 200 with an approval that carries no PIN", ok.status === 200 && !!ok.approval && !ok.approval.includes(`=${PIN}`));
  await untouched("the PIN alone");
  await withCookie(ok.approval, async () => {
    check("dry runs as often as needed", (await rawEdit(m, id, 0, lines, { dryRun: true })).status === 200 && (await rawEdit(m, id, 0, lines, { dryRun: true })).status === 200);
    const saved = await rawEdit(m, id, 0, lines);
    check("the save goes through and queues its fresh ticket", saved.status === 200 && saved.body.revision === 1 && saved.body.reprinted === true);
    check("a second save on the same approval: 403", denied(await rawEdit(m, id, 1, loaded(before))));
    const replay = await rawEdit(m, id, 0, loaded(before));
    check("and passing the old revision only gets a conflict", replay.status === 409 && replay.body.code === "conflict");
  });
  const { rows } = await q(m, "select revision, last_edit_token from orders where id = $1", [id]);
  check("revision 1, the save's token on the row, nothing in the history tables",
    rows[0].revision === 1 && String(rows[0].last_edit_token).startsWith("pos-edit:") && (await historyRows(m, id)) === 0, JSON.stringify(rows));
  check("改單 prints", (await drain(m)) === 1);

  // --- the shared limit
  await q(m, "delete from cancel_pin_failures");
  for (let i = 0; i < 5; i++) await authorize(m, id, "1111");
  check("5 wrong PINs: 429 even for the right one", (await authorize(m, id, PIN)).status === 429);
  const cancel = await m.orderAction.POST(
    kitchenRequest(`/api/kitchen/orders/${id}`, { method: "POST", body: JSON.stringify({ action: "cancel", pin: PIN }) }), ctx(id));
  check("  and cancel is locked with it", cancel.status === 429);
  await q(m, "delete from cancel_pin_failures");
  delete process.env.CANCEL_PIN;
  check("no PIN configured: 503, and an old approval stops working",
    (await authorize(m, id, PIN)).status === 503 && denied(await withCookie(ok.approval, () => rawEdit(m, id, 1, loaded(before)))));
  process.env.CANCEL_PIN = PIN;
  const ended = await m.orderAction.POST(kitchenRequest(`/api/kitchen/orders/${id}`, { method: "POST", body: JSON.stringify({ action: "end_edit" }) }), ctx(id));
  check("leaving the edit clears the approval", (ended.headers.get("set-cookie") ?? "").startsWith("nmc_edit_approval=; Path=/; Max-Age=0"));

  // --- migration 022: an existing database gets the column, up, again and down
  const sqlFile = (f: string) => readFile(join(process.cwd(), "src", "lib", "db", "migrations", f), "utf8");
  const has = async () =>
    (await q(m, "select is_nullable, data_type from information_schema.columns where table_name = 'orders' and column_name = 'last_edit_token'")).rows[0];
  await q(m, await sqlFile("down_022_to_021.sql"));
  check("down_022 drops last_edit_token", (await has()) === undefined);
  await q(m, await sqlFile("022_edit_replaces.sql"));
  await q(m, await sqlFile("022_edit_replaces.sql"));
  const col = await has();
  check("022 adds it, nullable text, safe to run twice", col?.is_nullable === "YES" && col.data_type === "text");
}

async function main(): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "nmc-edit-test-"));
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const pg = new EmbeddedPostgres({ databaseDir: dataDir, user: "postgres", password: "postgres", port: PORT, persistent: false });
  console.log("starting embedded postgres…");
  await pg.initialise();
  await pg.start();
  const admin = new Client({ host: "localhost", port: PORT, user: "postgres", password: "postgres", database: "postgres" });
  await admin.connect();
  await admin.query(`create database ${DB_NAME} with encoding 'UTF8' lc_collate 'C' lc_ctype 'C' template template0`);
  await admin.end();

  process.env.DATABASE_URL = `postgresql://postgres:postgres@localhost:${PORT}/${DB_NAME}`;
  process.env.TENANT_ID = TENANT;
  process.env.RESTAURANT_TIMEZONE = TIMEZONE;
  process.env.TENANT_TIMEZONE = TIMEZONE;
  process.env.TENANT_TAX_RATE_BPS = "875";
  process.env.ORDER_NUMBER_PREFIX = "A";
  process.env.ADMIN_DASH_PASSWORD = PASSWORD;
  process.env.CANCEL_PIN = PIN;
  process.env.ORDER_GATE_BYPASS = BYPASS;
  process.env.OTP_SIGNING_SECRET = "verify-edit-order-otp-secret-0123456789abcdef";
  process.env.CLOUDPRNT_SECRET = PRINT_SECRET;
  process.env.CLOUDPRNT_PRINTER_MAC = MAC;
  process.env.TICKET_COPIES = "1";
  process.env.PRINT_CONFIRM_FLOOR_SECONDS = "25";
  process.env.PRINT_SECONDS_PER_COPY = "0";
  process.env.PRINT_OFFER_CAP = "3";
  process.env.MAX_ORDERS_PER_PHONE_PER_DAY = "50";
  delete process.env.PRINT_CONFIRM_TEST_DELAY_MS;
  delete process.env.TWILIO_ACCOUNT_SID;

  const pool = await import("../src/lib/db/postgres");
  await pool.ordersPool().query(await readFile(join(process.cwd(), "src", "lib", "db", "schema.sql"), "utf8"));
  const m: Mods = {
    repo: await import("../src/lib/orders/repository"),
    pool,
    catalog: await import("../src/lib/menu/catalog"),
    types: await import("../src/lib/menu/types"),
    rice: await import("../src/lib/menu/rice"),
    render: await import("../src/lib/ticket/render"),
    session: await import("../src/lib/auth/kitchenSession"),
    rate: await import("../src/lib/http/rateLimit"),
    otp: await import("../src/lib/otp/session"),
    kitchenOrders: (await import("../src/app/api/kitchen/orders/route")) as unknown as Mods["kitchenOrders"],
    webOrders: (await import("../src/app/api/orders/route")) as unknown as Mods["webOrders"],
    edit: (await import("../src/app/api/kitchen/orders/[id]/edit/route")) as unknown as Mods["edit"],
    manager: (await import("../src/app/api/kitchen/manager/route")) as unknown as Mods["manager"],
    orderAction: (await import("../src/app/api/kitchen/orders/[id]/route")) as unknown as Mods["orderAction"],
    print: (await import("../src/app/api/print/[secret]/route")) as unknown as Mods["print"],
  };
  cookie = `nmc_kitchen=${m.session.login(PASSWORD)}`;

  try {
    await s1_transaction(m);
    await s2_idempotency(m);
    await s3_lock(m);
    await s4_lunch(m);
    await s5_storedPrices(m);
    await s6_unprinted(m);
    await s7_handedOver(m);
    await s8_twoEdits(m);
    await s9_reprint(m);
    await s10_cases(m);
    await s13_discount(m);
    await s14_managerPin(m);
  } finally {
    await pool.closeOrdersPool();
    console.log("\nstopping postgres…");
    await pg.stop();
    await rm(dataDir, { recursive: true, force: true });
  }

  console.log(`\nedit order: ${passes}/${passes + failures} checks passed`);
  if (failures > 0) {
    console.log(`\n${failures} CHECK(S) FAILED`);
    process.exit(1);
  }
  console.log("\n改單: an edit replaces the order, priced on the server, and reaches the kitchen as a fresh full ticket ✓");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

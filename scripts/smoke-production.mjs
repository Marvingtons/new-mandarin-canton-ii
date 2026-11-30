/**
 * PRODUCTION SMOKE TEST, signed in. Run by the owner, in their own terminal:
 *
 *   node scripts/smoke-production.mjs
 *
 * Asks for the board password and the manager PIN (hidden; held in memory,
 * never printed, stored or put in a URL). It places one phone order marked
 * TEST with the 10% discount, reads its register copy, cancels it, and checks
 * the History lock. The order is QUEUED until the cancel a second or two
 * later, so a printer that is switched on may print it. One deliberately
 * wrong PIN counts toward the 5-in-10-minutes limit.
 */
import { createHmac } from "node:crypto";

const HOST = "https://newmandarincantonii.com";
if (!process.stdin.isTTY) {
  console.error("Run this in a terminal: it asks for a password and will not echo it.");
  process.exit(2);
}
// Raw before the first prompt and through both, so nothing typed is ever echoed.
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
let pending = "";
let wake = () => {};
process.stdin.on("data", (d) => {
  pending += d;
  wake();
});
async function ask(label) {
  process.stdout.write(label);
  let value = "";
  for (;;) {
    while (pending === "") await new Promise((r) => (wake = r));
    const c = pending[0];
    pending = pending.slice(1);
    if (c === "\u0003") process.exit(130);
    if (c === "\r" || c === "\n") break;
    value = c === "\u007f" || c === "\b" ? value.slice(0, -1) : value + c;
  }
  process.stdout.write("\n");
  return value;
}
const password = await ask("Board password (hidden): ");
const pin = (await ask("Manager PIN (hidden): ")).trim();
process.stdin.setRawMode(false);
process.stdin.pause();

const exp = Date.now() + 15 * 60_000;
const board = `nmc_kitchen=${exp}.${createHmac("sha256", password).update(`kitchen.${exp}`).digest("hex")}`;
const call = (path, { method = "GET", body, manager } = {}) =>
  fetch(HOST + path, {
    method,
    redirect: "manual",
    headers: { cookie: manager ? `${board}; ${manager}` : board, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
const rows = [];
const row = (check, ok, got) => rows.push({ check, result: ok ? "PASS" : "FAIL", got: String(got).slice(0, 60) });

let order = null;
let cancelled = false;
try {
  const made = await call("/api/kitchen/orders", {
    method: "POST",
    body: {
      lines: [{ itemId: "egg-rolls", sizeId: "regular", modifierIds: [], quantity: 1 }],
      channel: "phone",
      customer: { name: "TEST" },
      pickup: { time: "asap" },
      staffNote: "TEST smoke test, cancel",
      discount: "10off",
      idempotencyKey: `smoke-${Date.now()}`,
    },
  });
  const body = await made.json().catch(() => ({}));
  order = body.order ?? null;
  row("discounted TEST phone order placed", made.status === 200 && order, `${made.status} ${order?.orderNumber ?? body.code ?? ""}`);
  if (order) {
    const ticket = await (await call(`/api/kitchen/orders/${order.id}/ticket?copy=register&format=text`)).json();
    const at = ticket.lines.indexOf("九折 10% off");
    row("register copy has the discount line", at > ticket.lines.findIndex((l) => l.includes("SUBTOTAL")) && at < ticket.lines.findIndex((l) => l.includes("TAX")), ticket.lines.slice(at, at + 2).join(" "));
    const kitchen = await (await call(`/api/kitchen/orders/${order.id}/ticket?copy=kitchen&format=text`)).json();
    row("kitchen copy does not", !kitchen.lines.some((l) => l.includes("九折")), kitchen.lines.length + " lines");
    const cancel = (p) => call(`/api/kitchen/orders/${order.id}`, { method: "POST", body: { action: "cancel", pin: p, note: "TEST" } });
    const bad = await cancel(pin.slice(0, -1) + ((Number(pin.at(-1)) + 1) % 10));
    row("cancel with a wrong PIN: 403", bad.status === 403, `${bad.status} ${(await bad.json()).code}`);
    const good = await cancel(pin);
    const g = await good.json().catch(() => ({}));
    cancelled = good.status === 200 && g.order?.status === "CANCELLED";
    row("cancel with the right PIN", cancelled, `${good.status} ${g.order?.status ?? g.code}`);
  }
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
  const history = `/api/kitchen/history?from=${day}&to=${day}`;
  const locked = await call(history);
  row("History without the manager cookie: 401", locked.status === 401, `${locked.status} ${(await locked.json()).code}`);
  const unlock = await call("/api/kitchen/manager", { method: "POST", body: { pin } });
  row("the PIN unlocks History", unlock.status === 200, unlock.status);
  const manager = unlock.headers.get("set-cookie")?.split(";")[0];
  if (manager) {
    const open = await call(history, { manager });
    row("History with it: 200", open.status === 200, open.status);
    row("History with a forged cookie: 401", (await call(history, { manager: manager.slice(0, -4) + "0000" })).status === 401, "");
  }
} catch (err) {
  row("ran to the end", false, err.message);
}
console.table(rows);
if (order && !cancelled) console.error(`\n*** ORDER ${order.orderNumber} IS STILL LIVE. Cancel it on the board. ***`);
process.exit(rows.every((r) => r.result === "PASS") ? 0 : 1);

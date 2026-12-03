import { expect, test, type Locator, type Page } from "@playwright/test";
import { E2E_CANCEL_PIN, E2E_KITCHEN_PASSWORD } from "./env";
import { unlockHistory } from "./manager";
import { enableTestMode } from "./testMode";

/**
 * 歷史 History shows a cancelled order in its place, void at a glance:
 * number, customer, dishes and total struck through (the amount still
 * readable), a 已取消 Cancelled chip, the card muted and flat, and who
 * cancelled it and when (取消 · time · 主管密碼 manager PIN) with the reason.
 * The chips 全部 / 已完成 / 已取消 filter it in and out; each is 44px or more.
 * The CSV keeps the cancelled row with its amounts.
 */

const REASON = "客人改期";

async function signIn(page: Page): Promise<void> {
  await enableTestMode(page);
  await page.goto("/kitchen/pos");
  await page.locator('input[type="password"]').fill(E2E_KITCHEN_PASSWORD);
  await page.locator('input[type="password"]').press("Enter");
  await expect(page.locator('[data-action="print"]')).toBeVisible();
}

async function placeOrder(page: Page): Promise<{ id: number; orderNumber: string }> {
  const body = await page.evaluate(async () => {
    const res = await fetch("/api/kitchen/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        channel: "phone",
        customer: { name: "Void Test", phone: "6195550177" },
        pickup: { time: "asap" },
        idempotencyKey: `history-cancelled-${Date.now()}-${Math.random()}`,
        lines: [{ itemId: "egg-rolls", sizeId: "regular", modifierIds: [], quantity: 2 }],
      }),
    });
    return res.json();
  });
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.order;
}

async function struck(locator: Locator): Promise<boolean> {
  return locator.evaluate((el) => getComputedStyle(el).textDecorationLine.includes("line-through"));
}

test("a cancelled order stays in History, struck through, with who and when", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  await context.addInitScript(() => localStorage.setItem("nmc-kitchen-sound", "off"));
  const page = await context.newPage();
  await signIn(page);
  const order = await placeOrder(page);

  // Cancel it on the board, with the manager PIN and a reason.
  await page.goto("/kitchen");
  const card = page.locator(`article[data-order-id="${order.id}"]`);
  await card.getByRole("button", { name: /^取消/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.locator("input:not([type])").first().fill(REASON);
  for (const d of E2E_CANCEL_PIN) await dialog.locator(`[data-cancel-pin] [data-pin-key="${d}"]`).click();
  const answered = page.waitForResponse((r) => r.url().endsWith(`/api/kitchen/orders/${order.id}`) && r.request().method() === "POST");
  await dialog.locator('[data-action="confirm-cancel"]').click();
  expect((await answered).status()).toBe(200);
  await expect(dialog).toHaveCount(0);

  // History, behind the PIN.
  await unlockHistory(page);
  await page.goto("/kitchen/history");
  const row = page.locator(`li[data-history-order="${order.id}"]`);
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute("data-status", "CANCELLED");

  // Struck through, the amount still there to read.
  const strikes = row.locator("[data-void-strike]");
  await expect(strikes.first()).toContainText(order.orderNumber);
  for (const el of await strikes.all()) expect(await struck(el)).toBe(true);
  const total = row.locator("[data-void-total]");
  await expect(total).toHaveText(/^\$\d+\.\d{2}$/);
  const amount = (await total.innerText()).slice(1);
  expect(await struck(total)).toBe(true);

  // 已取消 in the status slot, and who and when.
  await expect(row.locator("[data-cancelled-chip]")).toContainText("已取消");
  const record = row.locator("[data-cancel-record]");
  await expect(record).toHaveAttribute("data-cancelled-by", "manager-pin");
  await expect(record).toContainText(/取消 · \d{1,2}:\d{2}\s?[AP]M · 主管密碼 manager PIN/);
  await expect(record.locator("[data-cancel-reason]")).toContainText(REASON);

  // Opened: the board's card, flat and muted, every dish line struck through.
  await row.getByRole("button").first().click();
  const voided = row.locator(`article[data-order-id="${order.id}"][data-voided]`);
  await expect(voided).toBeVisible();
  expect(await voided.evaluate((el) => getComputedStyle(el).boxShadow)).toBe("none");
  const dishes = voided.locator("li[data-void-strike]");
  await expect(dishes).toHaveCount(1);
  expect(await struck(dishes.first())).toBe(true);
  expect(await struck(voided.locator("h3"))).toBe(true);
  await expect(voided.locator("[data-cancelled-chip]")).toContainText("已取消");
  await expect(voided.locator("[data-cancel-record]")).toContainText("主管密碼");

  // The chips: 中文 first, 44px or more, counted.
  const chips = page.getByRole("group", { name: "顯示" });
  const all = chips.locator('[data-value="all"]');
  const done = chips.locator('[data-value="done"]');
  const cancelled = chips.locator('[data-value="cancelled"]');
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await expect(all).toContainText("全部 All");
  await expect(done).toContainText("已完成 Done");
  await expect(cancelled).toContainText("已取消 Cancelled");
  for (const chip of [all, done, cancelled]) {
    const box = (await chip.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
  }
  expect(Number(await cancelled.locator("span").last().textContent())).toBeGreaterThanOrEqual(1);

  await cancelled.click();
  await expect(cancelled).toHaveAttribute("aria-pressed", "true");
  await expect(row).toBeVisible();
  await expect(page.locator('li[data-history-order]:not([data-status="CANCELLED"])')).toHaveCount(0);

  await done.click();
  await expect(done).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(`li[data-history-order="${order.id}"]`)).toHaveCount(0);

  await all.click();
  await expect(page.locator(`li[data-history-order="${order.id}"]`)).toBeVisible();

  // No em dash anywhere on the screen.
  expect(await page.locator("body").innerText()).not.toContain("—");

  // The CSV keeps the void, with its amounts.
  const csv = await page.evaluate(async () => {
    const href = document.querySelector<HTMLAnchorElement>("a[download]")!.href;
    return (await fetch(href)).text();
  });
  const line = csv.split("\r\n").find((l) => l.startsWith(`${order.orderNumber},`));
  expect(line, csv.slice(0, 400)).toBeTruthy();
  expect(line).toContain(",CANCELLED,");
  expect(line).toContain(`,${amount},`);
  expect(line).toContain(",manager-pin,");

  await context.close();
});

import { expect, test, type Page } from "@playwright/test";
import { E2E_KITCHEN_PASSWORD } from "./env";
import { approveEdit, unlockHistory } from "./manager";
import { enableTestMode } from "./testMode";

/**
 * 九折 10% off on the POS: one tap on, one tap off, the server prices it.
 *
 * BBQ Spareribs $16.95 at 8.75%:
 *   without   tax 148.3c -> 148c,                 total $18.43
 *   with      169.5c off -> 170c, tax on $15.25 = 133.4c -> 133c, total $16.58
 */

const PRINT = "/api/print/e2e-print-secret-not-a-printer";
const STORE_MAC = "00:11:62:00:00:0B";

async function openPos(page: Page): Promise<void> {
  await enableTestMode(page);
  await page.goto("/kitchen/pos");
  await page.locator('input[type="password"]').fill(E2E_KITCHEN_PASSWORD);
  await page.locator('input[type="password"]').press("Enter");
  await expect(page.locator('[data-action="print"]')).toBeVisible();
}

/** Be the store printer until its queue is empty. */
async function printQueue(page: Page): Promise<number> {
  return page.evaluate(
    async ({ PRINT, STORE_MAC }) => {
      let printed = 0;
      for (let i = 0; i < 40; i++) {
        const poll = await (
          await fetch(PRINT, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ statusCode: "200 OK", printerMAC: STORE_MAC }),
          })
        ).json();
        if (!poll.jobReady) break;
        const token = encodeURIComponent(poll.jobToken);
        await (await fetch(`${PRINT}?token=${token}&mac=${encodeURIComponent(STORE_MAC)}&type=application/vnd.star.starprnt`)).arrayBuffer();
        await fetch(`${PRINT}?token=${token}&mac=${encodeURIComponent(STORE_MAC)}&code=OK`, { method: "DELETE" });
        printed++;
      }
      return printed;
    },
    { PRINT, STORE_MAC },
  );
}

test("九折 toggles the totals, and the register copy prints the line", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  await context.addInitScript(() => localStorage.setItem("nmc-kitchen-sound", "off"));
  const page = await context.newPage();
  await openPos(page);
  await printQueue(page);

  const toggle = page.locator('[data-action="discount"]');
  const total = page.locator("[data-ticket-total]");
  const discountLine = page.locator("[data-discount-line]");

  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  const box = await toggle.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);

  await page.locator('button[data-item="bbq-spareribs"]').click();
  await expect(page.locator("[data-ticket] [data-line]")).toHaveCount(1);
  await expect(total).toHaveText("$18.43");
  await expect(discountLine).toHaveCount(0);

  // On: the line appears and the total drops, tax on the discounted base.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(discountLine).toContainText("-$1.70");
  await expect(total).toHaveText("$16.58");

  // Off: back to full price.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(discountLine).toHaveCount(0);
  await expect(total).toHaveText("$18.43");

  // On again, and ring it.
  await toggle.click();
  await expect(total).toHaveText("$16.58");
  await page.locator('[data-context="takeout"]').click();
  await page.locator('[data-channel="phone"]').click();
  await page.locator('[data-action="details-done"]').click();
  const placed = page.waitForResponse((r) => r.url().endsWith("/api/kitchen/orders") && r.request().method() === "POST");
  await page.locator('[data-action="print"]').click();
  const response = await placed;
  const sent = response.request().postDataJSON() as Record<string, unknown>;
  expect(sent.discount).toBe("10off");
  expect(Object.keys(sent).some((k) => /cents|amount|total/i.test(k))).toBe(false);
  const body = (await response.json()) as { ok: boolean; order: { id: number; orderNumber: string; totalCents: number } };
  const orderNumber = body.order.orderNumber;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  expect(body.order.totalCents).toBe(1658);

  // The toggle resets for the next ticket.
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  expect(await printQueue(page)).toBeGreaterThanOrEqual(1);
  const copy = async (which: "register" | "kitchen") =>
    (
      (await page.evaluate(
        async ({ id, which }) =>
          (await fetch(`/api/kitchen/orders/${id}/ticket?copy=${which}&format=text`, { cache: "no-store" })).json(),
        { id: body.order.id, which },
      )) as { lines: string[] }
    ).lines;
  const register = await copy("register");
  const sub = register.findIndex((l) => l.includes("SUBTOTAL"));
  const off = register.indexOf("九折 10% off");
  const tax = register.findIndex((l) => l.includes("TAX"));
  expect(off, register.join(" | ")).toBeGreaterThan(sub);
  expect(tax).toBeGreaterThan(off);
  expect(register).toContain("-$1.70");
  expect(register).toContain("$16.58");
  const kitchen = await copy("kitchen");
  expect(kitchen.some((l) => l.includes("九折"))).toBe(false);

  // The board card wears the 九折 chip.
  await page.goto("/kitchen");
  await expect(page.locator("[data-discount-chip]").first()).toBeVisible();

  // 改單 loads the toggle on; turning it off must say so (null), because a
  // request without the flag keeps the discount.
  await page.goto(`/kitchen/pos?edit=${body.order.id}`);
  await approveEdit(page);
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(total).toHaveText("$16.58");
  await toggle.click();
  await expect(total).toHaveText("$18.43");
  const dryRun = page.waitForRequest((r) => r.url().endsWith(`/orders/${body.order.id}/edit`));
  await page.locator('[data-action="print"]').click();
  expect((await dryRun).postDataJSON()).toHaveProperty("discount", null);
  await expect(page.locator("[data-edit-discount]")).toContainText("$1.70");
  await page.locator('[data-action="confirm-edit"]').click();
  await expect(page).toHaveURL(/\/kitchen$/);
  await page.goto(`/kitchen/pos?edit=${body.order.id}`);
  await approveEdit(page);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(total).toHaveText("$18.43");

  // And on again. History shows the order as it is now, with the 九折 chip
  // and the discounted total, and no edit history (an edit replaces the order).
  await toggle.click();
  await page.locator('[data-action="print"]').click();
  await expect(page.locator("[data-edit-discount]")).toContainText("-$1.70");
  await page.locator('[data-action="confirm-edit"]').click();
  await expect(page).toHaveURL(/\/kitchen$/);

  await unlockHistory(page);
  await page.goto("/kitchen/history");
  const row = page.locator("li > button[aria-expanded]", { hasText: orderNumber }).first();
  await expect(row).toContainText("$16.58");
  await expect(row.locator("[data-history-edited]")).toHaveCount(0);
  await row.click();
  const past = page.locator(`article[data-order-id="${body.order.id}"]`);
  await expect(past.locator("[data-discount-chip]")).toBeVisible();
  await expect(past.locator("[data-revisions]")).toHaveCount(0);

  await context.close();
});

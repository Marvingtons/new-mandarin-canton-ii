import { expect, test, type Page } from "@playwright/test";
import { E2E_CANCEL_PIN, E2E_KITCHEN_PASSWORD } from "./env";
import { enableTestMode } from "./testMode";

/**
 * 歷史 History is manager-only. Tapping the tab asks for the manager PIN (the
 * same keypad as 取消); a wrong PIN stays locked; the right one opens it; 10
 * minutes without use re-locks it. The clock is mocked so the 10 minutes take
 * none. The board, the POS and 日結 do not ask.
 */

async function typePin(page: Page, pin: string): Promise<void> {
  for (const digit of pin) await page.locator(`[data-manager-pin] [data-pin-key="${digit}"]`).click();
}

async function historyStatus(page: Page): Promise<number> {
  return page.evaluate(async () => (await fetch("/api/kitchen/history?from=2026-01-01&to=2026-01-01", { cache: "no-store" })).status);
}

test("History prompts; a wrong PIN stays locked; the right one opens; it re-locks after 10 idle minutes", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  await context.addInitScript(() => localStorage.setItem("nmc-kitchen-sound", "off"));
  const page = await context.newPage();
  await page.clock.install();
  await enableTestMode(page);
  await page.goto("/kitchen");
  await page.locator('input[type="password"]').fill(E2E_KITCHEN_PASSWORD);
  await page.locator('input[type="password"]').press("Enter");

  const tab = page.locator('nav a[data-history-lock]');
  await expect(tab).toHaveAttribute("data-history-lock", "locked");
  await expect(tab.locator("svg")).toBeVisible();
  expect(await historyStatus(page)).toBe(401);

  // The board and the POS never ask.
  await page.goto("/kitchen/pos");
  await expect(page.locator('[data-action="print"]')).toBeVisible();
  await expect(page.locator("[data-manager-pin]")).toHaveCount(0);

  // Tapping the locked tab opens the keypad over the current screen.
  await tab.click();
  const pad = page.locator("[data-manager-pin]");
  await expect(pad).toBeVisible();
  await expect(page).toHaveURL(/\/kitchen\/pos$/);
  for (const key of await pad.locator("[data-pin-key]").all()) {
    const box = await key.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
  }

  // Wrong PIN: stays locked, says so, stays here.
  await typePin(page, "0000");
  await page.locator('[data-action="manager-unlock"]').click();
  await expect(page.locator('[data-manager-pin] [data-pin-error="wrong"]')).toBeVisible();
  await expect(tab).toHaveAttribute("data-history-lock", "locked");
  await expect(page).toHaveURL(/\/kitchen\/pos$/);
  expect(await historyStatus(page)).toBe(401);

  // Right PIN: History opens.
  await typePin(page, E2E_CANCEL_PIN);
  await page.locator('[data-action="manager-unlock"]').click();
  await expect(page).toHaveURL(/\/kitchen\/history$/);
  await expect(page.getByRole("heading", { name: "訂單歷史" })).toBeVisible();
  await expect(tab).toHaveAttribute("data-history-lock", "open");
  expect(await historyStatus(page)).toBe(200);

  // Ten idle minutes: it re-locks, on screen and on the server.
  await page.clock.fastForward("10:01");
  await expect(page.locator("[data-history-locked]")).toBeVisible();
  await expect(tab).toHaveAttribute("data-history-lock", "locked");
  await expect(page.getByRole("heading", { name: "訂單歷史" })).toHaveCount(0);
  await expect.poll(() => historyStatus(page)).toBe(401);

  // 日結 is not History: its button stays usable on the locked screen.
  await expect(page.getByTestId("day-report-open")).toBeVisible();

  await context.close();
});

test("a locked History page opened by URL shows the keypad, not the orders", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  await context.addInitScript(() => localStorage.setItem("nmc-kitchen-sound", "off"));
  const page = await context.newPage();
  await page.goto("/kitchen/history");
  await page.locator('input[type="password"]').fill(E2E_KITCHEN_PASSWORD);
  await page.locator('input[type="password"]').press("Enter");
  await expect(page.locator("[data-history-locked]")).toBeVisible();
  await expect(page.getByRole("heading", { name: "訂單歷史" })).toHaveCount(0);
  await typePin(page, E2E_CANCEL_PIN);
  await page.locator('[data-action="manager-unlock"]').click();
  await expect(page.getByRole("heading", { name: "訂單歷史" })).toBeVisible();
  await context.close();
});

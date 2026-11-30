import { expect, type Page } from "@playwright/test";
import { E2E_CANCEL_PIN } from "./env";

/**
 * Unlock 歷史 History for this browser's board session, as the keypad does
 * (POST /api/kitchen/manager with the manager PIN). For specs that test
 * something inside History, not the lock itself (kitchen-history-lock does).
 * Call it after signing in and before opening /kitchen/history.
 *
 * As kitchen-sound.spec.ts: `next start` issues a Secure cookie, which WebKit
 * refuses on this HTTP localhost harness, so in WebKit only the unlock the
 * server actually issued is re-set without Secure, in this test browser.
 */
export async function unlockHistory(page: Page): Promise<void> {
  if (page.context().browser()?.browserType().name() === "webkit") {
    // The unlock and every renewal: kept without Secure, before the page sees the answer.
    const path = /\/api\/kitchen\/(manager|history|orders\/\d+\/revisions)/;
    await page.unroute(path);
    await page.route(path, async (route) => {
      const res = await route.fetch();
      const headers = res.headers();
      const value = headers["set-cookie"]?.match(/nmc_manager=([^;]+)/)?.[1];
      delete headers["set-cookie"];
      if (value) {
        await page.context().addCookies([
          { name: "nmc_manager", value, domain: "localhost", path: "/", httpOnly: true, sameSite: "Strict", secure: false },
        ]);
      }
      await route.fulfill({ response: res, headers });
    });
  }
  const status = await page.evaluate(
    async (pin) =>
      (
        await fetch("/api/kitchen/manager", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pin }),
        })
      ).status,
    E2E_CANCEL_PIN,
  );
  expect(status).toBe(200);
}

export const EDIT_PIN = { cookie: "nmc_edit_approval" } as const;

/**
 * Answer 改單's PIN prompt, which must be on screen, with the manager PIN.
 * In WebKit the approval is re-set without Secure, as for History above.
 */
export async function approveEdit(page: Page): Promise<void> {
  const path = /\/api\/kitchen\/orders\/\d+$/;
  if (page.context().browser()?.browserType().name() === "webkit") {
    await page.unroute(path);
    await page.route(path, async (route) => {
      const res = await route.fetch();
      const headers = res.headers();
      const value = headers["set-cookie"]?.match(/nmc_edit_approval=([^;]+)/)?.[1];
      delete headers["set-cookie"];
      if (value) {
        await page.context().addCookies([
          { name: EDIT_PIN.cookie, value, domain: "localhost", path: "/", httpOnly: true, sameSite: "Strict", secure: false },
        ]);
      }
      await route.fulfill({ response: res, headers });
    });
  }
  const pad = page.locator("dialog[open] [data-manager-pin]");
  await expect(pad).toBeVisible();
  for (const d of E2E_CANCEL_PIN) await pad.locator(`[data-pin-key="${d}"]`).click();
  await pad.locator('[data-action="manager-unlock"]').click();
  await expect(pad).toHaveCount(0);
}

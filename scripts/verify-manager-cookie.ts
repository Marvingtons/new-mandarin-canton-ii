/**
 * 歷史 HISTORY UNLOCK cookie: signed, short-lived, bound to one board session.
 *
 *   npm run verify:manager-cookie
 *
 * The same style as verify:otp: mint exactly as POST /api/kitchen/manager
 * does, serialize exactly as a browser sends it back, read exactly as the
 * History routes do. No database: the routes' 401s and the shared wrong-PIN
 * counter are in verify:staff-orders.
 */

// @ts-expect-error — no declaration file ships with Next's vendored serializer.
import cookieLib from "next/dist/compiled/cookie/index.js";

process.env.ADMIN_DASH_PASSWORD = "verify-board-password";
process.env.MANAGER_PIN = "2468";
process.env.OTP_SIGNING_SECRET = "verify-manager-cookie-server-secret";
delete process.env.CANCEL_PIN;

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail ? `  (${detail})` : ""}`);
}

async function main(): Promise<void> {
  const session = await import("../src/lib/auth/kitchenSession");
  const unlock = await import("../src/lib/auth/managerUnlock");
  const tenant = await import("../src/config/tenant.server");
  const { MANAGER_COOKIE, MANAGER_UNLOCK_SECONDS, mintManagerUnlock, verifyManagerUnlock } = unlock;

  const boardToken = session.login("verify-board-password")!;
  const otherBoardToken = (() => {
    // A second tablet: same password, a different session (a later expiry).
    const later = Date.now() + 5;
    while (Date.now() < later) {
      /* spin past the millisecond */
    }
    return session.login("verify-board-password")!;
  })();
  const key = session.kitchenSessionKeyFromToken(boardToken)!;
  const otherKey = session.kitchenSessionKeyFromToken(otherBoardToken)!;
  check("two board sessions have different keys", key !== otherKey);

  const now = 1_800_000_000_000;
  const window = MANAGER_UNLOCK_SECONDS * 1000;

  console.log("\nsigned and expiring");
  check("the window is 10 minutes", MANAGER_UNLOCK_SECONDS === 600);
  const minted = mintManagerUnlock(key, now)!;
  check("mints when a PIN and the board password are set", minted !== null);
  check("expires 10 minutes after the unlock", minted.expiresAt === now + window);
  check("carries no secret: neither the PIN nor the password", !minted.token.includes("2468") && !minted.token.includes("verify-board-password"));
  check("valid now", verifyManagerUnlock(minted.token, key, now) === minted.expiresAt);
  check("valid 9:59 later", verifyManagerUnlock(minted.token, key, now + window - 1000) !== null);
  check("refused at 10:00", verifyManagerUnlock(minted.token, key, now + window) === null);
  check("refused at 10:01", verifyManagerUnlock(minted.token, key, now + window + 60_000) === null);
  const renewed = mintManagerUnlock(key, now + 9 * 60_000)!;
  check("a renewal at 9:00 runs to 19:00", verifyManagerUnlock(renewed.token, key, now + 18 * 60_000) !== null);

  console.log("\ncannot be forged");
  const [exp, sig] = [minted.token.slice(0, minted.token.indexOf(".")), minted.token.slice(minted.token.indexOf(".") + 1)];
  const flip = (s: string) => s.slice(0, -1) + (s.endsWith("0") ? "1" : "0");
  check("a changed signature is refused", verifyManagerUnlock(`${exp}.${flip(sig)}`, key, now) === null);
  check("a later expiry with the old signature is refused", verifyManagerUnlock(`${Number(exp) + 60_000}.${sig}`, key, now) === null);
  check("another tablet's session cannot use it", verifyManagerUnlock(minted.token, otherKey, now) === null);
  check("no board session, no unlock", verifyManagerUnlock(minted.token, null, now) === null);
  for (const junk of ["", ".", "abc.def", `${exp}`, `${exp}.`, `-1.${sig}`, `1e15.${sig}`, `${exp}.${sig}.x`]) {
    check(`junk ${JSON.stringify(junk.slice(0, 24))} is refused`, verifyManagerUnlock(junk, key, now) === null);
  }
  // The realistic attacker: staff, who know the board password, hold their own
  // session, and can try every PIN. Without the server secret none may pass.
  {
    const { createHmac } = await import("node:crypto");
    const mac = (k: string) => createHmac("sha256", k).update(`manager.${exp}.${key}`).digest("hex");
    let forged = 0;
    for (let i = 0; i < 10_000; i++) {
      const material = `nmc-manager\u0000verify-board-password\u0000${String(i).padStart(4, "0")}`;
      const derived = createHmac("sha256", "verify-board-password").update(material).digest("hex");
      for (const k of [material, derived]) if (verifyManagerUnlock(`${exp}.${mac(k)}`, key, now) !== null) forged++;
    }
    check("knowing the board password and trying all 10,000 PINs forges nothing", forged === 0, `${forged} accepted`);
    const secret = process.env.OTP_SIGNING_SECRET;
    delete process.env.OTP_SIGNING_SECRET;
    check("no server secret: nothing mints or verifies", mintManagerUnlock(key, now) === null && verifyManagerUnlock(minted.token, key, now) === null);
    process.env.OTP_SIGNING_SECRET = "rotated";
    check("rotating the server secret re-locks", verifyManagerUnlock(minted.token, key, now) === null);
    process.env.OTP_SIGNING_SECRET = secret;
    const bad = new Request("https://example.test/", { headers: { cookie: `nmc_kitchen=${boardToken}; nmc_manager=%E0%A4%A` } });
    check("a malformed escape in the cookie is refused, not a crash", unlock.managerUnlockFromRequest(bad) === null);
  }
  // Even a correctly signed token cannot reach further than one window.
  const far = mintManagerUnlock(key, now + 3_600_000)!;
  check("a signed expiry more than 10 minutes ahead is refused", verifyManagerUnlock(far.token, key, now) === null);

  process.env.MANAGER_PIN = "1357";
  check("changing the PIN re-locks every tablet", verifyManagerUnlock(minted.token, key, now) === null);
  process.env.MANAGER_PIN = "2468";
  process.env.ADMIN_DASH_PASSWORD = "another-password";
  check("changing the board password re-locks too", verifyManagerUnlock(minted.token, key, now) === null);
  process.env.ADMIN_DASH_PASSWORD = "verify-board-password";
  check("and the original still verifies once both are back", verifyManagerUnlock(minted.token, key, now) !== null);

  delete process.env.MANAGER_PIN;
  check("no PIN configured: nothing mints", mintManagerUnlock(key, now) === null);
  check("no PIN configured: nothing verifies", verifyManagerUnlock(minted.token, key, now) === null);

  console.log("\nCANCEL_PIN is accepted as an alias");
  process.env.CANCEL_PIN = "2468";
  check("CANCEL_PIN alone is the manager PIN", tenant.managerPin() === "2468");
  check("and the unlock signed under it verifies", verifyManagerUnlock(minted.token, key, now) !== null);
  process.env.MANAGER_PIN = "9753";
  check("MANAGER_PIN wins when both are set", tenant.managerPin() === "9753");
  process.env.MANAGER_PIN = "12ab";
  check("a malformed MANAGER_PIN is null, never falls back to open", tenant.managerPin() === null);
  process.env.MANAGER_PIN = "2468";
  delete process.env.CANCEL_PIN;

  console.log("\nthe cookie on the wire");
  const header = unlock.managerCookieHeader(minted.token);
  check("HttpOnly", /;\s*HttpOnly/i.test(header));
  check("SameSite=Strict", /;\s*SameSite=Strict/i.test(header));
  check("Max-Age=600", /;\s*Max-Age=600(;|$)/.test(header));
  check("Path=/", /;\s*Path=\//.test(header));
  check("named nmc_manager", header.startsWith(`${MANAGER_COOKIE}=`));
  const cleared = unlock.clearManagerCookieHeader();
  check("re-lock clears it (Max-Age=0)", /;\s*Max-Age=0(;|$)/.test(cleared) && cleared.startsWith(`${MANAGER_COOKIE}=;`));

  // Round trip through Next's serializer, as a browser would send both cookies back.
  const serialize = (cookieLib as { serialize: (n: string, v: string) => string }).serialize;
  const live = mintManagerUnlock(key)!;
  const req = (cookies: string[]) =>
    new Request("https://example.test/api/kitchen/history", { headers: { cookie: cookies.join("; ") } });
  const both = req([serialize("nmc_kitchen", boardToken), serialize(MANAGER_COOKIE, live.token)]);
  check("read back off a real Cookie header", unlock.managerUnlockFromRequest(both) === live.expiresAt);
  check("without the board cookie it is refused", unlock.managerUnlockFromRequest(req([serialize(MANAGER_COOKIE, live.token)])) === null);
  check(
    "with another tablet's board cookie it is refused",
    unlock.managerUnlockFromRequest(req([serialize("nmc_kitchen", otherBoardToken), serialize(MANAGER_COOKIE, live.token)])) === null,
  );
  const gate = unlock.requireManager(both);
  check("the route gate passes and hands back a renewal", gate.denied === null && typeof gate.renew === "string" && gate.renew.startsWith(`${MANAGER_COOKIE}=`));
  const denied = unlock.requireManager(req([serialize("nmc_kitchen", boardToken)]));
  check("the route gate answers 401 manager_locked without it", denied.denied?.status === 401 && (await denied.denied.json()).code === "manager_locked");

  console.log(failures === 0 ? "\nmanager cookie: all checks passed ✓" : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { z } from "zod";
import { managerPin, publicTenant } from "@/config/tenant.server";
import { kitchenSessionKey } from "@/lib/auth/kitchenSession";
import { managerPinCooldown, managerPinMatches, recordManagerPinFailure } from "@/lib/auth/managerPin";
import {
  clearManagerCookieHeader,
  managerCookieHeader,
  managerUnlockFromRequest,
  mintManagerUnlock,
} from "@/lib/auth/managerUnlock";
import { isOrdersDbConfigured } from "@/lib/db/postgres";

/**
 * /api/kitchen/manager: the 歷史 History unlock (lib/auth/managerUnlock.ts).
 *
 *   GET     { unlocked, until }: is this tablet unlocked? A live unlock is
 *           slid another 10 minutes (the History screen calls this on a tap,
 *           so reading counts as activity).
 *   POST    { pin }: the manager PIN. Right: 200 { until } and the signed
 *           httpOnly cookie. Wrong: 403, counted on the SAME per-session
 *           counter as 取消 Cancel (lib/auth/managerPin.ts); 5 wrong between
 *           them in 10 minutes: 429 for 60 seconds. No PIN configured: 503.
 *   DELETE  re-lock now (the tablet's own 10-minute timer calls it).
 *
 * Every verb needs the board session first (401 `unauthorized`).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };
const Body = z.strictObject({ pin: z.string().max(16) });

function unauthorized(): Response {
  return Response.json({ ok: false, code: "unauthorized", error: "unauthorized" }, { status: 401, headers: NO_STORE });
}

export async function GET(request: Request): Promise<Response> {
  const sessionKey = kitchenSessionKey(request);
  if (!sessionKey) return unauthorized();
  if (managerUnlockFromRequest(request) === null) {
    return Response.json({ ok: true, unlocked: false, until: null }, { headers: NO_STORE });
  }
  const next = mintManagerUnlock(sessionKey)!;
  return Response.json(
    { ok: true, unlocked: true, until: next.expiresAt },
    { headers: { ...NO_STORE, "set-cookie": managerCookieHeader(next.token) } },
  );
}

export async function POST(request: Request): Promise<Response> {
  const sessionKey = kitchenSessionKey(request);
  if (!sessionKey) return unauthorized();

  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(await request.json());
  } catch {
    return Response.json({ ok: false, code: "bad_request", error: "bad request" }, { status: 400, headers: NO_STORE });
  }

  const expected = managerPin();
  if (expected === null) {
    return Response.json(
      { ok: false, code: "pin_unconfigured", error: "No manager PIN is set (MANAGER_PIN)." },
      { status: 503, headers: NO_STORE },
    );
  }
  if (!isOrdersDbConfigured()) {
    // The wrong-PIN counter lives in Postgres; without it there is no limit.
    return Response.json({ ok: false, code: "unavailable", error: "unavailable" }, { status: 503, headers: NO_STORE });
  }
  if (!body.pin) {
    return Response.json({ ok: false, code: "pin_required", error: "The manager PIN is required." }, { status: 401, headers: NO_STORE });
  }

  const tenantId = publicTenant().tenantId;
  const wait = await managerPinCooldown(tenantId, sessionKey);
  if (wait > 0) {
    return Response.json(
      { ok: false, code: "pin_cooldown", retryAfterSeconds: wait, error: "Too many wrong PINs. Wait, then try again." },
      { status: 429, headers: { ...NO_STORE, "retry-after": String(wait) } },
    );
  }
  if (!managerPinMatches(body.pin, expected)) {
    const after = await recordManagerPinFailure(tenantId, sessionKey);
    return Response.json(
      { ok: false, code: "pin_wrong", retryAfterSeconds: after, error: "Wrong PIN." },
      { status: 403, headers: NO_STORE },
    );
  }

  const unlock = mintManagerUnlock(sessionKey);
  if (!unlock) {
    return Response.json(
      { ok: false, code: "unavailable", error: "History cannot be unlocked (OTP_SIGNING_SECRET is not set)." },
      { status: 503, headers: NO_STORE },
    );
  }
  return Response.json(
    { ok: true, unlocked: true, until: unlock.expiresAt },
    { headers: { ...NO_STORE, "set-cookie": managerCookieHeader(unlock.token) } },
  );
}

export async function DELETE(request: Request): Promise<Response> {
  if (!kitchenSessionKey(request)) return unauthorized();
  return Response.json(
    { ok: true, unlocked: false, until: null },
    { headers: { ...NO_STORE, "set-cookie": clearManagerCookieHeader() } },
  );
}

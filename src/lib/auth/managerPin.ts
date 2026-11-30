import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import { managerPin } from "@/config/tenant.server";
import { ordersPool } from "@/lib/db/postgres";

/**
 * The MANAGER PIN (MANAGER_PIN, or its older name CANCEL_PIN): the check and
 * its rate limit. It guards three things on the board:
 *
 *   Cancel     asked on every cancel (the PIN rides the cancel itself)
 *   Edit       asked to open each 改單, good for one save of that order
 *              (lib/auth/editApproval.ts)
 *   History    unlocks the History tab for 10 minutes of inactivity
 *              (lib/auth/managerUnlock.ts)
 *
 * The PIN is compared in constant time (HMAC both sides, then
 * timingSafeEqual, so a length difference leaks nothing either). Wrong
 * attempts are counted in Postgres per board session, because the in-memory
 * limiter (lib/http/rateLimit) is per Worker isolate and a 4-digit PIN is
 * only 10,000 guesses.
 *
 * ONE COUNTER. Cancel, Edit and the History unlock share it (the table is still
 * called cancel_pin_failures, from when cancel was the only user; no
 * migration). Five wrong between them inside 10 minutes from one tablet
 * session lock ALL of them for 60 seconds from the last wrong one: guessing on one
 * screen cannot reset the other.
 *
 * After the cooldown it may try again; one more wrong is still 5 inside 10
 * minutes, so it locks again. A right PIN does not erase earlier misses.
 */

export const MANAGER_PIN_MAX_FAILURES = 5;
export const MANAGER_PIN_WINDOW_SECONDS = 10 * 60;
export const MANAGER_PIN_COOLDOWN_SECONDS = 60;
/** History's word for a cancel (or an edit) authorised with the PIN. Stored on orders; do not rename. */
export const CANCEL_PIN_ACTOR = "manager-pin";

export function managerPinMatches(submitted: string, expected: string): boolean {
  const key = "nmc-cancel-pin";
  const a = createHmac("sha256", key).update(submitted).digest();
  const b = createHmac("sha256", key).update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Seconds left on this session's cooldown, or 0 when it may try. */
export async function managerPinCooldown(tenantId: string, sessionKey: string): Promise<number> {
  const { rows } = await ordersPool().query(
    `select count(*)::int as failures,
            extract(epoch from (now() - max(failed_at)))::float8 as since_last
       from cancel_pin_failures
      where tenant_id = $1 and session_key = $2
        and failed_at > now() - make_interval(secs => $3)`,
    [tenantId, sessionKey, MANAGER_PIN_WINDOW_SECONDS],
  );
  const failures = Number(rows[0]?.failures ?? 0);
  const since = Number(rows[0]?.since_last ?? Infinity);
  if (failures < MANAGER_PIN_MAX_FAILURES) return 0;
  return Math.max(0, Math.ceil(MANAGER_PIN_COOLDOWN_SECONDS - since));
}

/** Record one wrong PIN. Returns the cooldown it leaves (0 if none yet). */
export async function recordManagerPinFailure(tenantId: string, sessionKey: string): Promise<number> {
  await ordersPool().query(
    `with gone as (
       delete from cancel_pin_failures where failed_at < now() - interval '1 day'
     )
     insert into cancel_pin_failures (tenant_id, session_key) values ($1, $2)`,
    [tenantId, sessionKey],
  );
  return managerPinCooldown(tenantId, sessionKey);
}

/**
 * The PIN half of a cancel or an edit approval: null when `pin` is right,
 * otherwise the refusal to return. No PIN: 401. Wrong: 403, and counted.
 * Too many wrong: 429. None configured: 503.
 */
export async function refuseManagerPin(
  tenantId: string,
  sessionKey: string,
  pin: string | undefined,
  purpose: "cancel" | "edit",
): Promise<Response | null> {
  const expected = managerPin();
  if (expected === null) {
    return Response.json(
      { ok: false, code: "pin_unconfigured", error: "No manager PIN is set (MANAGER_PIN)." },
      { status: 503 },
    );
  }
  if (!pin) {
    return Response.json(
      { ok: false, code: "pin_required", error: `The manager PIN is required to ${purpose}.` },
      { status: 401 },
    );
  }
  const wait = await managerPinCooldown(tenantId, sessionKey);
  if (wait > 0) {
    return Response.json(
      { ok: false, code: "pin_cooldown", retryAfterSeconds: wait, error: "Too many wrong PINs. Wait, then try again." },
      { status: 429, headers: { "retry-after": String(wait) } },
    );
  }
  if (!managerPinMatches(pin, expected)) {
    const after = await recordManagerPinFailure(tenantId, sessionKey);
    return Response.json(
      { ok: false, code: "pin_wrong", retryAfterSeconds: after, error: "Wrong PIN." },
      { status: 403 },
    );
  }
  return null;
}

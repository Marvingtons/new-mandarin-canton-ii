import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { managerPin } from "@/config/tenant.server";
import { kitchenSessionKey, kitchenSessionKeyFromCookies } from "@/lib/auth/kitchenSession";

/**
 * HISTORY UNLOCK: a short-lived, signed, httpOnly cookie.
 *
 * Taking and printing orders need only the board session. The
 * History tab and its APIs (/api/kitchen/history, its CSV, and an order's 改單
 * revisions) need the manager PIN too. A right PIN at POST
 * /api/kitchen/manager sets this cookie; every History request that passes
 * renews it, so the tablet stays unlocked for 10 minutes of INACTIVITY and
 * then re-locks on its own.
 *
 * WHY A COOKIE AND NOT localStorage. The routes must enforce it: a script on
 * the tablet cannot read or mint an httpOnly cookie, and an API call without
 * it is a 401 whatever the page shows.
 *
 * WHAT IS SIGNED. `<expiresAt>.<hmac>`, the HMAC over the expiry AND the board
 * session's key, keyed by OTP_SIGNING_SECRET with the board password and the
 * manager PIN mixed in. The server secret is essential: every staff member
 * knows the password, and a PIN is 10,000 guesses, so a key made of those two
 * alone could be forged offline, past the wrong-PIN limit. Without the secret
 * nothing unlocks.
 *
 *   - no secret in the cookie; it cannot be turned back into either
 *   - bound to one board session: copied to another tablet, it is refused
 *   - changing the PIN or the board password re-locks every tablet
 *   - an expiry further out than one window is refused, even if signed
 *
 * Comparison is constant-time. Pure functions take `now` so the expiry rule
 * is testable against a fixed clock (scripts/verify-manager-cookie.ts).
 */

export const MANAGER_COOKIE = "nmc_manager";
/** The inactivity window: 10 minutes. */
export const MANAGER_UNLOCK_SECONDS = 10 * 60;

function signingKey(): string | null {
  const secret = process.env.OTP_SIGNING_SECRET;
  const password = process.env.ADMIN_DASH_PASSWORD;
  const pin = managerPin();
  if (!secret || !password || !pin) return null;
  return createHmac("sha256", secret).update(`nmc-manager\u0000${password}\u0000${pin}`).digest("hex");
}

function sign(key: string, expiresAt: number, sessionKey: string): string {
  return createHmac("sha256", key).update(`manager.${expiresAt}.${sessionKey}`).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** Sign another kind of manager approval with the same key; null when nothing is configured. */
export function signManager(message: string): string | null {
  const key = signingKey();
  return key && createHmac("sha256", key).update(message).digest("hex");
}

/** A fresh unlock for this board session, or null when no PIN/password is configured. */
export function mintManagerUnlock(
  sessionKey: string,
  now = Date.now(),
): { token: string; expiresAt: number } | null {
  const key = signingKey();
  if (!key || !sessionKey) return null;
  const expiresAt = now + MANAGER_UNLOCK_SECONDS * 1000;
  return { token: `${expiresAt}.${sign(key, expiresAt, sessionKey)}`, expiresAt };
}

/** The unlock's expiry when `token` is live, untampered and this session's; otherwise null. */
export function verifyManagerUnlock(
  token: string | undefined,
  sessionKey: string | null,
  now = Date.now(),
): number | null {
  const key = signingKey();
  if (!key || !token || !sessionKey) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const raw = token.slice(0, dot);
  if (!/^\d{1,16}$/.test(raw)) return null;
  const expiresAt = Number(raw);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return null;
  // Never longer than one window from now, even with a valid signature.
  if (expiresAt > now + MANAGER_UNLOCK_SECONDS * 1000) return null;
  return safeEqual(token.slice(dot + 1), sign(key, expiresAt, sessionKey)) ? expiresAt : null;
}

export function cookieFromRequest(request: Request, cookie = MANAGER_COOKIE): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    // Digits, a dot and hex: never percent-encoded, so never decoded (a
    // malformed escape would throw).
    if (name === cookie) return rest.join("=");
  }
  return undefined;
}

/** Set-Cookie for an unlock. Strict: it never rides a request from another site. */
export function managerCookieHeader(token: string): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${MANAGER_COOKIE}=${token}; Path=/; Max-Age=${MANAGER_UNLOCK_SECONDS}; HttpOnly; SameSite=Strict${secure}`;
}

/** Set-Cookie that removes the unlock (re-lock now). */
export function clearManagerCookieHeader(): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${MANAGER_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure}`;
}

/** Is this request's History unlock live? Its expiry, or null. */
export function managerUnlockFromRequest(request: Request, now = Date.now()): number | null {
  return verifyManagerUnlock(cookieFromRequest(request), kitchenSessionKey(request), now);
}

/** The same, for a server component. */
export async function managerUnlockFromCookies(now = Date.now()): Promise<number | null> {
  const store = await cookies();
  return verifyManagerUnlock(store.get(MANAGER_COOKIE)?.value, await kitchenSessionKeyFromCookies(), now);
}

/**
 * Milliseconds left on this tablet's unlock, or null when locked. A duration,
 * not an instant: the tablet's clock may be wrong, and one set ten minutes
 * fast would otherwise re-lock the moment it unlocked.
 */
export async function managerRemainingMs(): Promise<number | null> {
  const now = Date.now();
  const expiresAt = await managerUnlockFromCookies(now);
  return expiresAt === null ? null : expiresAt - now;
}

/**
 * The gate for a History route, after its board-session check. Null when the
 * unlock is live (and `renew` is the Set-Cookie that slides it another 10
 * minutes); otherwise the 401 to return.
 */
export function requireManager(
  request: Request,
): { denied: Response; renew?: undefined } | { denied: null; renew: string } {
  const sessionKey = kitchenSessionKey(request);
  if (managerUnlockFromRequest(request) === null || !sessionKey) {
    return {
      denied: Response.json(
        { ok: false, code: "manager_locked", error: "The manager PIN is needed for History." },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  const next = mintManagerUnlock(sessionKey)!;
  return { denied: null, renew: managerCookieHeader(next.token) };
}

/** Add the renewal to a response (a new Response; the body is passed through). */
export function withRenewal(response: Response, renew: string): Response {
  const headers = new Headers(response.headers);
  headers.append("set-cookie", renew);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

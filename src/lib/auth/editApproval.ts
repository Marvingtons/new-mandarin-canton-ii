import "server-only";

import { cookies } from "next/headers";
import { kitchenSessionKey, kitchenSessionKeyFromCookies } from "@/lib/auth/kitchenSession";
import { cookieFromRequest, safeEqual, signManager } from "@/lib/auth/managerUnlock";

/**
 * 改單 EDIT APPROVAL: a signed, httpOnly cookie for ONE edit of ONE order.
 *
 * The right manager PIN at POST /api/kitchen/orders/[id] (`authorize_edit`)
 * sets it. It names the order and the revision it was approved at, and is
 * signed with the History unlock's key over the board session too, so it is
 * useless on another tablet and is not a History unlock (nor the reverse).
 *
 * ONE SAVE, with nothing stored: a save only writes when the order is still
 * at the revision the POS loaded, and it moves the order on. So an approval
 * for revision R can write from R once. A request based on an EARLIER
 * revision is let through as well because it cannot write: the repository
 * answers it with the save it repeats, or with a conflict.
 */
export const EDIT_APPROVAL_COOKIE = "nmc_edit_approval";
/** Long enough to change an order on the phone; then the PIN is asked again in place. */
export const EDIT_APPROVAL_SECONDS = 30 * 60;

function payload(orderId: number, revision: number, expiresAt: number): string {
  return `${orderId}.${revision}.${expiresAt}`;
}

/** An approval for this board session, or null when no PIN, password or secret is configured. */
export function mintEditApproval(
  sessionKey: string | null,
  orderId: number,
  revision: number,
  now = Date.now(),
): string | null {
  if (!sessionKey) return null;
  const body = payload(orderId, revision, now + EDIT_APPROVAL_SECONDS * 1000);
  const mac = signManager(`edit.${body}.${sessionKey}`);
  return mac && `${body}.${mac}`;
}

/** The revision `token` approves editing this order at, or null. */
export function verifyEditApproval(
  token: string | undefined,
  sessionKey: string | null,
  orderId: number,
  now = Date.now(),
): number | null {
  const match = /^(\d{1,15})\.(\d{1,9})\.(\d{1,15})\.([0-9a-f]{64})$/.exec(token ?? "");
  if (!match || !sessionKey) return null;
  const [id, revision, expiresAt] = match.slice(1, 4).map(Number);
  if (id !== orderId || expiresAt <= now || expiresAt > now + EDIT_APPROVAL_SECONDS * 1000) return null;
  const mac = signManager(`edit.${payload(id, revision, expiresAt)}.${sessionKey}`);
  return mac && safeEqual(match[4], mac) ? revision : null;
}

export function editApprovalFromRequest(request: Request, orderId: number): number | null {
  return verifyEditApproval(cookieFromRequest(request, EDIT_APPROVAL_COOKIE), kitchenSessionKey(request), orderId);
}

/** The same, for a server component. */
export async function editApprovalFromCookies(orderId: number): Promise<number | null> {
  const store = await cookies();
  return verifyEditApproval(store.get(EDIT_APPROVAL_COOKIE)?.value, await kitchenSessionKeyFromCookies(), orderId);
}

/** Set-Cookie for an approval; null removes it (the edit was abandoned). */
export function editApprovalCookieHeader(token: string | null): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${EDIT_APPROVAL_COOKIE}=${token ?? ""}; Path=/; Max-Age=${token ? EDIT_APPROVAL_SECONDS : 0}; HttpOnly; SameSite=Strict${secure}`;
}

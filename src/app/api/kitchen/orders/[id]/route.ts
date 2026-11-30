import { z } from "zod";
import { publicTenant } from "@/config/tenant.server";
import { hasKitchenSessionFromRequest, kitchenSessionKey } from "@/lib/auth/kitchenSession";
import {
  CANCEL_PIN_ACTOR,
  refuseManagerPin,
} from "@/lib/auth/managerPin";
import { editApprovalCookieHeader, mintEditApproval } from "@/lib/auth/editApproval";
import {
  cancelOrder,
  getOrderById,
  requestReprint,
  updateStatus,
  undoDone,
} from "@/lib/orders/repository";
import { notifyOrderReady } from "@/lib/notify/orderReady";
import { previewOrderingBlocked } from "@/lib/http/deployHost";
import { STATIONS } from "@/config/stations";

/**
 * POST /api/kitchen/orders/[id] — the board's actions: 接單 / 完成 / 重印.
 *
 * Every action re-checks the session server-side. The client never decides
 * what it is allowed to do; it only asks.
 *
 * Refused on a preview host before anything else: 重印 queues a real ticket on
 * the production printer, and 完成 / notify can text a real customer.
 */
export const runtime = "nodejs";

const BodySchema = z.strictObject({
  action: z.enum(["accept", "complete", "cancel", "reprint", "notify", "undo", "authorize_edit", "end_edit"]),
  /** Why, for a cancel. Stored on staff_note; never printed. */
  note: z.string().max(500).optional(),
  /** For a cancel or authorize_edit: the manager PIN (CANCEL_PIN). Checked here, never echoed. */
  pin: z.string().max(16).optional(),
  /**
   * For a reprint: which printer. Omitted = the station it is already on,
   * which is what the picker preselects.
   */
  station: z.enum(STATIONS).optional(),
  /** 改單: reprint this stored change ticket rather than the full ticket. */
  changeTicketId: z.string().uuid().optional(),
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const blocked = previewOrderingBlocked(request);
  if (blocked) return blocked;

  if (!hasKitchenSessionFromRequest(request)) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const orderId = Number.parseInt(id, 10);
  if (!Number.isFinite(orderId)) {
    return Response.json({ ok: false, error: "bad order id" }, { status: 400 });
  }

  let body: z.infer<typeof BodySchema>;
  try {
    body = BodySchema.parse(await request.json());
  } catch {
    return Response.json({ ok: false, error: "bad request" }, { status: 400 });
  }

  const tenant = publicTenant();

  // Scoped by tenant, so one restaurant's board can never touch another's
  // orders even with a guessed id.
  const order = await getOrderById(tenant.tenantId, orderId);
  if (!order) {
    return Response.json({ ok: false, error: "not found" }, { status: 404 });
  }

  if (body.action === "undo") {
    const restored = await undoDone(tenant.tenantId, orderId);
    return restored
      ? Response.json({ ok: true, order: restored })
      : Response.json({ ok: false, error: "This order can no longer be undone." }, { status: 409 });
  }

  // 重印 — ask for one more copy. We do NOT push to the printer: CloudPRNT is
  // pull-based, so a reprint records a manual_reprint request (with the
  // station picked) and the next poll of that printer collects it. The order's
  // status is not touched, so it stays where it is on the board. The actor is
  // "kitchen": the board is a single shared session with no per-person
  // identity (see kitchenSession.ts).
  if (body.action === "reprint") {
    const requeued = await requestReprint(
      tenant.tenantId,
      orderId,
      "kitchen",
      body.station,
      body.changeTicketId ?? null,
    );
    // requestReprint refuses a CANCELLED order (never offered again) and an
    // order the printer is printing right now (one live delivery at a time).
    if (!requeued) {
      const now = await getOrderById(tenant.tenantId, orderId);
      if (now?.status === "CANCELLED") {
        return Response.json(
          { ok: false, code: "cancelled", error: "A cancelled order cannot be reprinted." },
          { status: 409 },
        );
      }
      return Response.json(
        {
          ok: false,
          code: "printing",
          error: "The printer is printing this ticket now. Wait a minute, then reprint if it does not come out.",
        },
        { status: 409 },
      );
    }
    return Response.json({
      ok: true,
      order: requeued,
      notice: "Sent to the printer. It prints within a few seconds.",
    });
  }

  // Manual "text the customer it's ready" without advancing the order.
  if (body.action === "notify") {
    const result = await notifyOrderReady(order);
    return Response.json(
      result.sent
        ? { ok: true, order, notice: "Customer notified." }
        : { ok: false, error: result.error ?? "Could not send the text." },
    );
  }

  // 取消: CANCELLED, with the reason on staff_note, and the print pointer
  // cleared so nothing reads as in flight. Never re-offered to the printer.
  //
  // MANAGER PIN. Staff take and print orders on the board password
  // alone; cancelling one (or editing it, below) needs MANAGER_PIN as well, checked HERE (the client
  // never learns it). No PIN: 401. Wrong: 403, and counted per tablet
  // session on the counter the History unlock shares; 5 wrong in 10
  // minutes: 429 for 60 seconds (lib/auth/managerPin).
  // Undo of a cancel is the "undo" action above and needs no PIN.
  if (body.action === "cancel") {
    const refused = await refuseManagerPin(tenant.tenantId, kitchenSessionKey(request) ?? "unknown", body.pin, "cancel");
    if (refused) return refused;
    const cancelled = await cancelOrder(tenant.tenantId, orderId, body.note ?? null, CANCEL_PIN_ACTOR);
    return Response.json({ ok: true, order: cancelled ?? order });
  }

  // 改單: the manager PIN opens ONE edit of this order (lib/auth/editApproval).
  // Nothing is written here; the edit route refuses a save without this cookie.
  if (body.action === "authorize_edit") {
    const sessionKey = kitchenSessionKey(request);
    const refused = await refuseManagerPin(tenant.tenantId, sessionKey ?? "unknown", body.pin, "edit");
    if (refused) return refused;
    const approval = mintEditApproval(sessionKey, orderId, order.revision);
    if (!approval) {
      return Response.json(
        { ok: false, code: "unavailable", error: "Editing cannot be approved (OTP_SIGNING_SECRET is not set)." },
        { status: 503 },
      );
    }
    return Response.json(
      { ok: true },
      { headers: { "cache-control": "no-store", "set-cookie": editApprovalCookieHeader(approval) } },
    );
  }
  // 取消修改: the approval goes with the edit it was for.
  if (body.action === "end_edit") {
    return Response.json({ ok: true }, { headers: { "set-cookie": editApprovalCookieHeader(null) } });
  }

  const nextStatus = body.action === "accept" ? "ACCEPTED" : "COMPLETED";

  const updated = await updateStatus(tenant.tenantId, orderId, nextStatus);

  // Courtesy text when the food is ready. Fire and forget: an SMS that does
  // not send must never make the kitchen think 完成 failed.
  //
  // WEB ORDERS ONLY. A web customer agreed to texts when they verified their
  // number on the site; a phone or walk-in customer gave a number to a person
  // and saw no such notice. Owner confirmed: do not text phone or walk-in
  // customers.
  // TODO(consent): if the POS ever gets an "ok to text?" checkbox, gate on that
  // stored consent here, not on the channel. Not built.
  if (updated && body.action === "complete" && updated.channel === "web") {
    void notifyOrderReady(updated).catch(() => {
      /* already logged inside */
    });
  }

  return Response.json({ ok: true, order: updated });
}

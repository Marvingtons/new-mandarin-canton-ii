import { publicTenant } from "@/config/tenant.server";
import { hasKitchenSessionFromRequest } from "@/lib/auth/kitchenSession";
import { requireManager, withRenewal } from "@/lib/auth/managerUnlock";
import { isOrdersDbConfigured } from "@/lib/db/postgres";
import { listOrderRevisions } from "@/lib/orders/repository";

/**
 * GET /api/kitchen/orders/[id]/revisions: 改單 edit history for one order.
 * Each saved edit newest first (time, actor, its diff, total before and
 * after), the order as placed, and its change tickets. Read by the History
 * card's 修改紀錄 panel when it is opened.
 *
 * MANAGER ONLY (lib/auth/managerUnlock.ts): the full view is History, so it
 * needs a live History unlock, else 401 `manager_locked`.
 *
 * `?view=reprint` is the one exception, and all it carries is the list of
 * change tickets (id, revision, printed / failed): the board's 重印 dialog
 * offers "print change 2 again" from it, and the board is not History. No
 * diff, no prices, no earlier version of the order.
 */
export const runtime = "nodejs";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  if (!hasKitchenSessionFromRequest(request)) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  if (!isOrdersDbConfigured()) {
    return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
  }
  const { id } = await params;
  const orderId = Number.parseInt(id, 10);
  if (!Number.isFinite(orderId)) {
    return Response.json({ ok: false, error: "bad order id" }, { status: 400 });
  }
  const reprintOnly = new URL(request.url).searchParams.get("view") === "reprint";
  const manager = reprintOnly ? null : requireManager(request);
  if (manager?.denied) return manager.denied;
  const view = await listOrderRevisions(publicTenant().tenantId, orderId);
  if (!view) return Response.json({ ok: false, error: "not found" }, { status: 404 });
  if (reprintOnly) {
    return Response.json(
      {
        ok: true,
        changeTickets: view.changeTickets.map((t) => ({
          id: t.id,
          toRevision: t.toRevision,
          printedAt: t.printedAt,
          failedAt: t.failedAt,
        })),
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
  return withRenewal(
    Response.json({ ok: true, ...view }, { headers: { "cache-control": "no-store" } }),
    manager!.renew!,
  );
}

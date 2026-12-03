"use client";

import { formatPickupTime } from "@/lib/orders/businessDate";
import type { Order } from "@/lib/orders/types";
import Icon from "@/components/kitchen/Icon";
import { useKT } from "@/components/kitchen/KitchenI18n";
import type { KitchenKey } from "@/lib/kitchen/i18n";
import ui from "@/components/kitchen/ui/ui.module.css";

/** Actors the cancel record knows by name (orders.cancelled_by). */
const ACTOR_KEYS: Record<string, KitchenKey> = {
  "manager-pin": "history.cancelActor.manager-pin",
};

/**
 * 已取消 Cancelled: the chip that stands in a cancelled order's status slot in
 * History. Never struck through itself: the order's content is, the label
 * saying why is not.
 */
export function CancelledChip() {
  const t = useKT();
  return (
    <span data-cancelled-chip className={`${ui.pill} bg-staff-sunken text-staff-ink`}>
      <Icon name="x" size={16} />
      {t("history.cancelledChip")}
    </span>
  );
}

/**
 * Who cancelled a History order and when: 取消 · 8:41 PM · 主管密碼 manager PIN,
 * then the reason typed in the cancel dialog, when one was. Read from the
 * order's own cancel record (migrations 019 and 021); an order cancelled
 * before 021 has no time, one before 019 no actor, and says so plainly.
 */
export default function CancelRecord({
  order,
  timezone,
  className = "",
}: {
  order: Pick<Order, "cancelledBy" | "cancelledAt" | "cancelReason">;
  timezone: string;
  className?: string;
}) {
  const t = useKT();
  const known = order.cancelledBy ? ACTOR_KEYS[order.cancelledBy] : undefined;
  const actor = known ? t(known) : (order.cancelledBy ?? t("history.cancelActor.unknown"));
  return (
    <span
      data-cancel-record
      data-cancelled-by={order.cancelledBy ?? ""}
      className={`flex flex-col gap-0.5 text-staff-caption text-staff-soft ${className}`}
    >
      <span className="font-semibold">
        {order.cancelledAt
          ? t("history.cancelMeta", { time: formatPickupTime(order.cancelledAt, timezone), actor })
          : t("history.cancelMetaNoTime", { actor })}
      </span>
      {order.cancelReason && (
        <span data-cancel-reason className="whitespace-pre-line">
          {t("history.cancelReason", { reason: order.cancelReason })}
        </span>
      )}
    </span>
  );
}

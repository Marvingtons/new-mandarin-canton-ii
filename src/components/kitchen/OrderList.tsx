"use client";

import { useCallback, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import type { Station } from "@/config/stations";
import type { Order } from "@/lib/orders/types";
import { useKT } from "@/components/kitchen/KitchenI18n";
import { useKitchenLive } from "@/components/kitchen/KitchenLive";
import OrderCard, { type CardRequest } from "@/components/kitchen/OrderCard";
import ReprintDialog from "@/components/kitchen/ReprintDialog";
import EditPinPrompt from "@/components/kitchen/EditPinPrompt";
import CancelPinDialog from "@/components/kitchen/CancelPinDialog";
import { OrderCardSkeleton } from "@/components/kitchen/ui/Skeleton";
import { useShortcuts } from "@/components/kitchen/ui/shortcuts";

/**
 * A grid of OrderCards, and the one place an action on an order is carried
 * out: the live act (optimistic, with rollback), the reprint station
 * picker, and the confirm step for the destructive action (cancel). The
 * board and history both render this, so an
 * action behaves the same whichever screen, and whichever station.
 *
 * Keyboard (board only): J/K or the arrows move the selection, A accept,
 * C complete, P reprint, E edit (改單, opens the POS on the order), X cancel. A selected card is ringed in lacquer.
 */

type Pending = { kind: "reprint" | "cancel" | "edit"; order: Order } | null;

export default function OrderList({
  orders,
  timezone,
  variant,
  loading = false,
  keyboard = false,
  waitingStations,
  onActed,
}: {
  orders: Order[];
  timezone: string;
  variant: "board" | "history" | "compact";
  loading?: boolean;
  keyboard?: boolean;
  /** Stations whose printer is withholding or cannot collect tickets. */
  waitingStations?: ReadonlySet<Station>;
  /** After any action succeeds: history refetches its page. */
  onActed?: () => void;
}) {
  const t = useKT();
  const { act, freshIds, pendingIds } = useKitchenLive();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [dialog, setDialog] = useState<Pending>(null);
  const [cancelNote, setCancelNote] = useState("");
  const router = useRouter();
  const pathname = usePathname();
  /** The board's own path: this list is on `<board>` or `<board>/history`. */
  const boardPath = pathname.replace(/\/history\/?$/, "").replace(/\/$/, "");

  const done = useCallback(
    (ok: boolean) => {
      if (ok) onActed?.();
    },
    [onActed],
  );

  const request = useCallback(
    (order: Order, kind: CardRequest) => {
      setSelectedId(order.id);
      if (kind === "accept" || kind === "complete" || kind === "undo") {
        void act(order, kind).then(done);
        return;
      }
      // 改單: the manager PIN, then the POS preloaded with this order.
      if (kind === "edit") {
        if (order.status === "CANCELLED") return;
        setDialog({ kind, order });
        return;
      }
      if (kind === "reprint" && order.status === "CANCELLED") return;
      if (kind === "cancel" && (order.status === "CANCELLED" || order.status === "COMPLETED")) return;
      setCancelNote("");
      setDialog({ kind, order });
    },
    [act, done],
  );

  /* ---- keyboard ---- */
  const selected = orders.find((o) => o.id === selectedId) ?? null;
  const move = (delta: number) => {
    if (orders.length === 0) return;
    const index = selected ? orders.indexOf(selected) : -1;
    const next = orders[Math.max(0, Math.min(orders.length - 1, index + delta))];
    setSelectedId(next.id);
    const el = document.querySelector<HTMLElement>(`[data-order-id="${next.id}"]`);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
  const onSelected = (kind: CardRequest) => () => {
    if (!selected || pendingIds.has(selected.id)) return;
    const finished = selected.status === "COMPLETED" || selected.status === "CANCELLED";
    if ((kind === "accept" && (finished || selected.status === "ACCEPTED")) || (kind === "complete" && finished)) return;
    request(selected, kind);
  };
  useShortcuts(
    {
      j: () => move(1),
      k: () => move(-1),
      ArrowDown: () => move(1),
      ArrowUp: () => move(-1),
      a: onSelected("accept"),
      c: onSelected("complete"),
      p: onSelected("reprint"),
      e: onSelected("edit"),
      x: onSelected("cancel"),
    },
    keyboard,
  );

  if (loading) {
    return (
      <div aria-busy="true" aria-label={t("common.loading")} className="grid items-start gap-4 lg:grid-cols-2 2xl:grid-cols-3">
        <OrderCardSkeleton />
        <OrderCardSkeleton />
        <OrderCardSkeleton />
      </div>
    );
  }

  return (
    <>
      <div className="grid items-start gap-4 lg:grid-cols-2 2xl:grid-cols-3">
        {orders.map((order) => (
          <OrderCard
            key={order.id}
            order={order}
            timezone={timezone}
            variant={variant}
            fresh={freshIds.has(order.id)}
            selected={keyboard && order.id === selectedId}
            pending={pendingIds.has(order.id)}
            waitingForPrinter={waitingStations?.has(order.station) === true}
            onRequest={request}
            onSelect={setSelectedId}
          />
        ))}
      </div>

      {dialog?.kind === "reprint" && (
        <ReprintDialog
          order={dialog.order}
          onClose={() => setDialog(null)}
          onReprint={(station, changeTicketId) => {
            const order = dialog.order;
            setDialog(null);
            void act(order, "reprint", { station, changeTicketId }).then(done);
          }}
        />
      )}

      {dialog?.kind === "edit" && (
        <EditPinPrompt
          order={dialog.order}
          onClose={() => setDialog(null)}
          onApproved={() => {
            setDialog(null);
            router.push(`${boardPath}/pos?edit=${dialog.order.id}`);
          }}
        />
      )}

      {dialog?.kind === "cancel" && (
        <CancelPinDialog
          order={dialog.order}
          note={cancelNote}
          onNoteChange={setCancelNote}
          onClose={() => setDialog(null)}
          onCancelled={() => {
            setDialog(null);
            done(true);
          }}
        />
      )}
    </>
  );
}

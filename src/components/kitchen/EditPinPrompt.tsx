"use client";

import { useRouter } from "next/navigation";
import { useKT } from "@/components/kitchen/KitchenI18n";
import { ManagerPinPrompt } from "@/components/kitchen/ManagerLock";
import { postPin } from "@/components/kitchen/postPin";

interface EditTarget {
  id: number;
  orderNumber: string;
}

/**
 * 改單 needs the manager PIN: History's prompt, asking for one edit of one
 * order. The server checks the PIN and answers with an httpOnly approval
 * (lib/auth/editApproval.ts); nothing about it is kept in the page.
 */
export default function EditPinPrompt({
  order,
  onApproved,
  onClose,
}: {
  order: EditTarget;
  onApproved: () => void;
  onClose: () => void;
}) {
  const t = useKT();
  return (
    <ManagerPinPrompt
      title={t("edit.pinTitle")}
      hint={t("edit.pinHint", { number: order.orderNumber })}
      submit={(pin) => postPin(`/api/kitchen/orders/${order.id}`, { action: "authorize_edit", pin })}
      onUnlocked={onApproved}
      onClose={onClose}
    />
  );
}

/** The POS page for an order nobody has approved editing (a typed ?edit= or a reload after a conflict). */
export function EditPinGate({ order }: { order: EditTarget }) {
  const router = useRouter();
  return (
    <EditPinPrompt
      order={order}
      onApproved={() => router.refresh()}
      onClose={() => router.push(window.location.pathname.replace(/\/pos\/?$/, "") || "/")}
    />
  );
}

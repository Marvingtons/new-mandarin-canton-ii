"use client";

import { useState } from "react";
import { OTHER_STATION, STATIONS, type Station } from "@/config/stations";
import { useKitchenLive } from "@/components/kitchen/KitchenLive";
import type { Order } from "@/lib/orders/types";
import Icon from "@/components/kitchen/Icon";
import { useKT } from "@/components/kitchen/KitchenI18n";
import Button from "@/components/kitchen/ui/Button";
import { Dialog } from "@/components/kitchen/ui/Dialog";
import Segmented from "@/components/kitchen/ui/Segmented";
import ui from "@/components/kitchen/ui/ui.module.css";

/**
 * 重印, with the printer chosen. The printer that printed it is preselected
 * when it can print; when it is out of paper, open or offline and the other
 * one is fine, the other is preselected and the dialog says why
 * (docs/printer-pool.md section 4).
 * so the everyday reprint is still one tap on "Reprint"; picking the other
 * printer is how staff route around one that is out of paper.
 *
 * An edited order reprints as it is now: the ticket is always the current
 * contents, unmarked (docs/edit-order.md).
 */
export default function ReprintDialog({
  order,
  onReprint,
  onClose,
}: {
  order: Pick<Order, "orderNumber" | "station">;
  onReprint: (station: Station) => void;
  onClose: () => void;
}) {
  const t = useKT();
  const { printers } = useKitchenLive();
  const down = (s: Station) => {
    const p = printers.find((x) => x.station === s);
    return !!p && (p.blocked || p.health === "offline");
  };
  const switched = down(order.station) && !down(OTHER_STATION[order.station]);
  const [station, setStation] = useState<Station>(switched ? OTHER_STATION[order.station] : order.station);

  return (
    <Dialog title={t("reprint.title", { number: order.orderNumber })} onClose={onClose}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          onReprint(station);
        }}
      >
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-staff-body font-semibold">{t("reprint.which")}</legend>
          <Segmented
            label={t("reprint.which")}
            value={station}
            onChange={setStation}
            options={STATIONS.map((s) => ({
              value: s,
              label: (
                <>
                  <Icon name={s === "online" ? "globe" : "store"} size={20} />
                  {t("station.printer", { station: t(`station.${s}`) })}
                  {s === order.station && <span className={ui.count}>{t("reprint.current")}</span>}
                </>
              ),
            }))}
          />
          {switched && (
            <p role="note" className="text-staff-caption text-staff-soft" data-reprint-switched>
              {t("reprint.switched", { station: t(`station.${order.station}`) })}
            </p>
          )}
        </fieldset>
        <div className={ui.dialogActions}>
          <Button variant="secondary" onClick={onClose}>
            {t("confirm.keep")}
          </Button>
          <Button type="submit" variant="primary" icon="printer">
            {t("reprint.send")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

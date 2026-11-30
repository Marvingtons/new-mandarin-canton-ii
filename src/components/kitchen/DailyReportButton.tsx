"use client";

import { useState } from "react";
import { useKT } from "@/components/kitchen/KitchenI18n";
import DailyReportSheet from "@/components/kitchen/DailyReportSheet";
import Button from "@/components/kitchen/ui/Button";

/**
 * 日結 Daily Report: the button and its sheet. On the History screen, and on
 * its locked keypad screen too: the day's report is not History (it has its
 * own routes and never needs the manager PIN), so closing up does not wait
 * for a manager.
 */
export default function DailyReportButton() {
  const t = useKT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" icon="receipt" onClick={() => setOpen(true)} data-testid="day-report-open">
        {t("report.button")}
      </Button>
      {open && <DailyReportSheet onClose={() => setOpen(false)} />}
    </>
  );
}

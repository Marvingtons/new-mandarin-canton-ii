"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useKT } from "@/components/kitchen/KitchenI18n";
import PinPad from "@/components/kitchen/PinPad";
import Button from "@/components/kitchen/ui/Button";
import { Dialog } from "@/components/kitchen/ui/Dialog";
import Icon from "@/components/kitchen/Icon";
import ui from "@/components/kitchen/ui/ui.module.css";

/**
 * 歷史 HISTORY LOCK on the tablet.
 *
 * The server is the gate: the History APIs answer 401 without the signed
 * httpOnly unlock cookie (lib/auth/managerUnlock.ts). This is the tablet's
 * side of it: whether to show the lock glyph on the tab, the PIN keypad when
 * someone opens History, and the 10-minute INACTIVITY timer that re-locks.
 *
 *   until     epoch ms the unlock runs to, or null when locked. Seeded by the
 *             server on first paint, so the tab never flashes the wrong state.
 *   touch()   a History request succeeded: the server slid the cookie 10
 *             minutes, so slide `until` the same.
 *   ping()    a tap on the History screen: ask the server to slide it (at most
 *             once a minute), so reading counts as activity, not only loading.
 *   lock()    the timer ran out or an API said `manager_locked`: forget it
 *             here and tell the server to drop the cookie too.
 *
 * The board, the POS and 日結 never read this; cancel keeps asking for the PIN
 * every time, as built.
 */

/** Mirrors MANAGER_UNLOCK_SECONDS on the server. */
export const MANAGER_UNLOCK_MS = 10 * 60 * 1000;
/** CANCEL_PIN / MANAGER_PIN is 4 to 8 digits. */
const PIN_MIN_DIGITS = 4;

export type UnlockResult =
  | { ok: true }
  | { ok: false; reason: "wrong" | "cooldown" | "unconfigured" | "error"; retryAfterSeconds: number };

/** Send a PIN to a route that checks it (History, 改單) and read the answer. */
export async function postPin(url: string, payload: Record<string, unknown>): Promise<UnlockResult> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await res.json()) as { ok: boolean; code?: string; retryAfterSeconds?: number };
    if (res.ok && body.ok) return { ok: true };
    const retryAfterSeconds = body.retryAfterSeconds ?? 0;
    if (body.code === "pin_wrong") return { ok: false, reason: "wrong", retryAfterSeconds };
    if (body.code === "pin_cooldown") return { ok: false, reason: "cooldown", retryAfterSeconds };
    if (body.code === "pin_unconfigured") return { ok: false, reason: "unconfigured", retryAfterSeconds: 0 };
    return { ok: false, reason: "error", retryAfterSeconds: 0 };
  } catch {
    return { ok: false, reason: "error", retryAfterSeconds: 0 };
  }
}

interface ManagerLockValue {
  unlocked: boolean;
  until: number | null;
  unlock: (pin: string) => Promise<UnlockResult>;
  lock: () => void;
  touch: () => void;
  ping: () => void;
}

const ManagerLockContext = createContext<ManagerLockValue | null>(null);

export function useManagerLock(): ManagerLockValue {
  const value = useContext(ManagerLockContext);
  if (!value) throw new Error("useManagerLock outside ManagerLockProvider");
  return value;
}

export function ManagerLockProvider({
  initialRemainingMs,
  children,
}: {
  initialRemainingMs: number | null;
  children: React.ReactNode;
}) {
  const [until, setUntil] = useState<number | null>(() =>
    initialRemainingMs === null ? null : Date.now() + initialRemainingMs,
  );
  const lastPing = useRef(0);

  const lock = useCallback(() => {
    setUntil(null);
    void fetch("/api/kitchen/manager", { method: "DELETE" }).catch(() => {});
  }, []);

  // The inactivity timer, on the tablet's clock. The server refuses an
  // expired cookie on its own; this is what makes the screen agree.
  useEffect(() => {
    if (until === null) return;
    const check = () => {
      if (Date.now() >= until) lock();
    };
    const id = window.setInterval(check, 1000);
    return () => window.clearInterval(id);
  }, [until, lock]);

  const unlock = useCallback(async (pin: string): Promise<UnlockResult> => {
    const result = await postPin("/api/kitchen/manager", { pin });
    if (result.ok) setUntil(Date.now() + MANAGER_UNLOCK_MS);
    return result;
  }, []);

  const touch = useCallback(() => {
    setUntil((u) => (u === null ? u : Date.now() + MANAGER_UNLOCK_MS));
  }, []);

  const ping = useCallback(() => {
    if (until === null || Date.now() - lastPing.current < 60_000) return;
    lastPing.current = Date.now();
    void fetch("/api/kitchen/manager", { cache: "no-store" })
      .then((res) => res.json())
      .then((body: { unlocked?: boolean }) => {
        if (body.unlocked) setUntil(Date.now() + MANAGER_UNLOCK_MS);
        else setUntil(null);
      })
      .catch(() => {});
  }, [until]);

  const value = useMemo(
    () => ({ unlocked: until !== null, until, unlock, lock, touch, ping }),
    [until, unlock, lock, touch, ping],
  );
  return <ManagerLockContext.Provider value={value}>{children}</ManagerLockContext.Provider>;
}

/**
 * The keypad: the same PinPad as 取消 Cancel, the same wrong / cooldown /
 * unconfigured lines. `inline` draws it in the page (History while locked);
 * otherwise it is a dialog (tapping the locked tab).
 */
export function ManagerPinPrompt({
  onUnlocked,
  onClose,
  inline = false,
  title,
  hint,
  submit: submitPin,
}: {
  onUnlocked: () => void;
  onClose?: () => void;
  inline?: boolean;
  /** 改單 asks with its own words and its own route (EditPinPrompt). Default: History. */
  title?: string;
  hint?: string;
  submit?: (pin: string) => Promise<UnlockResult>;
}) {
  const t = useKT();
  const { unlock } = useManagerLock();
  const [pin, setPin] = useState("");
  const [shake, setShake] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"wrong" | "unconfigured" | "error" | null>(null);
  const [lockedUntil, setLockedUntil] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState(0);

  useEffect(() => {
    if (lockedUntil === 0) return;
    const tick = () => {
      const left = Math.max(0, Math.ceil((lockedUntil - Date.now()) / 1000));
      setSecondsLeft(left);
      if (left === 0) setLockedUntil(0);
    };
    tick();
    const id = window.setInterval(tick, 500);
    return () => window.clearInterval(id);
  }, [lockedUntil]);

  const cooling = secondsLeft > 0;
  const canSubmit = pin.length >= PIN_MIN_DIGITS && !busy && !cooling && error !== "unconfigured";

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    const result = await (submitPin ?? unlock)(pin);
    setBusy(false);
    if (result.ok) {
      onUnlocked();
      return;
    }
    setPin("");
    if (result.reason === "wrong") {
      setError(result.reason);
      setShake((n) => n + 1);
      if (result.retryAfterSeconds > 0) setLockedUntil(Date.now() + result.retryAfterSeconds * 1000);
    } else if (result.reason === "cooldown") {
      setError(null);
      setLockedUntil(Date.now() + result.retryAfterSeconds * 1000);
    } else {
      setError(result.reason);
    }
  };

  const body = (
    <div className="flex flex-col gap-2" data-manager-pin>
      <p className="text-staff-body text-staff-soft">{hint ?? t("manager.hint")}</p>
      <PinPad
        pin={pin}
        onChange={(next) => {
          setPin(next);
          if (error === "wrong") setError(null);
        }}
        onSubmit={() => void submit()}
        shake={shake}
        disabled={busy || cooling || error === "unconfigured"}
        label={t("cancel.pinLabel")}
      />
      <p
        role="status"
        aria-live="polite"
        data-pin-error={cooling ? "cooldown" : (error ?? "")}
        className="min-h-6 text-staff-body font-semibold text-staff-brand"
      >
        {cooling
          ? t("cancel.pinCooldown", { s: secondsLeft })
          : error === "wrong"
            ? t("cancel.pinWrong")
            : error === "unconfigured"
              ? t("manager.unconfigured")
              : error === "error"
                ? t("manager.error")
                : ""}
      </p>
      <div className={ui.dialogActions}>
        {onClose && (
          <Button variant="secondary" onClick={onClose}>
            {t("confirm.keep")}
          </Button>
        )}
        <Button variant="primary" data-action="manager-unlock" disabled={!canSubmit} busy={busy} onClick={() => void submit()}>
          {t("manager.unlock")}
        </Button>
      </div>
    </div>
  );

  if (inline) {
    return (
      <section
        data-history-locked
        aria-labelledby="history-locked-title"
        className="mx-auto mt-8 flex w-full max-w-md flex-col gap-3 rounded-staff-card bg-staff-panel p-6 shadow-staff-card"
      >
        <h2 id="history-locked-title" className="flex items-center gap-2 text-staff-title font-bold">
          <Icon name="lock" size={22} />
          {t("manager.title")}
        </h2>
        {body}
      </section>
    );
  }
  return (
    <Dialog title={title ?? t("manager.title")} onClose={onClose ?? (() => {})}>
      {body}
    </Dialog>
  );
}

/**
 * History's page body: the keypad while locked, the screen once unlocked. A
 * tap anywhere on the unlocked screen counts as activity (ping, throttled).
 * `locked` keeps what is not History (the 日結 button) usable while locked.
 */
export function ManagerGate({
  locked,
  children,
}: {
  /** What stays usable while locked (日結), shown above the keypad. */
  locked?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { unlocked, ping } = useManagerLock();
  if (!unlocked) {
    return (
      <main className="mx-auto w-full max-w-[1600px] px-4 pt-5 pb-16 sm:px-6">
        {locked && <div className="flex flex-wrap justify-end gap-2">{locked}</div>}
        <ManagerPinPrompt inline onUnlocked={() => {}} />
      </main>
    );
  }
  return (
    <div onPointerDown={ping} onKeyDown={ping}>
      {children}
    </div>
  );
}

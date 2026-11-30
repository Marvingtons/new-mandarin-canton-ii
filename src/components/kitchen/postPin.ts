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

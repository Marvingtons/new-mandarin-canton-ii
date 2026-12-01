export type UnlockResult =
  | { ok: true }
  | { ok: false; reason: "wrong" | "cooldown" | "unconfigured" | "error"; retryAfterSeconds: number };

interface Refusal {
  code?: string;
  retryAfterSeconds?: number;
}

function refusal({ code, retryAfterSeconds = 0 }: Refusal): UnlockResult {
  if (code === "pin_wrong") return { ok: false, reason: "wrong", retryAfterSeconds };
  if (code === "pin_cooldown") return { ok: false, reason: "cooldown", retryAfterSeconds };
  return { ok: false, reason: code === "pin_unconfigured" ? "unconfigured" : "error", retryAfterSeconds: 0 };
}

/** Send a PIN to a route that checks it (History, 改單) and read the answer. */
export async function postPin(url: string, payload: Record<string, unknown>): Promise<UnlockResult> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return refusal((await res.json()) as Refusal);
    // A 200 that is not the route's own answer (a Wi-Fi login page) is not a right PIN.
    const answer = (await res.json()) as { ok?: boolean };
    return answer.ok === true ? { ok: true } : refusal({});
  } catch {
    return refusal({});
  }
}

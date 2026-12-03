import { env } from "cloudflare:workers";
import type { AstroCookies } from "astro";

export const REF_COOKIE = "ref";

const refParams = () =>
  (env.REF_PARAMS || "ref").split(",").map((s) => s.trim()).filter(Boolean);

/** Reads ?ref= (or any configured param) from a URL. */
export function refFromUrl(url: URL): { param: string; code: string } | null {
  for (const param of refParams()) {
    const code = url.searchParams.get(param)?.trim();
    if (code) return { param, code: code.slice(0, 100) };
  }
  return null;
}

/**
 * Stores the referral code in a cookie. Returns true if the cookie changed.
 * "first" attribution keeps an existing code; "last" overwrites it.
 */
export function storeRefCookie(cookies: AstroCookies, code: string, secure: boolean): boolean {
  const existing = cookies.get(REF_COOKIE)?.value;
  if (existing && (env.REF_ATTRIBUTION === "first" || existing === code)) return false;
  const days = Number(env.REF_COOKIE_DAYS || 30);
  cookies.set(REF_COOKIE, code, {
    path: "/",
    sameSite: "lax",
    secure,
    httpOnly: false, // readable by client-side affiliate scripts too
    maxAge: days * 86400,
  });
  return true;
}

export const getRefCookie = (cookies: AstroCookies) => cookies.get(REF_COOKIE)?.value ?? null;

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type EventType =
  | "referral.click"
  | "user.signup"
  | "order.completed"
  | "order.refunded"
  | "order.disputed"
  | "payment.failed"
  | "subscription.canceled"
  | "subscription.ended"
  | "webhook.test";

/**
 * Records an event in D1 and POSTs it to AFFILIATE_WEBHOOK_URL (if set).
 * Delivery runs in the background via waitUntil so it never slows down the page.
 */
export async function emitEvent(
  type: EventType,
  ref: string | null,
  data: Record<string, unknown>,
  ctx?: { waitUntil(p: Promise<unknown>): void },
) {
  const id = `evt_${crypto.randomUUID().replace(/-/g, "")}`;
  const payload = { id, type, created: new Date().toISOString(), ref, data };
  const body = JSON.stringify(payload);
  const url = env.AFFILIATE_WEBHOOK_URL;

  await env.DB.prepare(
    "INSERT INTO events (id, type, ref_code, payload, delivery_status) VALUES (?, ?, ?, ?, ?)",
  ).bind(id, type, ref, body, url ? "pending" : "skipped").run();

  if (!url) return payload;

  const deliver = (async () => {
    let status = "failed";
    let info = "";
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-event-id": id,
        "x-event-type": type,
      };
      if (env.AFFILIATE_WEBHOOK_SECRET) {
        headers["x-signature"] = `sha256=${await hmacHex(env.AFFILIATE_WEBHOOK_SECRET, body)}`;
      }
      const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) });
      status = res.ok ? "ok" : "failed";
      info = `HTTP ${res.status} ${(await res.text()).slice(0, 300)}`;
    } catch (err) {
      info = String(err).slice(0, 300);
    }
    await env.DB.prepare("UPDATE events SET delivery_status = ?, delivery_info = ? WHERE id = ?")
      .bind(status, info, id).run();
  })();

  if (ctx) ctx.waitUntil(deliver);
  else await deliver;
  return payload;
}

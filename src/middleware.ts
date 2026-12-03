import { defineMiddleware } from "astro:middleware";
import { getSessionUser } from "./lib/auth";
import { accessTier, getSubscription } from "./lib/ledger";
import { emitEvent, getRefCookie, refFromUrl, storeRefCookie } from "./lib/affiliate";
import { TIERS, isTier } from "./lib/plans";

export const onRequest = defineMiddleware(async (ctx, next) => {
  const { cookies, url, request, locals, redirect } = ctx;
  const secure = url.protocol === "https:";

  // 1. Referral capture: any page visited with ?ref=CODE (or another configured param).
  const incoming = request.method === "GET" ? refFromUrl(url) : null;
  if (incoming && storeRefCookie(cookies, incoming.code, secure)) {
    await emitEvent("referral.click", incoming.code, {
      param: incoming.param,
      landing_url: url.href,
      referrer: request.headers.get("referer"),
      user_agent: request.headers.get("user-agent"),
      ip: request.headers.get("cf-connecting-ip"),
      country: request.headers.get("cf-ipcountry"),
    }, locals.cfContext);
  }
  locals.ref = getRefCookie(cookies) ?? incoming?.code ?? null;

  // 2. Current user + membership.
  locals.user = await getSessionUser(cookies);
  locals.sub = locals.user ? await getSubscription(locals.user.id) : null;
  locals.tier = accessTier(locals.sub);

  // 3. Gate /members/*: must be logged in with an active plan of a high enough tier.
  if (url.pathname.startsWith("/members")) {
    if (!locals.user) return redirect(`/login?next=${encodeURIComponent(url.pathname)}`);
    if (!locals.tier) return redirect("/account?msg=" + encodeURIComponent("You need an active membership."));
    const wanted = url.pathname.split("/")[2];
    if (isTier(wanted) && TIERS[wanted].rank > TIERS[locals.tier].rank) {
      return redirect(`/checkout?tier=${wanted}&billing=${locals.sub!.billing}`);
    }
  }

  return next();
});

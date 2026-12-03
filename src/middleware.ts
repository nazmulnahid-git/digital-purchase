import { defineMiddleware } from "astro:middleware";
import { getSessionUser } from "./lib/auth";
import { accessTier, getSubscription } from "./lib/ledger";
import { TIERS, isTier } from "./lib/plans";

export const onRequest = defineMiddleware(async ({ cookies, url, locals, redirect }, next) => {
  // Current user + membership.
  locals.user = await getSessionUser(cookies);
  locals.sub = locals.user ? await getSubscription(locals.user.id) : null;
  locals.tier = accessTier(locals.sub);

  // Gate /members/*: must be logged in with an active plan of a high enough tier.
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

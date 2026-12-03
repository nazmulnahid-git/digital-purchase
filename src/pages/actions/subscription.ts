import type { APIRoute } from "astro";
import { gatewayFor, GatewayError } from "../../lib/gateways";

const back = (msg: string) => `/account?msg=${encodeURIComponent(msg)}`;

export const POST: APIRoute = async ({ request, locals, redirect, url }) => {
  const { user, sub } = locals;
  if (!user) return redirect("/login?next=/account");
  if (!sub) return redirect(back("You don't have a membership yet."));

  const gw = gatewayFor(sub);
  const op = String((await request.formData()).get("op"));
  try {
    switch (op) {
      case "cancel":
        await gw.setCancelAtPeriodEnd(user, sub, true);
        return redirect(back("Your plan will end at the end of the current period."));
      case "resume":
        await gw.setCancelAtPeriodEnd(user, sub, false);
        return redirect(back("Your plan was resumed."));
      case "advance":
        if (!gw.isTestMode() || !gw.advanceTime) return redirect(back("Time travel is only available in test mode."));
        return redirect(back(await gw.advanceTime(user, sub)));
      case "portal":
        if (!gw.portalUrl) return redirect(back("This payment provider has no billing portal."));
        return redirect(await gw.portalUrl(user, `${url.origin}/account`));
      default:
        return redirect("/account");
    }
  } catch (e) {
    if (e instanceof GatewayError) return redirect(back(e.message));
    throw e;
  }
};

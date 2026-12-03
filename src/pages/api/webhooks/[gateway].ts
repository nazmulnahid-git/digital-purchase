import type { APIRoute } from "astro";
import { createGateway, isGatewayId } from "../../../lib/gateways";

/** Gateway webhooks: POST /api/webhooks/stripe (later /paddle, /paypal, ...). */
export const POST: APIRoute = async ({ params, request }) => {
  if (!isGatewayId(params.gateway)) return new Response("Unknown gateway", { status: 404 });
  return createGateway(params.gateway).handleWebhook(request);
};

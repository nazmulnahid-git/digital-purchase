/**
 * Payment gateway factory.
 *
 * To add a gateway (e.g. Paddle):
 *   1. Implement PaymentGateway in src/lib/gateways/paddle.ts
 *   2. Add "paddle" to GatewayId in types.ts
 *   3. Register it below: `paddle: () => new PaddleGateway()`
 *   4. Point its webhooks at /api/webhooks/paddle
 * Set PAYMENT_GATEWAY=paddle to make it the default for new purchases. Existing
 * subscriptions keep using the gateway they were bought with (subscription.gateway).
 */
import { env } from "cloudflare:workers";
import { StripeGateway } from "./stripe";
import type { GatewayId, PaymentGateway } from "./types";

const factories: Record<GatewayId, () => PaymentGateway> = {
  stripe: () => new StripeGateway(),
};

const instances = new Map<string, PaymentGateway>();

export const isGatewayId = (id: unknown): id is GatewayId =>
  typeof id === "string" && Object.hasOwn(factories, id);

/** Returns the gateway instance for an id (cached per isolate). Throws for unknown ids. */
export function createGateway(id: string): PaymentGateway {
  if (!isGatewayId(id)) throw new Error(`Unknown payment gateway: ${id}`);
  let gw = instances.get(id);
  if (!gw) instances.set(id, (gw = factories[id]()));
  return gw;
}

/** Gateway used for new purchases. */
export const defaultGateway = () => createGateway(env.PAYMENT_GATEWAY || "stripe");

/** Gateway that owns an existing subscription/order. */
export const gatewayFor = (record: { gateway: string }) => createGateway(record.gateway);

export const listGateways = () => Object.keys(factories) as GatewayId[];

export { GatewayError } from "./types";
export type { PaymentGateway, Quote, GatewayId, CheckoutUi, ClientCheckout, StartResult } from "./types";

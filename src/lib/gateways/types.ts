import type { User } from "../auth";
import type { Order, PlanChange, Subscription } from "../ledger";

/** Add new ids here as gateways are implemented (paddle, paypal, razorpay, paystack, xendit, ...). */
export type GatewayId = "stripe";

/** A user-facing failure (shown on the page instead of a 500). */
export class GatewayError extends Error {}

export interface QuoteLine { label: string; amount_cents: number }

export interface Quote {
  lines: QuoteLine[];
  /** Net due now; negative = credited/refunded to the customer. */
  total_cents: number;
  currency: string;
  note?: string;
}

/**
 * How the payment form is presented. Gateways list the ones they support.
 * - hosted:   redirect to the gateway's own checkout page
 * - embedded: the gateway's full checkout page embedded in ours
 * - elements: our own layout built from the gateway's payment-field components
 * - inline:   the gateway's compact checkout form rendered inline in our page
 */
export type CheckoutUi = "hosted" | "embedded" | "elements" | "inline";

export interface CheckoutUiOption { id: CheckoutUi; label: string; description: string }

/** What the browser needs to render a non-hosted checkout. Rendered by the gateway's own component. */
export interface ClientCheckout {
  gateway: GatewayId;
  ui: Exclude<CheckoutUi, "hosted">;
  clientSecret: string;
  publishableKey: string;
  scriptUrl: string;
  amountLabel: string;
}

export type StartResult = { redirect: string } | { client: ClientCheckout };

export interface PaymentGateway {
  readonly id: GatewayId;
  readonly label: string;

  /** Checkout styles this gateway supports (first = default). */
  readonly checkoutUis: CheckoutUiOption[];

  /** Has the keys/secrets it needs. */
  isConfigured(): boolean;
  /** Sandbox / test mode (enables test-only tools like time travel). */
  isTestMode(): boolean;

  /** Price preview for the checkout page. Only called when change.allowed. */
  quote(user: User, change: PlanChange): Promise<Quote>;

  /**
   * Carry out a purchase or plan change (change.mode: checkout | in_place | replace | resume).
   * Returns either a URL to send the browser to (hosted checkout page, or our /thank-you page),
   * or a client-side checkout session to render on our page (embedded / elements / inline).
   * `ui` is ignored for changes that need no payment form (in-place changes, resume).
   * State changes are applied from webhooks, not here (except optimistic UI hints).
   */
  start(user: User, change: PlanChange, opts: { origin: string; ui: CheckoutUi; request: Request }): Promise<StartResult>;

  /** Cancel at period end (true) or undo that (false). Recurring plans only. */
  setCancelAtPeriodEnd(user: User, sub: Subscription, cancel: boolean): Promise<void>;

  /** Fully refund an order's payment at the gateway. The webhook records it in the ledger. */
  refund(order: Order): Promise<void>;

  /** Verify + process a gateway webhook (POST /api/webhooks/<id>). */
  handleWebhook(request: Request): Promise<Response>;

  /**
   * The thank-you page URL carries gateway-specific params (e.g. ?session_id=).
   * Return the order external_id to wait for, or null if unknown.
   */
  resolveReturn(url: URL, user: User): Promise<string | null>;

  /** Optional: hosted billing portal (payment methods, invoices). */
  portalUrl?(user: User, returnUrl: string): Promise<string>;

  /** Optional, test mode only: move time forward past the next renewal. Returns a message for the user. */
  advanceTime?(user: User, sub: Subscription): Promise<string>;
}

/**
 * Stripe implementation of PaymentGateway.
 *
 * - Monthly / yearly / installment = Stripe subscriptions (installment = monthly price, canceled after
 *   INSTALLMENT_COUNT paid invoices, then access is lifetime). Lifetime = one-time Checkout payment.
 * - All purchases go through hosted Checkout. Recurring <-> recurring plan changes update the
 *   subscription in place and Stripe prorates. Other changes buy the new plan via Checkout with a
 *   one-off coupon worth the unused value of the old plan, then cancel the old subscription.
 * - Webhooks are the source of truth: every handler re-fetches objects from the API and maps them
 *   to our records through the customer id (metadata is only a fallback).
 * - In test mode each customer gets a Stripe test clock so renewals can be triggered on demand.
 */
import Stripe from "stripe";
import { env } from "cloudflare:workers";
import { checkoutClickToken } from "@ezypromote/node/referrals";
import type { User } from "../auth";
import {
  INSTALLMENT_COUNT, PRICES, TIERS, isBilling, isTier, lookupKey, money, parseLookupKey, planName,
  type Billing, type Tier,
} from "../plans";
import {
  findOrder, findUserByCustomer, getCustomer, getSubscription, getUserById, recordOrder, recordRefund,
  saveCustomer, setSubscriptionStatus, unusedValue, upsertSubscription,
  type Order, type OrderInput, type PlanChange, type SubStatus, type Subscription,
} from "../ledger";
import { GatewayError, type CheckoutUi, type CheckoutUiOption, type PaymentGateway, type Quote, type StartResult } from "./types";

const GW = "stripe";
const CURRENCY = "usd";
const MIN_CHARGE = 50; // Stripe's minimum charge for USD, in cents
const INTEGRATION_ID = "memberhub-checkout-qzvkrnbt";
const STRIPE_JS = "https://js.stripe.com/endive/stripe.js"; // versioned Stripe.js matching API 2026-11-18.endive

/** Our checkout styles -> Stripe Checkout Session ui_mode. */
const UI_MODE = {
  hosted: "hosted_page",
  embedded: "embedded_page",
  elements: "elements",
  inline: "form",
} as const satisfies Record<CheckoutUi, Stripe.Checkout.SessionCreateParams.UiMode>;
const REPLACED = "replaced_by_new_plan";       // cancellation comment: old plan swapped for a new one
const INSTALLMENTS_DONE = "installments_complete";
const REFUNDED = "refunded";

/* ------------------------------------------------------------------ helpers */

/**
 * Look of Stripe-rendered checkout (hosted and embedded pages), matched to src/styles/global.css.
 * The icon is only sent when Stripe can fetch it (a public https origin, not localhost).
 */
function brandingSettings(origin: string, ui: "hosted" | "embedded"): Stripe.Checkout.SessionCreateParams.BrandingSettings {
  const url = new URL(origin);
  const publicOrigin = url.protocol === "https:" && !/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(url.hostname);
  // Stripe must fetch the icon, so only a public https origin can send it, and
  // embedded_page rejects `icon` outright ("You cannot set `icon` when `ui_mode` is `embedded_page`").
  const withIcon = publicOrigin && ui === "hosted";
  return {
    display_name: "MemberHub",
    button_color: "#0A7B5E",
    background_color: "#FFFFFF",
    border_style: "rounded",
    font_family: "inter",
    ...(withIcon ? { icon: { type: "url", url: `${origin}/brand/icon-512.png` } } : {}),
  };
}

let client: Stripe | null = null;
function stripe(): Stripe {
  if (!env.STRIPE_SECRET_KEY) throw new GatewayError("Stripe is not configured (STRIPE_SECRET_KEY is missing).");
  return (client ??= new Stripe(env.STRIPE_SECRET_KEY));
}

const idOf = (v: string | { id: string } | null | undefined) => (typeof v === "string" ? v : v?.id ?? null);
const iso = (unixSeconds: number | null | undefined) => (unixSeconds ? new Date(unixSeconds * 1000).toISOString() : null);

/** Stripe metadata values must be strings; drop empty ones. */
function meta(obj: Record<string, string | number | null | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== null && v !== undefined && v !== "") out[k] = String(v);
  return out;
}

const isStripeError = (e: unknown, code?: string): e is Stripe.errors.StripeError =>
  e instanceof Stripe.errors.StripeError && (!code || e.code === code);

/** Our status for a Stripe subscription. */
function statusOf(sub: Stripe.Subscription): SubStatus {
  if (sub.status === "canceled" || sub.status === "incomplete_expired") return "ended";
  if (sub.status === "past_due" || sub.status === "unpaid") return "past_due";
  if (sub.cancel_at_period_end || sub.cancel_at) return "canceled";
  return "active";
}

/* ------------------------------------------------------------------ catalog */

const priceCache = new Map<string, string>(); // lookup_key -> price id
const productsReady = new Set<Tier>();

async function ensureProduct(tier: Tier): Promise<string> {
  const id = `memberhub_${tier}`;
  if (productsReady.has(tier)) return id;
  try {
    await stripe().products.create({ id, name: TIERS[tier].name, metadata: { tier } });
  } catch (e) {
    if (!isStripeError(e, "resource_already_exists")) throw e;
    // Keep the Stripe product name in sync with TIERS (shown on Stripe's checkout and receipts).
    const existing = await stripe().products.retrieve(id);
    if (existing.name !== TIERS[tier].name) await stripe().products.update(id, { name: TIERS[tier].name });
  }
  productsReady.add(tier);
  return id;
}

/** Price id for a plan; created on first use (and re-created if PRICES changed). */
async function ensurePrice(tier: Tier, billing: Billing): Promise<string> {
  const key = lookupKey(tier, billing);
  const cached = priceCache.get(key);
  if (cached) return cached;

  const amount = PRICES[tier][billing];
  const interval = billing === "yearly" ? "year" : billing === "lifetime" ? null : "month";
  const { data } = await stripe().prices.list({ lookup_keys: [key], active: true, limit: 1 });
  const found = data[0];
  if (found && found.unit_amount === amount && (found.recurring?.interval ?? null) === interval) {
    await ensureProduct(tier); // keeps the product name in sync with TIERS (once per isolate)
    priceCache.set(key, found.id);
    return found.id;
  }
  const price = await stripe().prices.create({
    product: await ensureProduct(tier),
    currency: CURRENCY,
    unit_amount: amount,
    lookup_key: key,
    transfer_lookup_key: true,
    nickname: planName(tier, billing),
    metadata: { tier, billing },
    ...(interval ? { recurring: { interval } } : {}),
  });
  priceCache.set(key, price.id);
  return price.id;
}

/* ------------------------------------------------------------------ customers */

/** `epClick`: the EzyPromote click token, stored on newly created customers for affiliate tracking. */
async function ensureCustomer(user: User, epClick: string | null = null): Promise<{ id: string; clock: string | null }> {
  const existing = await getCustomer(user.id, GW);
  if (existing) return { id: existing.external_id, clock: existing.test_clock_id };

  let clock: string | null = null;
  if (isTestKey()) {
    const tc = await stripe().testHelpers.testClocks.create({
      frozen_time: Math.floor(Date.now() / 1000),
      name: `user ${user.id}`,
    });
    clock = tc.id;
  }
  const customer = await stripe().customers.create({
    email: user.email,
    metadata: meta({ user_id: user.id, ep_click: epClick }),
    ...(clock ? { test_clock: clock } : {}),
  });
  await saveCustomer(user.id, GW, customer.id, clock);
  return { id: customer.id, clock };
}

/** "Now" in ms as seen by the customer's test clock (or real time). */
async function customerNow(userId: number): Promise<number> {
  const c = await getCustomer(userId, GW);
  if (!c?.test_clock_id) return Date.now();
  const clock = await stripe().testHelpers.testClocks.retrieve(c.test_clock_id);
  return clock.frozen_time * 1000;
}

const isTestKey = () => /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY ?? "");

/** Webhook user lookup: object graph first (customer id), metadata as fallback. */
async function userFor(customer: string | { id: string } | null, metadata?: Record<string, string> | null) {
  const cid = idOf(customer);
  const user = cid ? await findUserByCustomer(GW, cid) : null;
  if (user) return user;
  const uid = Number(metadata?.user_id);
  return uid ? getUserById(uid) : null;
}

/* ------------------------------------------------------------------ plan-change credit */

/** Credit (cents) for a "replace" change, and the resulting net charge. */
async function replaceCredit(user: User, change: PlanChange) {
  const price = PRICES[change.tier][change.billing];
  const raw = change.current ? unusedValue(change.current, await customerNow(user.id)) : 0;
  if (price - raw < MIN_CHARGE) {
    if (change.billing === "installment") {
      // Credit only applies to the first installment; cap it so the charge stays valid.
      const credit = price - MIN_CHARGE;
      return { price, credit, net: MIN_CHARGE };
    }
    throw new GatewayError(
      `The unused value of your current plan (${money(raw)}) covers this plan's price (${money(price)}). ` +
        "Pick a bigger plan, or switch once your current period is closer to ending.",
    );
  }
  return { price, credit: raw, net: price - raw };
}

/* ------------------------------------------------------------------ gateway */

export class StripeGateway implements PaymentGateway {
  readonly id = "stripe" as const;
  readonly label = "Stripe";
  readonly checkoutUis: CheckoutUiOption[] = [
    { id: "hosted", label: "Hosted checkout", description: "Redirect to Stripe's checkout page (checkout.stripe.com)." },
    { id: "embedded", label: "Embedded checkout", description: "Stripe's full checkout page embedded on this site." },
    { id: "elements", label: "Stripe Elements", description: "This site's own layout with Stripe's Payment Element." },
    { id: "inline", label: "Inline checkout form", description: "Stripe's compact checkout form inline on this site." },
  ];

  isConfigured() {
    return !!env.STRIPE_SECRET_KEY && !!env.STRIPE_WEBHOOK_SECRET;
  }

  isTestMode() {
    return isTestKey();
  }

  async quote(user: User, change: PlanChange): Promise<Quote> {
    if (!change.allowed) throw new GatewayError(change.reason ?? "This change isn't allowed.");
    const name = planName(change.tier, change.billing);
    const note = change.billing === "installment"
      ? `Today you pay installment 1 of ${INSTALLMENT_COUNT}; the rest are charged monthly.` : undefined;

    switch (change.mode) {
      case "resume":
        return { lines: [{ label: `Resume ${name}`, amount_cents: 0 }], total_cents: 0, currency: CURRENCY };

      case "checkout": {
        const price = PRICES[change.tier][change.billing];
        return { lines: [{ label: name, amount_cents: price }], total_cents: price, currency: CURRENCY, note };
      }

      case "replace": {
        const { price, credit, net } = await replaceCredit(user, change);
        return {
          lines: [
            { label: name, amount_cents: price },
            { label: `Credit for unused ${planName(change.current!.tier, change.current!.billing)}`, amount_cents: -credit },
          ],
          total_cents: net,
          currency: CURRENCY,
          note: [note, "Your current plan ends when this payment completes."].filter(Boolean).join(" "),
        };
      }

      case "in_place": {
        const { customer, itemId, subId } = await this.liveSub(user, change.current!);
        const preview = await stripe().invoices.createPreview({
          customer,
          subscription: subId,
          subscription_details: {
            items: [{ id: itemId, price: await ensurePrice(change.tier, change.billing) }],
            proration_behavior: "always_invoice",
          },
        });
        return {
          lines: preview.lines.data.map((l) => ({ label: l.description ?? "", amount_cents: l.amount })),
          total_cents: preview.total,
          currency: preview.currency,
          note: preview.total < 0
            ? "Prorated by Stripe. The negative amount is kept as account credit for your next invoices."
            : "Prorated by Stripe and charged to your card on file now.",
        };
      }

      default:
        throw new GatewayError(change.reason ?? "This change isn't allowed.");
    }
  }

  async start(user: User, change: PlanChange, opts: { origin: string; ui: CheckoutUi; request: Request }): Promise<StartResult> {
    if (!change.allowed) throw new GatewayError(change.reason ?? "This change isn't allowed.");

    if (change.mode === "resume") {
      await this.setCancelAtPeriodEnd(user, change.current!, false);
      return { redirect: "/account?msg=" + encodeURIComponent("Your plan was resumed.") };
    }

    if (change.mode === "in_place") {
      const { itemId, subId } = await this.liveSub(user, change.current!);
      try {
        const updated = await stripe().subscriptions.update(subId, {
          items: [{ id: itemId, price: await ensurePrice(change.tier, change.billing) }],
          proration_behavior: "always_invoice",
          payment_behavior: "error_if_incomplete",
          metadata: meta({
            change_kind: change.kind,
            from_tier: change.current!.tier,
            from_billing: change.current!.billing,
            tier: change.tier,
            billing: change.billing,
          }),
        });
        return { redirect: `/thank-you?gateway=stripe&order_ref=${idOf(updated.latest_invoice)}` };
      } catch (e) {
        if (isStripeError(e)) throw new GatewayError(`Stripe couldn't change your plan: ${e.message}`);
        throw e;
      }
    }

    if (change.mode !== "checkout" && change.mode !== "replace") {
      throw new GatewayError(change.reason ?? "This change isn't allowed.");
    }

    // checkout / replace -> hosted Checkout
    // EzyPromote affiliate click token (null unless an affiliate sent the visitor).
    const epClick = checkoutClickToken(opts.request);
    const customer = await ensureCustomer(user, epClick);
    const price = await ensurePrice(change.tier, change.billing);
    const replacing = change.mode === "replace" ? change.current : null;
    const md = meta({
      user_id: user.id,
      tier: change.tier,
      billing: change.billing,
      change_kind: change.kind,
      from_tier: replacing?.tier,
      from_billing: replacing?.billing,
      replaces_subscription: replacing?.external_id,
      ep_click: epClick,
    });

    let discounts: Stripe.Checkout.SessionCreateParams.Discount[] | undefined;
    if (replacing) {
      const { credit } = await replaceCredit(user, change);
      if (credit > 0) {
        const coupon = await stripe().coupons.create({
          amount_off: credit,
          currency: CURRENCY,
          duration: "once",
          max_redemptions: 1,
          name: "Credit from previous plan",
          metadata: md,
        });
        discounts = [{ coupon: coupon.id }];
      }
    }

    const lifetime = change.billing === "lifetime";
    // hosted_page uses success/cancel URLs; the on-site modes use return_url instead.
    const thankYou = `${opts.origin}/thank-you?gateway=stripe&session_id={CHECKOUT_SESSION_ID}`;
    const ui = opts.ui in UI_MODE ? opts.ui : "hosted";
    const session = await stripe().checkout.sessions.create({
      ui_mode: UI_MODE[ui],
      mode: lifetime ? "payment" : "subscription",
      customer: customer.id,
      line_items: [{ price, quantity: 1 }],
      client_reference_id: String(user.id),
      metadata: md,
      ...(lifetime ? { payment_intent_data: { metadata: md } } : { subscription_data: { metadata: md } }),
      ...(discounts ? { discounts } : {}),
      integration_identifier: INTEGRATION_ID,
      ...(ui === "hosted" || ui === "embedded" ? { branding_settings: brandingSettings(opts.origin, ui) } : {}),
      ...(ui === "hosted"
        ? { success_url: thankYou, cancel_url: `${opts.origin}/checkout?tier=${change.tier}&billing=${change.billing}` }
        : { return_url: thankYou }),
    }).catch((e) => {
      if (isStripeError(e)) throw new GatewayError(`Stripe could not start checkout: ${e.message}`);
      throw e;
    });

    if (ui === "hosted") {
      if (!session.url) throw new GatewayError("Stripe did not return a checkout URL.");
      return { redirect: session.url };
    }
    if (!session.client_secret) throw new GatewayError("Stripe did not return a client secret.");
    if (!env.STRIPE_PUBLISHABLE_KEY) throw new GatewayError("STRIPE_PUBLISHABLE_KEY is not set.");
    return {
      client: {
        gateway: "stripe",
        ui,
        clientSecret: session.client_secret,
        publishableKey: env.STRIPE_PUBLISHABLE_KEY,
        scriptUrl: STRIPE_JS,
        amountLabel: money(session.amount_total ?? 0),
      },
    };
  }

  async setCancelAtPeriodEnd(user: User, sub: Subscription, cancel: boolean) {
    if (sub.billing === "lifetime" || sub.billing === "installment" || !sub.external_id) {
      throw new GatewayError("Only monthly and yearly plans can be canceled or resumed.");
    }
    await stripe().subscriptions.update(sub.external_id, { cancel_at_period_end: cancel });
    // Optimistic; the customer.subscription.updated webhook confirms it.
    await setSubscriptionStatus(user.id, cancel ? "canceled" : "active");
  }

  async refund(order: Order) {
    if (order.gateway !== GW || order.type === "refund" || order.amount_cents <= 0) {
      throw new GatewayError("This order can't be refunded.");
    }
    const pi = await paymentIntentForOrder(order);
    if (!pi) throw new GatewayError("Couldn't find the Stripe payment for this order.");
    try {
      await stripe().refunds.create({ payment_intent: pi });
    } catch (e) {
      if (isStripeError(e)) throw new GatewayError(`Stripe refund failed: ${e.message}`);
      throw e;
    }
  }

  async resolveReturn(url: URL, user: User): Promise<string | null> {
    const orderRef = url.searchParams.get("order_ref");
    if (orderRef) return orderRef;
    const sessionId = url.searchParams.get("session_id");
    if (!sessionId) return null;
    const session = await stripe().checkout.sessions.retrieve(sessionId);
    const mine = await getCustomer(user.id, GW);
    if (!mine || idOf(session.customer) !== mine.external_id) return null;
    return session.mode === "payment" ? idOf(session.payment_intent) : idOf(session.invoice);
  }

  async portalUrl(user: User, returnUrl: string) {
    const c = await getCustomer(user.id, GW);
    if (!c) throw new GatewayError("No Stripe customer yet. Buy a plan first.");
    try {
      const s = await stripe().billingPortal.sessions.create({ customer: c.external_id, return_url: returnUrl });
      return s.url;
    } catch (e) {
      if (isStripeError(e)) {
        throw new GatewayError(`Stripe portal unavailable: ${e.message} (save the portal settings once in the Stripe Dashboard).`);
      }
      throw e;
    }
  }

  async advanceTime(user: User, sub: Subscription) {
    if (!isTestKey()) throw new GatewayError("Time travel only works with Stripe test keys.");
    const c = await getCustomer(user.id, GW);
    if (!c?.test_clock_id) throw new GatewayError("This customer has no test clock.");
    if (!sub.external_id) throw new GatewayError("Nothing renews on this plan.");

    const stripeSub = await stripe().subscriptions.retrieve(sub.external_id);
    const clock = await stripe().testHelpers.testClocks.retrieve(c.test_clock_id);
    if (clock.status !== "ready") throw new GatewayError("The test clock is still advancing. Wait a few seconds and refresh.");
    const periodEnd = stripeSub.items.data[0]?.current_period_end ?? clock.frozen_time;
    const target = Math.max(periodEnd + 3600, clock.frozen_time + 3600);
    await stripe().testHelpers.testClocks.advance(c.test_clock_id, { frozen_time: target });
    return `Test clock advancing to ${new Date(target * 1000).toUTCString()}… Stripe will send renewal webhooks within a few seconds; refresh.`;
  }

  /* -------------------------------------------------------------- webhooks */

  async handleWebhook(request: Request): Promise<Response> {
    const sig = request.headers.get("stripe-signature");
    const body = await request.text();
    let event: Stripe.Event;
    try {
      if (!sig || !env.STRIPE_WEBHOOK_SECRET) throw new Error("missing signature or secret");
      event = await stripe().webhooks.constructEventAsync(
        body, sig, env.STRIPE_WEBHOOK_SECRET, undefined, Stripe.createSubtleCryptoProvider(),
      );
    } catch (e) {
      console.warn("stripe webhook: bad signature", e);
      return Response.json({ error: "invalid signature" }, { status: 400 });
    }

    try {
      const obj = event.data.object as { id: string };
      switch (event.type) {
        case "checkout.session.completed":
        case "checkout.session.async_payment_succeeded":
          await onCheckoutCompleted(obj.id);
          break;
        case "invoice.paid":
          await onInvoicePaid(obj.id);
          break;
        case "customer.subscription.updated":
          await onSubscriptionUpdated(obj.id);
          break;
        case "customer.subscription.deleted":
          await onSubscriptionDeleted(obj.id);
          break;
        case "charge.refunded":
          await onChargeRefunded(obj.id);
          break;
        default:
          break; // not subscribed / not needed
      }
    } catch (e) {
      console.error(`stripe webhook ${event.type} ${event.id} failed`, e);
      return Response.json({ error: "handler failed" }, { status: 500 }); // Stripe will retry
    }
    return Response.json({ received: true });
  }

  /** The live Stripe subscription behind one of our recurring subscriptions. */
  private async liveSub(user: User, sub: Subscription) {
    if (!sub.external_id) throw new GatewayError("This plan has no Stripe subscription.");
    const c = await getCustomer(user.id, GW);
    const s = await stripe().subscriptions.retrieve(sub.external_id);
    const item = s.items.data[0];
    if (!c || !item) throw new GatewayError("Couldn't load your Stripe subscription.");
    return { customer: c.external_id, subId: s.id, itemId: item.id };
  }
}

/* ------------------------------------------------------------------ webhook handlers */

async function cancelQuietly(subId: string, comment: string) {
  try {
    await stripe().subscriptions.cancel(subId, {
      prorate: false,
      invoice_now: false,
      cancellation_details: { comment },
    });
  } catch (e) {
    // Already canceled / missing is fine.
    if (!isStripeError(e)) throw e;
    console.warn(`cancel ${subId}: ${e.message}`);
  }
}

async function onCheckoutCompleted(sessionId: string) {
  const session = await stripe().checkout.sessions.retrieve(sessionId);
  if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") return;
  const md = session.metadata ?? {};
  const user = await userFor(session.customer, md);
  if (!user) return console.warn(`checkout ${sessionId}: unknown customer`);

  if (session.mode === "payment") {
    // Lifetime purchase: plan comes from the purchased price's lookup_key.
    const items = await stripe().checkout.sessions.listLineItems(sessionId, { limit: 1 });
    const plan = parseLookupKey(items.data[0]?.price?.lookup_key) ??
      (isTier(md.tier) && isBilling(md.billing) ? { tier: md.tier, billing: md.billing } : null);
    const pi = idOf(session.payment_intent);
    if (!plan || !pi) return console.warn(`checkout ${sessionId}: can't resolve plan/payment`);

    if (!(await findOrder(GW, pi))) {
      await upsertSubscription(user.id, {
        gateway: GW, external_id: null, tier: plan.tier, billing: plan.billing, status: "active",
        period_start: new Date().toISOString(), period_end: null, installments_paid: 0, installments_total: 0,
      });
      const kind = md.change_kind === "upgrade" || md.change_kind === "downgrade" ? md.change_kind : "new";
      await recordOrder(user, {
        gateway: GW,
        external_id: pi,
        type: kind,
        tier: plan.tier,
        billing: plan.billing,
        from_tier: kind !== "new" && isTier(md.from_tier) ? md.from_tier : null,
        from_billing: kind !== "new" && isBilling(md.from_billing) ? md.from_billing : null,
        gross_cents: session.amount_subtotal ?? 0,
        credit_cents: session.total_details?.amount_discount ?? 0,
        amount_cents: session.amount_total ?? 0,
        currency: session.currency ?? CURRENCY,
      });
    }
  }

  // Plan replaced via checkout: end the old subscription (credit was already given as a coupon).
  const old = md.replaces_subscription;
  if (old && old !== idOf(session.subscription)) await cancelQuietly(old, REPLACED);
}

function orderTypeFor(
  reason: Stripe.Invoice.BillingReason | null, plan: { tier: Tier; billing: Billing }, md: Record<string, string>,
): OrderInput["type"] {
  const change = md.change_kind === "upgrade" || md.change_kind === "downgrade" ? md.change_kind : null;
  if (reason === "subscription_create") return change ?? "new";
  if (reason === "subscription_update") {
    if (change) return change;
    // Changed outside our app (e.g. Dashboard): compare tiers with metadata's last known plan.
    const fromT = isTier(md.tier) ? md.tier : null;
    return fromT && TIERS[fromT].rank > TIERS[plan.tier].rank ? "downgrade" : "upgrade";
  }
  return plan.billing === "installment" ? "installment" : "renewal";
}

async function onInvoicePaid(invoiceId: string) {
  const invoice = await stripe().invoices.retrieve(invoiceId);
  const subId = idOf(invoice.parent?.subscription_details?.subscription);
  if (!subId) return; // not a subscription invoice
  if (await findOrder(GW, invoiceId)) return; // already processed (webhook retry)

  const sub = await stripe().subscriptions.retrieve(subId);
  const md = { ...sub.metadata, ...(invoice.parent?.subscription_details?.metadata ?? {}) };
  const user = await userFor(sub.customer, md);
  if (!user) return console.warn(`invoice ${invoiceId}: unknown customer`);
  const item = sub.items.data[0];
  const plan = parseLookupKey(item?.price.lookup_key);
  if (!item || !plan) return console.warn(`invoice ${invoiceId}: price has no known lookup_key`);

  const row = await getSubscription(user.id);
  const isCreate = invoice.billing_reason === "subscription_create";
  const adopt = isCreate || row?.external_id === sub.id;
  const installment = plan.billing === "installment";
  const paid = installment ? (isCreate || row?.external_id !== sub.id ? 1 : row!.installments_paid + 1) : 0;
  const complete = installment && paid >= INSTALLMENT_COUNT;

  if (adopt) {
    await upsertSubscription(user.id, {
      gateway: GW,
      external_id: sub.id,
      tier: plan.tier,
      billing: plan.billing,
      status: complete ? "active" : statusOf(sub),
      period_start: iso(item.current_period_start),
      period_end: complete ? null : iso(item.current_period_end),
      installments_paid: paid,
      installments_total: installment ? INSTALLMENT_COUNT : 0,
    });
  }

  const type = orderTypeFor(invoice.billing_reason, plan, md);
  const changed = type === "upgrade" || type === "downgrade";
  await recordOrder(user, {
    gateway: GW,
    external_id: invoiceId,
    type,
    tier: plan.tier,
    billing: plan.billing,
    from_tier: changed && isTier(md.from_tier) ? md.from_tier : null,
    from_billing: changed && isBilling(md.from_billing) ? md.from_billing : null,
    gross_cents: invoice.subtotal,
    credit_cents: (invoice.total_discount_amounts ?? []).reduce((s, d) => s + d.amount, 0),
    amount_cents: invoice.total < 0 ? invoice.total : invoice.amount_paid,
    currency: invoice.currency,
  });

  // Last installment paid: stop billing, access is now lifetime.
  if (complete && adopt) await cancelQuietly(sub.id, INSTALLMENTS_DONE);
}

async function onSubscriptionUpdated(subId: string) {
  const sub = await stripe().subscriptions.retrieve(subId);
  const user = await userFor(sub.customer, sub.metadata);
  if (!user) return;
  const row = await getSubscription(user.id);
  if (!row || row.external_id !== sub.id) return; // not the user's current plan
  if (row.billing === "installment" && row.installments_paid >= row.installments_total) return; // now lifetime

  const item = sub.items.data[0];
  const plan = parseLookupKey(item?.price.lookup_key) ?? { tier: row.tier, billing: row.billing };
  await upsertSubscription(user.id, {
    ...row,
    tier: plan.tier,
    billing: plan.billing,
    status: row.status === "refunded" ? "refunded" : statusOf(sub),
    period_start: iso(item?.current_period_start) ?? row.period_start,
    period_end: iso(item?.current_period_end) ?? row.period_end,
  });

}

async function onSubscriptionDeleted(subId: string) {
  const sub = await stripe().subscriptions.retrieve(subId);
  const user = await userFor(sub.customer, sub.metadata);
  if (!user) return;
  const row = await getSubscription(user.id);
  if (!row || row.external_id !== sub.id) return;

  const comment = sub.cancellation_details?.comment;
  if (comment === REPLACED) return; // the new plan's webhooks take over the row
  if (row.billing === "installment" && row.installments_paid >= row.installments_total) return; // lifetime now
  if (row.status === "refunded") return; // access already revoked by the refund

  await setSubscriptionStatus(user.id, "ended");
}

/** Order paid by a PaymentIntent: lifetime orders store the PI; subscription orders store the invoice. */
async function orderForPaymentIntent(pi: string): Promise<Order | null> {
  const direct = await findOrder(GW, pi);
  if (direct) return direct;
  const { data } = await stripe().invoicePayments.list({ payment: { type: "payment_intent", payment_intent: pi }, limit: 1 });
  const invoiceId = idOf(data[0]?.invoice);
  return invoiceId ? findOrder(GW, invoiceId) : null;
}

async function paymentIntentForOrder(order: Order): Promise<string | null> {
  if (order.external_id.startsWith("pi_")) return order.external_id;
  if (order.external_id.startsWith("in_")) {
    const { data } = await stripe().invoicePayments.list({ invoice: order.external_id, limit: 10 });
    const paid = data.find((p) => p.status === "paid") ?? data[0];
    return idOf(paid?.payment.payment_intent);
  }
  return null;
}

async function onChargeRefunded(chargeId: string) {
  const charge = await stripe().charges.retrieve(chargeId);
  const pi = idOf(charge.payment_intent);
  const order = pi ? await orderForPaymentIntent(pi) : null;
  if (!order) return console.warn(`refund on ${chargeId}: no matching order`);

  const { revoke } = await recordRefund(order, `re_for_${charge.id}_${charge.amount_refunded}`, charge.amount_refunded);
  if (revoke) {
    const row = await getSubscription(order.user_id);
    if (row?.external_id) await cancelQuietly(row.external_id, REFUNDED);
  }
}

/**
 * Gateway-agnostic membership ledger: subscriptions, orders, refunds, plan-change rules.
 * Payment gateways (src/lib/gateways/*) call into this from their webhook handlers;
 * nothing in here knows about Stripe/Paddle/etc.
 */
import { env } from "cloudflare:workers";
import type { User } from "./auth";
import { emitEvent } from "./affiliate";
import {
  BILLINGS, INSTALLMENT_COUNT, PRICES, TIERS, isRecurring, planName,
  type Billing, type Tier,
} from "./plans";

export type WaitUntil = { waitUntil(p: Promise<unknown>): void };

export type SubStatus = "active" | "canceled" | "past_due" | "ended" | "refunded";

export interface Subscription {
  id: number;
  user_id: number;
  gateway: string;
  external_id: string | null;
  tier: Tier;
  billing: Billing;
  status: SubStatus;
  period_start: string | null;
  period_end: string | null;
  installments_paid: number;
  installments_total: number;
}

export type OrderType = "new" | "renewal" | "installment" | "upgrade" | "downgrade" | "refund";

export interface Order {
  id: number;
  user_id: number;
  gateway: string;
  external_id: string;
  type: OrderType;
  tier: Tier;
  billing: Billing;
  from_tier: Tier | null;
  from_billing: Billing | null;
  gross_cents: number;
  credit_cents: number;
  amount_cents: number;
  currency: string;
  ref_code: string | null;
  refunded_cents: number;
  related_order_id: number | null;
  created_at: string;
}

/* ---------------------------------------------------------------- access */

/** Gateways tell us when a plan ends (webhooks), so access is purely status-based. */
export function hasAccess(sub: Subscription | null): sub is Subscription {
  return !!sub && (sub.status === "active" || sub.status === "canceled" || sub.status === "past_due");
}
export const accessTier = (sub: Subscription | null): Tier | null => (hasAccess(sub) ? sub.tier : null);

/* ---------------------------------------------------------------- lookups */

export const getSubscription = (userId: number) =>
  env.DB.prepare("SELECT * FROM subscriptions WHERE user_id = ?").bind(userId).first<Subscription>();

export const getUserById = (id: number) =>
  env.DB.prepare("SELECT id, email, ref_code, created_at FROM users WHERE id = ?").bind(id).first<User>();

export const getCustomer = (userId: number, gateway: string) =>
  env.DB.prepare("SELECT external_id, test_clock_id FROM customers WHERE user_id = ? AND gateway = ?")
    .bind(userId, gateway).first<{ external_id: string; test_clock_id: string | null }>();

export async function saveCustomer(userId: number, gateway: string, externalId: string, testClockId: string | null) {
  await env.DB.prepare(
    `INSERT INTO customers (user_id, gateway, external_id, test_clock_id) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, gateway) DO UPDATE SET external_id = excluded.external_id, test_clock_id = excluded.test_clock_id`,
  ).bind(userId, gateway, externalId, testClockId).run();
}

export const findUserByCustomer = (gateway: string, externalId: string) =>
  env.DB.prepare(
    `SELECT u.id, u.email, u.ref_code, u.created_at FROM customers c JOIN users u ON u.id = c.user_id
     WHERE c.gateway = ? AND c.external_id = ?`,
  ).bind(gateway, externalId).first<User>();

export const findOrder = (gateway: string, externalId: string) =>
  env.DB.prepare("SELECT * FROM orders WHERE gateway = ? AND external_id = ?").bind(gateway, externalId).first<Order>();

/* ---------------------------------------------------------------- writes */

export type SubscriptionInput = Omit<Subscription, "id" | "user_id">;

export async function upsertSubscription(userId: number, s: SubscriptionInput): Promise<Subscription> {
  return (await env.DB.prepare(
    `INSERT INTO subscriptions (user_id, gateway, external_id, tier, billing, status, period_start, period_end, installments_paid, installments_total)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET gateway=excluded.gateway, external_id=excluded.external_id,
       tier=excluded.tier, billing=excluded.billing, status=excluded.status,
       period_start=excluded.period_start, period_end=excluded.period_end,
       installments_paid=excluded.installments_paid, installments_total=excluded.installments_total,
       updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
     RETURNING *`,
  ).bind(
    userId, s.gateway, s.external_id, s.tier, s.billing, s.status,
    s.period_start, s.period_end, s.installments_paid, s.installments_total,
  ).first<Subscription>())!;
}

export async function setSubscriptionStatus(userId: number, status: SubStatus) {
  await env.DB.prepare("UPDATE subscriptions SET status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id = ?")
    .bind(status, userId).run();
}

/** Attribute to the user's stored referral, or adopt the given one if they have none yet. */
export async function resolveRef(user: User, fallback: string | null): Promise<string | null> {
  if (user.ref_code) return user.ref_code;
  if (fallback) {
    await env.DB.prepare("UPDATE users SET ref_code = ? WHERE id = ? AND ref_code IS NULL").bind(fallback, user.id).run();
    user.ref_code = fallback;
  }
  return fallback;
}

export interface OrderInput {
  gateway: string;
  external_id: string;            // idempotency key, e.g. Stripe invoice id
  type: Exclude<OrderType, "refund">;
  tier: Tier;
  billing: Billing;
  from_tier?: Tier | null;
  from_billing?: Billing | null;
  gross_cents: number;
  credit_cents?: number;
  amount_cents: number;
  currency: string;
  ref_code: string | null;
}

/**
 * Records a successful payment (or zero/negative proration invoice) and emits `order.completed`.
 * Idempotent: returns null if this external_id was already recorded (webhook retries).
 */
export async function recordOrder(user: User, o: OrderInput, ctx?: WaitUntil): Promise<Order | null> {
  const order = await env.DB.prepare(
    `INSERT INTO orders (user_id, gateway, external_id, type, tier, billing, from_tier, from_billing,
       gross_cents, credit_cents, amount_cents, currency, ref_code)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(gateway, external_id) DO NOTHING RETURNING *`,
  ).bind(
    user.id, o.gateway, o.external_id, o.type, o.tier, o.billing, o.from_tier ?? null, o.from_billing ?? null,
    o.gross_cents, o.credit_cents ?? 0, o.amount_cents, o.currency, o.ref_code,
  ).first<Order>();
  if (!order) return null;

  const sub = await getSubscription(user.id);
  await emitEvent("order.completed", order.ref_code, {
    order_id: order.id,
    order_type: order.type,
    gateway: order.gateway,
    gateway_order_id: order.external_id,
    customer: { id: user.id, email: user.email },
    plan: { tier: order.tier, billing: order.billing, name: planName(order.tier, order.billing) },
    previous_plan: order.from_tier ? { tier: order.from_tier, billing: order.from_billing } : null,
    currency: order.currency,
    amount_cents: order.amount_cents,
    amount: order.amount_cents / 100,
    gross_cents: order.gross_cents,
    credit_cents: order.credit_cents,
    recurring: isRecurring(order.billing),
    installment: order.billing === "installment" && sub?.billing === "installment"
      ? { number: sub.installments_paid, of: sub.installments_total } : null,
    subscription: sub ? { id: sub.id, gateway_id: sub.external_id, status: sub.status, period_end: sub.period_end } : null,
    created_at: order.created_at,
  }, ctx);
  return order;
}

/**
 * Records a refund against an order and emits `order.refunded`. `totalRefundedCents` is the
 * cumulative refunded amount for that payment (as gateways usually report it).
 * When the order becomes fully refunded and it paid for the user's current plan, access is revoked
 * (returns revoke=true so the gateway can also stop the remote subscription).
 */
export async function recordRefund(
  order: Order, refundExternalId: string, totalRefundedCents: number, ctx?: WaitUntil,
): Promise<{ recorded: boolean; revoke: boolean }> {
  const delta = totalRefundedCents - order.refunded_cents;
  if (delta <= 0) return { recorded: false, revoke: false };

  const refund = await env.DB.prepare(
    `INSERT INTO orders (user_id, gateway, external_id, type, tier, billing, gross_cents, amount_cents, currency, ref_code, related_order_id)
     VALUES (?, ?, ?, 'refund', ?, ?, 0, ?, ?, ?, ?) ON CONFLICT(gateway, external_id) DO NOTHING RETURNING id`,
  ).bind(order.user_id, order.gateway, refundExternalId, order.tier, order.billing, -delta, order.currency, order.ref_code, order.id)
    .first<{ id: number }>();
  if (!refund) return { recorded: false, revoke: false };

  await env.DB.prepare("UPDATE orders SET refunded_cents = ? WHERE id = ?").bind(totalRefundedCents, order.id).run();

  const full = totalRefundedCents >= order.amount_cents;
  const sub = await getSubscription(order.user_id);
  const revoke = full && hasAccess(sub) && sub.tier === order.tier && sub.billing === order.billing;
  if (revoke) await setSubscriptionStatus(order.user_id, "refunded");

  const user = await getUserById(order.user_id);
  await emitEvent("order.refunded", order.ref_code, {
    refund_order_id: refund.id,
    original_order_id: order.id,
    original_order_type: order.type,
    gateway: order.gateway,
    gateway_refund_id: refundExternalId,
    customer: user ? { id: user.id, email: user.email } : null,
    plan: { tier: order.tier, billing: order.billing, name: planName(order.tier, order.billing) },
    currency: order.currency,
    amount_cents: -delta,
    amount: -delta / 100,
    full_refund: full,
    access_revoked: revoke,
  }, ctx);
  return { recorded: true, revoke };
}

/* ---------------------------------------------------------------- plan changes */

export type ChangeKind = "new" | "upgrade" | "downgrade" | "resume" | "same";

/**
 * How a gateway should carry out the change:
 * - checkout: brand-new purchase
 * - in_place: switch the existing recurring subscription's price (gateway prorates)
 * - replace:  buy the new plan via checkout with `credit` off, then end the old plan
 * - resume:   undo a pending cancellation
 * - none:     nothing to do / not allowed
 */
export type ChangeMode = "checkout" | "in_place" | "replace" | "resume" | "none";

export interface PlanChange {
  kind: ChangeKind;
  mode: ChangeMode;
  allowed: boolean;
  reason?: string;
  tier: Tier;
  billing: Billing;
  current: Subscription | null; // the plan being replaced/changed (null for new)
}

export function planChange(sub: Subscription | null, tier: Tier, billing: Billing): PlanChange {
  const base = { tier, billing, current: hasAccess(sub) ? sub : null };
  if (!hasAccess(sub)) return { ...base, kind: "new", mode: "checkout", allowed: true };

  if (sub.tier === tier && sub.billing === billing) {
    return sub.status === "canceled"
      ? { ...base, kind: "resume", mode: "resume", allowed: true }
      : { ...base, kind: "same", mode: "none", allowed: false, reason: "You are already on this plan." };
  }

  const kind: ChangeKind =
    TIERS[tier].rank > TIERS[sub.tier].rank ||
    (tier === sub.tier && BILLINGS[billing].rank > BILLINGS[sub.billing].rank) ? "upgrade" : "downgrade";

  if (isRecurring(sub.billing)) {
    return { ...base, kind, mode: isRecurring(billing) ? "in_place" : "replace", allowed: true };
  }
  // Current plan is lifetime or installment: only a higher-tier lifetime makes sense.
  if (billing === "lifetime" && TIERS[tier].rank > TIERS[sub.tier].rank) {
    return { ...base, kind, mode: "replace", allowed: true };
  }
  return {
    ...base, kind, mode: "none", allowed: false,
    reason: "Lifetime and installment plans can only be upgraded to a higher-tier Lifetime plan.",
  };
}

/** Value of the current plan credited when replacing it (cents). `nowMs` lets test clocks supply their time. */
export function unusedValue(sub: Subscription, nowMs: number): number {
  const price = PRICES[sub.tier][sub.billing];
  if (sub.billing === "lifetime") return price;
  if (sub.billing === "installment") return price * sub.installments_paid;
  if (!sub.period_start || !sub.period_end) return 0;
  const start = Date.parse(sub.period_start);
  const end = Date.parse(sub.period_end);
  const left = Math.min(1, Math.max(0, (end - nowMs) / (end - start)));
  return Math.round(price * left);
}

export { INSTALLMENT_COUNT };

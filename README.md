# MemberHub (test site)

A small membership site used to test an affiliate/referral platform. Users buy a T1, T2 or T3 plan and then get access to members-only pages. Payments go through **Stripe in test mode**. The payment code sits behind a gateway factory, so Paddle, PayPal, Razorpay, Paystack, Xendit and others can be added later.

- **Stack:** Astro 7 (SSR) on Cloudflare Workers, with Cloudflare D1 (SQLite) for data. Both fit in Cloudflare's free tier.
- **Plans:** T1 Starter, T2 Pro, T3 Elite. Each plan comes in four billing options:

| | Monthly | Yearly | Installment (3 monthly payments → lifetime) | Lifetime |
|---|---|---|---|---|
| T1 | $9 | $90 | 3 × $40 | $119 |
| T2 | $19 | $190 | 3 × $80 | $239 |
| T3 | $49 | $490 | 3 × $200 | $599 |

Prices are set in [src/lib/plans.ts](src/lib/plans.ts). The matching Stripe Products and Prices are created automatically on first checkout (lookup keys such as `t2_yearly`).

## Run locally

```sh
npm install
cp .dev.vars.example .dev.vars          # then fill in the Stripe keys
npm run db:migrate:local
npm run dev                              # http://localhost:4321
```

In a second terminal, forward Stripe webhooks to the local app and copy the printed `whsec_...` into `.dev.vars` as `STRIPE_WEBHOOK_SECRET`:

```sh
stripe listen --forward-to localhost:4321/api/webhooks/stripe
```

Webhooks are required. Orders, renewals, plan changes and refunds are written to the database only when Stripe's webhook arrives, never from the success page.

Pay with test card `4242 4242 4242 4242`, any future expiry date and any CVC.

## Deploy to Cloudflare (free tier)

```sh
npx wrangler login
npx wrangler d1 create member_db          # paste the database_id into wrangler.jsonc
npm run db:migrate:remote
npx wrangler secret put STRIPE_SECRET_KEY
npx wrangler secret put STRIPE_WEBHOOK_SECRET
npx wrangler secret put ADMIN_KEY
npx wrangler secret put AFFILIATE_WEBHOOK_SECRET   # optional
npm run deploy
```

Then add a webhook endpoint in Stripe (Developers → Webhooks) at `https://<your-worker>.workers.dev/api/webhooks/stripe` with these events:

`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded`, `charge.dispute.created`

For the Stripe key, a restricted key (`rk_test_...`) is recommended. It needs write access to Products, Prices, Customers, Checkout Sessions, Subscriptions, Invoices, Coupons, Refunds, Billing Portal and Test Clocks.

## How referrals are tracked

1. **Capture.** Any URL with `?ref=CODE` sets a `ref` cookie. `aff`, `via` and `fpr` also work; the list is configured by `REF_PARAMS`. The cookie lasts 30 days, and the most recent referral wins unless `REF_ATTRIBUTION=first`. Each new code fires a `referral.click` event.
2. **Signup.** The code is saved on the user (`users.ref_code`) and a `user.signup` event fires.
3. **Purchases.** The user's referral code is attached to every order and passed to Stripe as:
   - the Checkout Session's `client_reference_id`, which is what many affiliate tools read
   - `ref` metadata on the Customer, Checkout Session and Subscription or PaymentIntent
4. **Notifying your affiliate site.** There are three ways to receive conversions; use whichever your affiliate site supports:
   - **Server-to-server webhook.** Set `AFFILIATE_WEBHOOK_URL`. Every event is POSTed as JSON with an `X-Signature: sha256=<hmac>` header, signed with `AFFILIATE_WEBHOOK_SECRET`.
   - **Pixel.** Set `CONVERSION_PIXEL_URL`, for example `https://aff.example.com/px?ref={ref}&order={order_id}&amount={amount}`. It loads on the thank-you page.
   - **JavaScript.** The thank-you page sets `window.conversion`, pushes a `purchase` entry to `dataLayer`, and dispatches a `conversion` DOM event.

Your affiliate platform can also connect to the same Stripe account and read Stripe's own events directly.

Event types: `referral.click`, `user.signup`, `order.completed`, `order.refunded`, `order.disputed`, `payment.failed`, `subscription.canceled`, `subscription.ended`, `webhook.test`.

An `order.completed` event has an `order_type` of `new`, `renewal`, `installment`, `upgrade` or `downgrade`. Its `amount_cents` can be negative when a downgrade produces a credit.

```json
{
  "id": "evt_…", "type": "order.completed", "created": "2026-12-03T10:00:00.000Z", "ref": "alice",
  "data": {
    "order_id": 7, "order_type": "upgrade", "gateway": "stripe", "gateway_order_id": "in_…",
    "customer": { "id": 3, "email": "bob@example.com" },
    "plan": { "tier": "t2", "billing": "monthly", "name": "T2 Pro · Monthly" },
    "previous_plan": { "tier": "t1", "billing": "monthly" },
    "currency": "usd", "amount_cents": 1012, "amount": 10.12,
    "recurring": true, "installment": null, "subscription": { "…": "…" }
  }
}
```

To verify the signature, compute `HMAC_SHA256(secret, raw_body)` as hex and compare it with the value after `sha256=`.

The admin page (`/admin?key=<ADMIN_KEY>`) shows users, subscriptions, orders and every event, including whether its webhook was delivered. It can also refund an order and send a test webhook.

## Plan-change rules

- **Monthly or yearly to another monthly or yearly plan:** changes immediately. Stripe prorates: upgrades are charged the difference, and downgrades leave a credit that reduces the next invoices.
- **Monthly or yearly to installment or lifetime:** goes through a new checkout. The unused part of the current period is applied as a one-time discount, and the old subscription is canceled.
- **Lifetime or installment:** can only move up to a higher-tier lifetime plan. The amount already paid is credited.
- **Installment:** charged monthly by Stripe. After the 3rd payment the Stripe subscription is closed and access becomes lifetime.
- **Cancel:** for monthly and yearly plans, access lasts until the end of the period. You can resume before then.
- **Refund:** issued from the admin page or the Stripe dashboard. A full refund of the payment for the current plan revokes access.

### Testing renewals without waiting

In test mode, each customer is created on a Stripe **test clock**. On `/account`, **Advance test clock** moves time past the next renewal. Stripe then really charges the renewal or next installment and sends the webhooks, so recurring commissions can be tested end to end.

## Adding another payment gateway

Payment code goes through the `PaymentGateway` interface ([src/lib/gateways/types.ts](src/lib/gateways/types.ts)), and instances are created by the factory in [src/lib/gateways/index.ts](src/lib/gateways/index.ts).

1. Create `src/lib/gateways/paddle.ts` with `class PaddleGateway implements PaymentGateway`.
2. Add `"paddle"` to `GatewayId` and register `paddle: () => new PaddleGateway()` in the factory.
3. In its `handleWebhook`, call the gateway-neutral ledger ([src/lib/ledger.ts](src/lib/ledger.ts)): `upsertSubscription`, `recordOrder`, `recordRefund`, `setSubscriptionStatus`. These functions emit the affiliate events.
4. Point the provider's webhooks at `/api/webhooks/paddle`, and set `PAYMENT_GATEWAY=paddle` to use it for new purchases.

Existing subscriptions keep using the gateway they were bought with.

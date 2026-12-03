# MemberHub (test site)

A small membership site for testing purchase flows. Users buy a T1, T2 or T3 plan and then get access to members-only pages. Payments go through **Stripe in test mode**. The payment code sits behind a gateway factory, so Paddle, PayPal, Razorpay, Paystack, Xendit and others can be added later.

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
npx wrangler d1 create memberhub_db          # paste the database_id into wrangler.jsonc
npm run db:migrate:remote
npx wrangler secret put STRIPE_SECRET_KEY
npx wrangler secret put STRIPE_WEBHOOK_SECRET
npx wrangler secret put ADMIN_KEY
npm run deploy
```

Then add a webhook endpoint in Stripe (Developers → Webhooks) at `https://<your-worker>.workers.dev/api/webhooks/stripe` with these events:

`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `invoice.paid`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded`

For the Stripe key, a restricted key (`rk_test_...`) is recommended. It needs write access to Products, Prices, Customers, Checkout Sessions, Subscriptions, Invoices, Coupons, Refunds, Billing Portal and Test Clocks.

## Checkout styles

The checkout page lets the buyer pick how Stripe's payment form is shown. Choose a style with the radio buttons, or link straight to one with `?ui=`, for example `/checkout?tier=t2&billing=yearly&ui=elements`.

| Style | `?ui=` | Stripe `ui_mode` | What the buyer sees |
|---|---|---|---|
| Hosted checkout | `hosted` | `hosted_page` | Redirect to checkout.stripe.com |
| Embedded checkout | `embedded` | `embedded_page` | Stripe's full checkout page inside this site |
| Stripe Elements | `elements` | `elements` | This site's own layout around Stripe's Payment Element |
| Inline checkout form | `inline` | `form` | Stripe's compact checkout form inline on this site |

Every style works for subscriptions and one-time payments. After payment, all of them return to `/thank-you`, and the order is recorded from the webhook. The three on-site styles need `STRIPE_PUBLISHABLE_KEY`, which is set in `wrangler.jsonc`. Plan changes between monthly and yearly don't show a payment form, because they charge the card on file.

The front-end code is in [src/components/gateways/StripeCheckout.astro](src/components/gateways/StripeCheckout.astro). A new gateway lists its own styles in `checkoutUis` and adds its renderer to [ClientCheckout.astro](src/components/gateways/ClientCheckout.astro).

## What Stripe receives

Each Checkout Session has `client_reference_id` set to our user ID, and its metadata holds `user_id`, `tier`, `billing` and `change_kind`. The same metadata is copied to the Subscription or PaymentIntent. Webhooks map Stripe objects back to users through the Stripe customer ID.

The admin page (`/admin?key=<ADMIN_KEY>`) lists users, subscriptions and orders, and can refund an order.

## Plan-change rules

- **Monthly or yearly to another monthly or yearly plan:** changes immediately. Stripe prorates: upgrades are charged the difference, and downgrades leave a credit that reduces the next invoices.
- **Monthly or yearly to installment or lifetime:** goes through a new checkout. The unused part of the current period is applied as a one-time discount, and the old subscription is canceled.
- **Lifetime or installment:** can only move up to a higher-tier lifetime plan. The amount already paid is credited.
- **Installment:** charged monthly by Stripe. After the 3rd payment the Stripe subscription is closed and access becomes lifetime.
- **Cancel:** for monthly and yearly plans, access lasts until the end of the period. You can resume before then.
- **Refund:** issued from the admin page or the Stripe dashboard. A full refund of the payment for the current plan revokes access.

### Testing renewals without waiting

In test mode, each customer is created on a Stripe **test clock**. On `/account`, **Advance test clock** moves time past the next renewal. Stripe then really charges the renewal or next installment and sends the webhooks, so recurring billing can be tested end to end.

## Adding another payment gateway

Payment code goes through the `PaymentGateway` interface ([src/lib/gateways/types.ts](src/lib/gateways/types.ts)), and instances are created by the factory in [src/lib/gateways/index.ts](src/lib/gateways/index.ts).

1. Create `src/lib/gateways/paddle.ts` with `class PaddleGateway implements PaymentGateway`.
2. Add `"paddle"` to `GatewayId` and register `paddle: () => new PaddleGateway()` in the factory.
3. In its `handleWebhook`, call the gateway-neutral ledger ([src/lib/ledger.ts](src/lib/ledger.ts)): `upsertSubscription`, `recordOrder`, `recordRefund`, `setSubscriptionStatus`.
4. Point the provider's webhooks at `/api/webhooks/paddle`, and set `PAYMENT_GATEWAY=paddle` to use it for new purchases.

Existing subscriptions keep using the gateway they were bought with.

## Design system and brand

- **Styles:** one stylesheet, [src/styles/global.css](src/styles/global.css) (tokens, buttons, cards, badges, forms, tables, app shell). Pages add scoped `<style>` blocks only for page-specific layout.
- **Layouts:** `Layout` (marketing), `AppLayout` (account, library, admin sidebar shell), `AuthLayout` (log in / sign up), `CheckoutLayout` (focused checkout).
- **Brand:** the logo mark is [public/brand/mark.svg](public/brand/mark.svg) (also `public/favicon.svg`), with a wordmark version in `public/brand/logo.svg`. PNG icons (`icon-512.png`, `apple-touch-icon.png`, `favicon-48.png`) are rendered from the SVG with sharp. The in-page version is `src/components/ui/Logo.astro`.
- **Stripe:** hosted and embedded checkout get `branding_settings` (MemberHub name, emerald button, Inter, rounded). The icon is sent only from a public https origin. Elements and the inline form get the same colours and font through Stripe.js appearance.
- **Photos:** the landing photographs in `public/images/` are AI-generated stand-ins.

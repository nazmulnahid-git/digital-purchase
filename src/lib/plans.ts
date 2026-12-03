export type Tier = "t1" | "t2" | "t3";
export type Billing = "monthly" | "yearly" | "installment" | "lifetime";

export interface TierInfo {
  name: string;
  rank: number;
  /** Short perks list (members area). */
  perks: string[];
  /** One line under the plan name on pricing cards. */
  tagline: string;
  /** Full feature list for pricing cards (first entry may be "Everything in X"). */
  features: string[];
}

export const TIERS: Record<Tier, TierInfo> = {
  t1: {
    name: "Starter", rank: 1,
    perks: ["Starter library", "Community access"],
    tagline: "The core library and the member community.",
    features: ["Starter library: courses and templates", "Member community and forums", "New lessons every month", "Cancel any time"],
  },
  t2: {
    name: "Pro", rank: 2,
    perks: ["Everything in Starter", "Pro library", "Monthly Q&A"],
    tagline: "The full course library plus a live Q&A each month.",
    features: ["Everything in Starter", "Pro library: advanced courses and toolkits", "Monthly live Q&A with recordings", "Downloadable project files"],
  },
  t3: {
    name: "Elite", rank: 3,
    perks: ["Everything in Pro", "Elite library", "1:1 call"],
    tagline: "Everything we publish, and time with an expert.",
    features: ["Everything in Pro", "Elite library: masterclasses and case files", "A 1:1 call with an expert", "Early access to new courses"],
  },
};

export const BILLINGS: Record<Billing, { label: string; rank: number }> = {
  monthly: { label: "Monthly", rank: 1 },
  yearly: { label: "Yearly", rank: 2 },
  installment: { label: "Lifetime (3 payments)", rank: 3 },
  lifetime: { label: "Lifetime", rank: 4 },
};

/** Installment plan = lifetime access paid in INSTALLMENT_COUNT monthly payments. */
export const INSTALLMENT_COUNT = 3;

/** Gateway price identifier, e.g. "t2_yearly" (used as the Stripe Price lookup_key). */
export const lookupKey = (tier: Tier, billing: Billing) => `${tier}_${billing}`;
export const parseLookupKey = (key: string | null | undefined): { tier: Tier; billing: Billing } | null => {
  const [tier, billing] = (key ?? "").split("_");
  return isTier(tier) && isBilling(billing) ? { tier, billing } : null;
};

export const isRecurring = (b: Billing) => b === "monthly" || b === "yearly";

/** Price in cents. For installment, this is the price of ONE installment. */
export const PRICES: Record<Tier, Record<Billing, number>> = {
  t1: { monthly: 900, yearly: 9000, installment: 4000, lifetime: 11900 },
  t2: { monthly: 1900, yearly: 19000, installment: 8000, lifetime: 23900 },
  t3: { monthly: 4900, yearly: 49000, installment: 20000, lifetime: 59900 },
};

export const isTier = (v: unknown): v is Tier => typeof v === "string" && v in TIERS;
export const isBilling = (v: unknown): v is Billing => typeof v === "string" && v in BILLINGS;

export const money = (cents: number) =>
  (cents < 0 ? "-$" : "$") + (Math.abs(cents) / 100).toFixed(2);

export function priceLabel(tier: Tier, billing: Billing): string {
  const p = money(PRICES[tier][billing]);
  switch (billing) {
    case "monthly": return `${p}/mo`;
    case "yearly": return `${p}/yr`;
    case "installment": return `${INSTALLMENT_COUNT} × ${p}`;
    case "lifetime": return `${p} once`;
  }
}

export const planName = (tier: string, billing: string) =>
  `${TIERS[tier as Tier]?.name ?? tier} · ${BILLINGS[billing as Billing]?.label ?? billing}`;

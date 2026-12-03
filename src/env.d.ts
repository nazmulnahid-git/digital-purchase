/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    user: import("./lib/auth").User | null;
    sub: import("./lib/ledger").Subscription | null;
    /** Highest tier the user can access right now. */
    tier: import("./lib/plans").Tier | null;
    ref: string | null;
  }
}

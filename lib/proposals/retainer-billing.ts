/**
 * Stripe engine for the custom retainer: month to month by default, or any cadence, ending never or
 * after a set number of payments.
 *
 * One Checkout takes the first payment and creates a normal subscription. Nothing here reads the
 * database and the Stripe client is passed in, so all of it runs against the test key
 * (scripts/stripe-test/prove-retainer.ts).
 */
import type Stripe from "stripe";
import { ensureOnceCoupon } from "@/lib/proposals/ninety-day-billing";

/** Carried on the Checkout Session and the subscription; how the webhook recognises a retainer. */
export const RETAINER_KIND = "retainer";

export type RetainerInterval = "week" | "month" | "year";

export interface RetainerCheckoutInput {
  customerId: string;
  proposalId: string;
  productName: string;
  currency: string;
  /** Price of one payment, in cents, before any one-off discount. */
  amountCents: number;
  interval: RetainerInterval;
  intervalCount: number;
  /** null = until cancelled. */
  termPayments: number | null;
  /** Taken off the first payment only, in cents. */
  oneOffDiscountCents: number;
  existingCouponId: string | null;
  successUrl: string;
  cancelUrl: string;
}

export type RetainerCheckout =
  | { state: "open"; url: string; couponId: string | null }
  /** The client has already been through Checkout for this proposal. Never open another. */
  | { state: "completed"; subscriptionId: string | null };

/** Every Checkout Session ever opened for one proposal. */
async function sessionsFor(stripe: Stripe, customerId: string, proposalId: string): Promise<Stripe.Checkout.Session[]> {
  const found: Stripe.Checkout.Session[] = [];
  for await (const s of stripe.checkout.sessions.list({ customer: customerId, limit: 100 })) {
    if (s.metadata?.proposal_id === proposalId) found.push(s);
  }
  return found;
}

/**
 * The one way a retainer Checkout is opened, at signing and from the pay link.
 *
 * A Checkout Session dies after 24 hours, so a client who signs today and pays on Monday needs a
 * fresh one. They must never have two live, or one after paying: each completed session is a
 * separate subscription charging the same card. So look first, and key creation on how many came
 * before, which makes two simultaneous clicks resolve to the same session.
 */
export async function openRetainerCheckout(stripe: Stripe, o: RetainerCheckoutInput): Promise<RetainerCheckout> {
  const previous = await sessionsFor(stripe, o.customerId, o.proposalId);
  const done = previous.find((s) => s.status === "complete");
  if (done) {
    return { state: "completed", subscriptionId: typeof done.subscription === "string" ? done.subscription : done.subscription?.id ?? null };
  }
  const live = previous.find((s) => s.status === "open" && s.url);
  if (live) return { state: "open", url: live.url!, couponId: o.existingCouponId };

  const price = await stripe.prices.create(
    {
      currency: o.currency,
      unit_amount: o.amountCents,
      recurring: { interval: o.interval, interval_count: o.intervalCount },
      product_data: { name: o.productName, metadata: { proposal_id: o.proposalId } },
    },
    { idempotencyKey: `retainer_price_${o.proposalId}_${o.amountCents}_${o.currency}_${o.interval}${o.intervalCount}` },
  );
  const couponId = await ensureOnceCoupon(stripe, o);
  const metadata = {
    proposal_id: o.proposalId,
    billing_kind: RETAINER_KIND,
    term_payments: o.termPayments == null ? "" : String(o.termPayments),
  };
  const session = await stripe.checkout.sessions.create(
    {
      customer: o.customerId,
      mode: "subscription",
      // The agreement says card. A bank debit can also fail days later, after the deal looks won.
      payment_method_types: ["card"],
      wallet_options: { link: { display: "never" } }, // Link would bring bank payments back in
      line_items: [{ price: price.id, quantity: 1 }],
      ...(couponId ? { discounts: [{ coupon: couponId }] } : {}),
      // Charge the currency that was signed. Stripe otherwise offers clients abroad their local one
      // at a floating rate, so a "$1,500 a month" retainer would cost something different each time.
      adaptive_pricing: { enabled: false },
      success_url: o.successUrl,
      cancel_url: o.cancelUrl,
      metadata,
      subscription_data: { metadata },
    },
    { idempotencyKey: `retainer_session_${o.proposalId}_${previous.length}` },
  );
  return { state: "open", url: session.url!, couponId };
}

/** Has the client already completed a Checkout for this proposal, whatever our own record says? */
export async function hasCompletedRetainerCheckout(stripe: Stripe, customerId: string, proposalId: string): Promise<boolean> {
  return (await sessionsFor(stripe, customerId, proposalId)).some((s) => s.status === "complete");
}

/** Close any unpaid Checkout, so a deal marked lost can no longer be paid. */
export async function expireRetainerCheckouts(stripe: Stripe, customerId: string, proposalId: string): Promise<number> {
  let expired = 0;
  for (const s of await sessionsFor(stripe, customerId, proposalId)) {
    if (s.status !== "open") continue;
    await stripe.checkout.sessions.expire(s.id);
    expired++;
  }
  return expired;
}

/**
 * When a fixed number of payments is used up: the instant payment N+1 would have been charged.
 *
 * Months are clamped the way Stripe clamps renewals (31 Jan, 28 Feb, 31 Mar), always counted from
 * the ORIGINAL anchor. A plain setMonth() overflows into the next month, which would put the end
 * after a renewal and let one extra charge through.
 */
export function retainerTermEnd(anchor: Date, interval: RetainerInterval, intervalCount: number, payments: number): Date {
  const periods = intervalCount * payments;
  const end = new Date(anchor);
  if (interval === "week") {
    end.setUTCDate(end.getUTCDate() + periods * 7);
    return end;
  }
  const day = end.getUTCDate();
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + (interval === "year" ? periods * 12 : periods));
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  return end;
}

/** Give a fixed-term subscription its end date. Checkout refuses one, so this must run after it.
 *  Safe to repeat: a subscription that already has an end is returned untouched. */
export async function applyRetainerTermEnd(stripe: Stripe, sub: Stripe.Subscription, termPayments: number): Promise<Stripe.Subscription> {
  if (sub.cancel_at || sub.cancel_at_period_end || sub.status === "canceled") return sub;
  const recurring = sub.items.data[0]?.price?.recurring;
  if (!recurring || recurring.interval === "day") throw new Error(`Subscription ${sub.id} has no week/month/year cadence`);
  const anchor = new Date((sub.billing_cycle_anchor ?? sub.start_date) * 1000);
  const end = retainerTermEnd(anchor, recurring.interval, recurring.interval_count, termPayments);
  return stripe.subscriptions.update(sub.id, { cancel_at: Math.floor(end.getTime() / 1000), proration_behavior: "none" });
}

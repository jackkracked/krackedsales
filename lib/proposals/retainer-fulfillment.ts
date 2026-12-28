/**
 * Database side of the custom retainer: opening the client's checkout, recording the first payment,
 * and ending the term. Stripe mechanics live in retainer-billing.ts.
 *
 * Several Stripe events describe the same first payment (checkout.session.completed, invoice.paid),
 * in any order. All of them call fulfillRetainerPayment(), and exactly one is told `claimed`, so
 * the receipt, onboarding tasks and commission event fire once.
 */
import type Stripe from "stripe";
import { and, count, eq, gt, isNotNull, isNull, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { localStripeInvoices, proposals } from "@/lib/db/schema";
import { firstPaymentDiscount, type BillingTerms } from "@/lib/proposals/billing";
import { postToSalesChannel, slackSafe } from "@/lib/proposals/slack-notify";
import {
  RETAINER_KIND, applyRetainerTermEnd, expireRetainerCheckouts, openRetainerCheckout,
  type RetainerInterval,
} from "@/lib/proposals/retainer-billing";

type ProposalRow = typeof proposals.$inferSelect;

export const isRetainerRow = (p: Pick<ProposalRow, "type" | "managementOption">): boolean =>
  p.type === "management" && p.managementOption === "retainer";

/** The link we store and email. It never expires, unlike the Stripe Checkout behind it. */
export const retainerPayUrl = (origin: string, token: string): string =>
  `${origin}/api/proposals/public/${token}/pay`;

const idOf = (v: string | { id: string } | null | undefined): string | null =>
  !v ? null : typeof v === "string" ? v : v.id;

/** Open (or reuse) the client's Checkout. Returns null when they have already paid. */
export async function startRetainerCheckout(stripe: Stripe, p: ProposalRow, origin: string): Promise<string | null> {
  let customerId = p.stripeCustomerId;
  if (!customerId) {
    const email = p.billingEmail ?? p.contactEmail;
    const customer = await stripe.customers.create(
      { name: p.contactName, ...(email ? { email } : {}), metadata: { ghl_contact_id: p.ghlContactId } },
      { idempotencyKey: `retainer_customer_${p.id}` },
    );
    customerId = customer.id;
    await db().update(proposals).set({ stripeCustomerId: customerId }).where(eq(proposals.id, p.id));
  }

  const checkout = await openRetainerCheckout(stripe, {
    customerId,
    proposalId: p.id,
    productName: p.title,
    currency: p.currency,
    amountCents: Math.round(p.totalAmount * 100),
    interval: (p.billingInterval ?? "month") as RetainerInterval,
    intervalCount: p.billingIntervalCount ?? 1,
    termPayments: p.termPayments,
    oneOffDiscountCents: Math.round(firstPaymentDiscount(p as unknown as BillingTerms) * 100),
    existingCouponId: p.stripeDiscountCouponId,
    successUrl: `${origin}/p/${p.token}?payment=success`,
    cancelUrl: `${origin}/p/${p.token}`,
  });
  if (checkout.state === "completed") return null;
  if (checkout.couponId && checkout.couponId !== p.stripeDiscountCouponId) {
    await db().update(proposals).set({ stripeDiscountCouponId: checkout.couponId }).where(eq(proposals.id, p.id));
  }

  // The deal may have been marked lost or paid by hand while Stripe was opening this.
  const [now] = await db().select({ status: proposals.status, paidAt: proposals.paidAt }).from(proposals).where(eq(proposals.id, p.id)).limit(1);
  if (now?.status !== "signed" || now.paidAt) {
    await expireRetainerCheckouts(stripe, customerId, p.id);
    return null;
  }
  return checkout.url;
}

export type RetainerPayment =
  | { handled: false }
  /** `claimed` is true for exactly one caller: the one that recorded the first payment. */
  | { handled: true; claimed: boolean; proposalId: string };

/**
 * Record a retainer payment. Safe to call for every event about the subscription, renewals included.
 * `moneyReceived` is false for a Checkout paid by a slow method (bank debit): the subscription is
 * linked and its end date set, and the deal is only won when the invoice clears.
 */
export async function fulfillRetainerPayment(stripe: Stripe, subscriptionId: string, moneyReceived: boolean): Promise<RetainerPayment> {
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const proposalId = sub.metadata?.proposal_id;
  if (sub.metadata?.billing_kind !== RETAINER_KIND || !proposalId) return { handled: false };

  const [p] = await db().select().from(proposals).where(eq(proposals.id, proposalId)).limit(1);
  if (!p || !isRetainerRow(p)) {
    // Ours, but its proposal is gone. Stop here: matching this money to whichever other deal has
    // the same price would mark the wrong client's proposal as paid.
    await postToSalesChannel(
      `:rotating_light: A payment arrived for retainer subscription ${sub.id}, but its proposal no longer exists. ` +
        `The client is still being billed. Cancel it in Stripe if that is wrong.`,
    ).catch(() => {});
    return { handled: true, claimed: false, proposalId };
  }

  if (p.stripeSubscriptionId && p.stripeSubscriptionId !== sub.id) {
    await postToSalesChannel(
      `:rotating_light: *${slackSafe(p.contactName)}* has TWO retainer subscriptions for one proposal (${p.stripeSubscriptionId} and ${sub.id}). ` +
        `They may be charged twice. Cancel and refund the extra one in Stripe.`,
    ).catch(() => {});
    return { handled: true, claimed: false, proposalId };
  }

  // The end date first: it is what stops a fixed-term client being charged for ever.
  let ended: Stripe.Subscription = sub;
  if (p.termPayments != null) ended = await setTermEnd(stripe, sub, p.termPayments, p.contactName);

  const link = {
    stripeSubscriptionId: sub.id,
    stripeCustomerId: idOf(sub.customer),
    ...(ended.cancel_at ? { endDate: new Date(ended.cancel_at * 1000) } : {}),
    updatedAt: new Date(),
  };
  if (!moneyReceived) {
    await db().update(proposals).set(link).where(and(eq(proposals.id, p.id), isNull(proposals.paidAt)));
    return { handled: true, claimed: false, proposalId };
  }

  // The claim. Lets one concurrent caller through, and never overrides a person: a deal marked lost,
  // or already marked paid by hand, does not match.
  const won = await db()
    .update(proposals)
    .set({
      ...link,
      // A single payment is settled in full; anything that keeps billing is a running retainer.
      status: p.termPayments === 1 ? "paid" : "active",
      paidAt: new Date(),
      contractStartAt: new Date(sub.start_date * 1000),
      firstMonthComplete: true,
    })
    .where(and(eq(proposals.id, p.id), eq(proposals.status, "signed"), isNull(proposals.paidAt)))
    .returning({ id: proposals.id });
  if (won.length === 0) await explainUnclaimed(p.id, sub.id, link);
  return { handled: true, claimed: won.length === 1, proposalId };
}

/** The payment was not a fresh win. Usually that is a renewal or a second event for the same
 *  payment, and there is nothing to do. The other cases are money a person must look at. */
async function explainUnclaimed(proposalId: string, subscriptionId: string, link: Partial<ProposalRow>): Promise<void> {
  const [p] = await db().select().from(proposals).where(eq(proposals.id, proposalId)).limit(1);
  if (!p) return;
  const closed = p.status === "lost" || p.status === "void";
  if (p.stripeSubscriptionId === subscriptionId && !closed) return;

  // Link it either way, so the subscription is never billing with nothing pointing at it.
  await db().update(proposals).set(link).where(and(eq(proposals.id, proposalId), isNull(proposals.stripeSubscriptionId)));
  await postToSalesChannel(
    closed
      ? `:rotating_light: *${slackSafe(p.contactName)}* paid a retainer that is marked ${p.status}. Refund and cancel ${subscriptionId} in Stripe, or reopen the deal.`
      : `:rotating_light: *${slackSafe(p.contactName)}* paid their retainer online after it was marked paid by hand, so they may have paid twice. ` +
        `Subscription ${subscriptionId} is live and will keep billing. Refund the duplicate payment if there is one.`,
  ).catch(() => {});
}

async function setTermEnd(stripe: Stripe, sub: Stripe.Subscription, termPayments: number, contactName: string): Promise<Stripe.Subscription> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await applyRetainerTermEnd(stripe, sub, termPayments);
    } catch (e) {
      console.error(`[retainer] end date attempt ${attempt}/3 for ${sub.id} failed:`, e);
    }
  }
  await postToSalesChannel(
    `:rotating_light: *${slackSafe(contactName)}*: their retainer should stop after ${termPayments} payment(s) but the end date could not be set on ${sub.id}. ` +
      `The daily check will retry. If this repeats, set it in Stripe.`,
  ).catch(() => {});
  return sub;
}

/** Keep `cancelledAt` in step with Stripe for a running open-ended retainer, including a change of
 *  mind. Pass the LIVE subscription: events can arrive out of order, and a stale one would undo a
 *  real cancellation. Fixed terms are skipped, since an end date is part of their deal, not churn. */
export async function syncRetainerCancellation(sub: Stripe.Subscription): Promise<void> {
  const ending = sub.cancel_at_period_end || sub.cancel_at != null;
  await db()
    .update(proposals)
    .set({ cancelledAt: ending ? new Date() : null, updatedAt: new Date() })
    .where(and(
      eq(proposals.stripeSubscriptionId, sub.id),
      eq(proposals.managementOption, "retainer"),
      eq(proposals.status, "active"),
      isNull(proposals.termPayments),
      ending ? isNull(proposals.cancelledAt) : isNotNull(proposals.cancelledAt),
    ));
}

/** The subscription is over. Returns false when it does not belong to a retainer. */
export async function endRetainer(sub: Stripe.Subscription): Promise<boolean> {
  const [p] = await db().select().from(proposals)
    .where(and(eq(proposals.stripeSubscriptionId, sub.id), eq(proposals.managementOption, "retainer"))).limit(1);
  if (!p) return false;
  if (!["active", "paid"].includes(p.status)) return true;

  if (p.termPayments != null) {
    const [{ n }] = await db().select({ n: count() }).from(localStripeInvoices).where(and(
      eq(localStripeInvoices.subscriptionId, sub.id),
      eq(localStripeInvoices.status, "paid"),
      gt(localStripeInvoices.amountPaid, 0),
    ));
    if (n < p.termPayments) {
      await db().update(proposals).set({ cancelledAt: p.cancelledAt ?? new Date(), updatedAt: new Date() }).where(eq(proposals.id, p.id));
      await postToSalesChannel(
        `:warning: *${slackSafe(p.contactName)}*'s fixed-term retainer ended early: ${n} of ${p.termPayments} payments were collected.`,
      ).catch(() => {});
      return true;
    }
  }
  await db().update(proposals).set({
    status: "completed",
    ...(p.termPayments == null ? { cancelledAt: p.cancelledAt ?? new Date() } : {}),
    updatedAt: new Date(),
  }).where(eq(proposals.id, p.id));
  return true;
}

/** A deal marked lost must not stay payable. */
export async function closeRetainerCheckout(stripe: Stripe, p: ProposalRow): Promise<number> {
  return isRetainerRow(p) && p.stripeCustomerId ? expireRetainerCheckouts(stripe, p.stripeCustomerId, p.id) : 0;
}

export interface RetainerSweep { checked: number; endDatesSet: string[]; paymentsRecovered: string[]; ended: string[]; errors: string[] }

/**
 * Daily safety net. Webhooks are logged before they are processed, so one that crashes is never
 * retried by Stripe. This finds what must not be missed: a fixed term with no end date (would bill
 * for ever), a client who paid while we still show them as unpaid, and one who has left.
 */
export async function sweepRetainers(stripe: Stripe, dryRun: boolean): Promise<RetainerSweep> {
  const out: RetainerSweep = { checked: 0, endDatesSet: [], paymentsRecovered: [], ended: [], errors: [] };
  const rows = await db().select().from(proposals).where(and(
    eq(proposals.managementOption, "retainer"),
    or(
      and(eq(proposals.status, "signed"), isNull(proposals.paidAt), isNotNull(proposals.stripeCustomerId)),
      and(eq(proposals.status, "active"), isNotNull(proposals.stripeSubscriptionId)),
      and(eq(proposals.status, "paid"), isNotNull(proposals.termPayments), isNotNull(proposals.stripeSubscriptionId)),
    ),
  ));
  for (const p of rows) {
    out.checked++;
    try {
      if (p.paidAt) {
        const sub = await stripe.subscriptions.retrieve(p.stripeSubscriptionId!);
        if (sub.status === "canceled") {
          if (p.status !== "active" || p.cancelledAt && p.termPayments != null) continue;
          if (!dryRun) await endRetainer(sub);
          out.ended.push(p.id);
          continue;
        }
        if (p.termPayments == null) {
          if (!dryRun) await syncRetainerCancellation(sub);
          continue;
        }
        if (sub.cancel_at || sub.cancel_at_period_end) continue;
        if (!dryRun) await applyRetainerTermEnd(stripe, sub, p.termPayments);
        out.endDatesSet.push(sub.id);
        continue;
      }
      const subs = await stripe.subscriptions.list({ customer: p.stripeCustomerId!, status: "active", limit: 100 });
      const mine = subs.data.find((s) => s.metadata?.proposal_id === p.id);
      if (!mine) continue;
      // Active is not proof of money: a bank debit can still be clearing.
      const invoices = await stripe.invoices.list({ subscription: mine.id, status: "paid", limit: 10 });
      if (!invoices.data.some((i) => i.amount_paid > 0)) continue;
      out.paymentsRecovered.push(p.id);
      if (dryRun) continue;
      const res = await fulfillRetainerPayment(stripe, mine.id, true);
      if (res.handled && res.claimed) {
        await postToSalesChannel(
          `:information_source: *${slackSafe(p.contactName)}* had paid their retainer but we missed the notification. It is now recorded. ` +
            `Their receipt email and onboarding tasks did NOT go out, so please do those by hand.`,
        ).catch(() => {});
      }
    } catch (e) {
      out.errors.push(`${p.id}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`[retainer sweep] ${p.id}:`, e);
    }
  }
  return out;
}

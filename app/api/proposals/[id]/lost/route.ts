import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { proposals, proposalInstalments } from "@/lib/db/schema";
import { and, eq } from "drizzle-orm";
import { getSessionUser } from "@/lib/auth/session";
import { stripe } from "@/lib/stripe/client";
import { WON_STATUSES } from "@/lib/proposals/status";
import { closerIdOf } from "@/lib/proposals/credit";
import { postToSalesChannel, slackSafe } from "@/lib/proposals/slack-notify";
import { hasCompletedRetainerCheckout } from "@/lib/proposals/retainer-billing";
import { closeRetainerCheckout, isRetainerRow } from "@/lib/proposals/retainer-fulfillment";

export const dynamic = "force-dynamic";

/**
 * POST /api/proposals/[id]/lost
 * Mark a proposal as lost with a required reason.
 * Voids any unpaid Stripe invoices tied to the proposal.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const body = await req.json();
  const { reason } = body;

  if (!reason || typeof reason !== "string" || reason.trim().length === 0) {
    return NextResponse.json(
      { error: "A reason is required to mark a proposal as lost" },
      { status: 400 }
    );
  }

  // Fetch the proposal
  const [proposal] = await db()
    .select()
    .from(proposals)
    .where(eq(proposals.id, id))
    .limit(1);

  if (!proposal) {
    return NextResponse.json({ error: "Proposal not found" }, { status: 404 });
  }
  // WHO MAY: an admin, whoever created it, or the deal's closer. This route voids Stripe
  // invoices; it used to accept any logged-in user on any proposal (proposal-roles review B4).
  if (!user.isActive) {
    return NextResponse.json({ error: "Account is deactivated" }, { status: 403 });
  }
  if (user.role !== "admin" && proposal.createdBy !== user.id && closerIdOf(proposal) !== user.id) {
    return NextResponse.json({ error: "Only an admin or the deal's closer can mark it lost" }, { status: 403 });
  }

  // Don't allow marking already-lost proposals
  if (proposal.status === "lost") {
    return NextResponse.json({ error: "Proposal is already marked as lost" }, { status: 400 });
  }

  // A deal that converted to cash cannot be "lost". This route VOIDS UNPAID STRIPE INVOICES, so
  // running it on a live or finished 90-day retainer would void real invoices and rewrite a won
  // deal as churn. "paid" was already effectively protected because the UI hides the action for
  // it; "active" and "completed" need it explicitly.
  if (WON_STATUSES.includes(proposal.status)) {
    return NextResponse.json(
      { error: "This proposal has been paid. Cancel the subscription in Stripe instead of marking it lost." },
      { status: 400 },
    );
  }

  // If the client paid but the notification was missed, we still show "signed". Marking that lost
  // would leave a live subscription charging a client nobody is serving.
  if (isRetainerRow(proposal) && proposal.stripeCustomerId && (await hasCompletedRetainerCheckout(stripe(), proposal.stripeCustomerId, id))) {
    return NextResponse.json({ error: "This client has already paid in Stripe. Cancel their subscription there first." }, { status: 409 });
  }

  // Void unpaid Stripe invoices
  const voidResults: string[] = [];

  try {
    // Void the main invoice if it exists and isn't paid
    if (proposal.stripeInvoiceId) {
      await voidInvoiceIfUnpaid(proposal.stripeInvoiceId, voidResults);
    }

    // Void instalment invoices that aren't paid
    const instalments = await db()
      .select()
      .from(proposalInstalments)
      .where(eq(proposalInstalments.proposalId, id));

    for (const inst of instalments) {
      if (inst.stripeInvoiceId && inst.status !== "paid") {
        await voidInvoiceIfUnpaid(inst.stripeInvoiceId, voidResults);
      }
    }

    // Cancel subscription if exists
    if (proposal.stripeSubscriptionId) {
      try {
        await stripe().subscriptions.cancel(proposal.stripeSubscriptionId);
        voidResults.push(`subscription:${proposal.stripeSubscriptionId}`);
      } catch {
        // Subscription may already be cancelled
      }
    }
  } catch (err) {
    console.error("[proposals/lost] Stripe void error (non-blocking):", err);
    // Continue — marking as lost is more important than voiding
  }

  // Update proposal
  const now = new Date();
  const [updated] = await db()
    .update(proposals)
    .set({
      status: "lost",
      lostAt: now,
      lostReason: reason.trim(),
      lostBy: user.name,
      updatedAt: now,
    })
    // A payment can land while the invoices above are being voided. Never bury it.
    .where(and(eq(proposals.id, id), eq(proposals.status, proposal.status)))
    .returning();
  if (!updated) {
    return NextResponse.json({ error: "This proposal changed while you were marking it lost (it may have just been paid). Refresh and check." }, { status: 409 });
  }

  // After the status change, so the pay link can no longer reopen what this closes.
  try {
    const closed = await closeRetainerCheckout(stripe(), proposal);
    if (closed > 0) voidResults.push(`checkout:${closed}`);
  } catch (err) {
    console.error("[proposals/lost] could not close the open checkout:", err);
    await postToSalesChannel(
      `:warning: *${slackSafe(proposal.contactName)}* was marked lost, but their Stripe checkout could not be closed. It can still be paid for up to 24 hours.`,
    ).catch(() => {});
  }

  return NextResponse.json({
    proposal: updated,
    voided: voidResults,
  });
}

async function voidInvoiceIfUnpaid(invoiceId: string, results: string[]) {
  try {
    const invoice = await stripe().invoices.retrieve(invoiceId);
    // Only void if open or draft (not paid, void, or uncollectible)
    if (invoice.status === "open" || invoice.status === "draft") {
      await stripe().invoices.voidInvoice(invoiceId);
      results.push(`invoice:${invoiceId}`);
    }
  } catch {
    // Invoice may not exist or already voided
  }
}

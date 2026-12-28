import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { proposals } from "@/lib/db/schema";
import { hasStripe, stripe } from "@/lib/stripe/client";
import { APP_ORIGIN } from "@/lib/proposals/origin";
import { isRetainerRow, startRetainerCheckout } from "@/lib/proposals/retainer-fulfillment";
import { claimNotification } from "@/lib/notifications/claim";
import { postToSalesChannel, slackSafe } from "@/lib/proposals/slack-notify";

export const dynamic = "force-dynamic";

/**
 * GET /api/proposals/public/[token]/pay
 *
 * The client's payment link for a signed retainer. Stripe's own Checkout link dies after 24 hours;
 * this one always leads to a working page. Opening it charges nothing, so an email scanner
 * following it is harmless. Anything not waiting for its first payment goes to the proposal page,
 * which already explains every other state.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const page = NextResponse.redirect(`${APP_ORIGIN}/p/${encodeURIComponent(token)}`, 303);

  const [p] = await db().select().from(proposals).where(eq(proposals.token, token)).limit(1);
  if (!p || !isRetainerRow(p) || p.status !== "signed" || p.paidAt || p.stripeSubscriptionId || !hasStripe()) return page;

  try {
    const url = await startRetainerCheckout(stripe(), p, APP_ORIGIN);
    return url ? NextResponse.redirect(url, 303) : page;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[proposal pay] ${p.id}:`, message);
    // Once per proposal per hour: a refresh loop or link scanner must not flood the channel.
    if (await claimNotification(p.id, "retainer_pay_failed", new Date().toISOString().slice(0, 13)).catch(() => false)) {
      await postToSalesChannel(`:warning: *${slackSafe(p.contactName)}* tried to pay their retainer but the payment page would not open. Check their proposal and the server log.`).catch(() => {});
    }
    return page;
  }
}

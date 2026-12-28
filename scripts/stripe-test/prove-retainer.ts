/**
 * Prove custom retainers against real Stripe (TEST KEY ONLY), using the shipped engine.
 * Part A: Checkout. One live session, reused, never reopened once expired sessions pile up wrongly.
 * Part B: Test Clocks. Exact charges, dates and stops for each shape. Clocks run in parallel.
 * Run: ./node_modules/.bin/tsx scripts/stripe-test/prove-retainer.ts
 */
import { readFileSync } from "node:fs";
import Stripe from "stripe";
import { openRetainerCheckout, expireRetainerCheckouts, applyRetainerTermEnd, type RetainerInterval } from "../../lib/proposals/retainer-billing";
import { ensureOnceCoupon } from "../../lib/proposals/ninety-day-billing";

const key = readFileSync(".env.verify", "utf8").match(/^STRIPE_TEST_SECRET_KEY=["']?([^"'\n]+)/m)?.[1]?.trim();
if (!key?.startsWith("sk_test_")) { console.log("REFUSING: not a test key"); process.exit(1); }
const stripe = new Stripe(key, { apiVersion: "2026-04-22.dahlia", maxNetworkRetries: 4 });
let fails = 0, n = 0;
const ok = (name: string, c: boolean, x: unknown = "") => { n++; if (!c) fails++; console.log(`  ${c ? "PASS" : "FAIL"}  ${name}${x !== "" ? "  -> " + x : ""}`); };
const run = Date.now().toString(36);
const ts = (d: string) => Math.floor(new Date(d).getTime() / 1000);
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function checkoutProofs() {
  const customer = await stripe.customers.create({ name: "ZZTEST retainer", email: "zztest@example.com" });
  const input = {
    customerId: customer.id, proposalId: `zz_${run}`, productName: "ZZTEST Management Retainer", currency: "usd",
    amountCents: 150000, interval: "month" as const, intervalCount: 1, termPayments: null,
    oneOffDiscountCents: 25000, existingCouponId: null, successUrl: "https://example.com/ok", cancelUrl: "https://example.com/no",
  };
  // Two simultaneous clicks.
  const [a, b] = await Promise.all([openRetainerCheckout(stripe, input), openRetainerCheckout(stripe, input)]);
  ok("two simultaneous clicks give one checkout", a.state === "open" && b.state === "open" && a.url === b.url);
  const list = async () => (await stripe.checkout.sessions.list({ customer: customer.id })).data;
  let s = await list();
  ok("one session exists", s.length === 1, s.length);
  ok("it is a subscription for the retainer price", s[0].mode === "subscription" && s[0].amount_subtotal === 150000);
  ok("charged in the signed currency only", s[0].currency === "usd" && s[0].adaptive_pricing?.enabled === false);
  ok("first payment shows the one-off discount", s[0].amount_total === 125000, s[0].amount_total);
  const again = await openRetainerCheckout(stripe, input);
  ok("reopening reuses it", again.state === "open" && a.state === "open" && again.url === a.url);
  ok("expire closes it", (await expireRetainerCheckouts(stripe, customer.id, input.proposalId)) === 1);
  const fresh = await openRetainerCheckout(stripe, { ...input, existingCouponId: a.state === "open" ? a.couponId : null });
  s = await list();
  ok("an expired link is replaced by a working one", fresh.state === "open" && a.state === "open" && fresh.url !== a.url && s.filter((x) => x.status === "open").length === 1);
  ok("the discount is not stacked", s.every((x) => x.amount_total === 125000));
  ok("another proposal is unaffected", (await openRetainerCheckout(stripe, { ...input, proposalId: `zz2_${run}`, oneOffDiscountCents: 0 })).state === "open");
  await stripe.customers.del(customer.id);
}

interface Case { name: string; start: string; amount: number; interval: RetainerInterval; count: number; payments: number | null; discount?: number; until: string; expect: [string, number][] }

async function clockProof(c: Case) {
  const clock = await stripe.testHelpers.testClocks.create({ frozen_time: ts(c.start), name: `zz ${c.name}`.slice(0, 60) });
  const lines: [string, boolean, unknown][] = [];
  try {
    const customer = await stripe.customers.create({ name: `ZZTEST ${c.name}`, test_clock: clock.id });
    const pm = await stripe.paymentMethods.attach("pm_card_visa", { customer: customer.id });
    await stripe.customers.update(customer.id, { invoice_settings: { default_payment_method: pm.id } });
    const price = await stripe.prices.create({ currency: "usd", unit_amount: c.amount, recurring: { interval: c.interval, interval_count: c.count }, product_data: { name: "ZZTEST" } });
    const coupon = await ensureOnceCoupon(stripe, { oneOffDiscountCents: c.discount ?? 0, currency: "usd", proposalId: `${clock.id}` });
    // What Checkout creates: a plain subscription charged now, no end date.
    let sub = await stripe.subscriptions.create({ customer: customer.id, items: [{ price: price.id }], ...(coupon ? { discounts: [{ coupon }] } : {}) });
    if (c.payments != null) {
      sub = await applyRetainerTermEnd(stripe, sub, c.payments);
      const twice = await applyRetainerTermEnd(stripe, sub, c.payments);
      lines.push(["end date is stable when applied twice", twice.cancel_at === sub.cancel_at, iso(sub.cancel_at!)]);
    }
    // A clock may only jump two billing periods at a time.
    let now = ts(c.start);
    const target = ts(c.until);
    const step = (c.interval === "week" ? 7 * c.count : c.interval === "month" ? 28 * c.count : 365 * c.count) * 86400 * 2;
    while (now < target) {
      now = Math.min(now + step, target);
      await stripe.testHelpers.testClocks.advance(clock.id, { frozen_time: now });
      for (;;) {
        const st = (await stripe.testHelpers.testClocks.retrieve(clock.id)).status;
        if (st === "ready") break;
        if (st === "internal_failure") throw new Error("test clock failed");
        await sleep(500);
      }
    }
    const invoices = (await stripe.invoices.list({ subscription: sub.id, limit: 100 })).data.sort((x, y) => x.created - y.created);
    const got = invoices.map((i) => `${iso(i.created)} $${i.amount_paid / 100}`).join(", ");
    const want = c.expect.map(([d, a]) => `${d} $${a}`).join(", ");
    lines.push(["charges are exactly right", got === want, got === want ? got : `got ${got} | want ${want}`]);
    const end = await stripe.subscriptions.retrieve(sub.id);
    lines.push([c.payments == null ? "still running" : "stopped by itself", end.status === (c.payments == null ? "active" : "canceled"), end.status]);
  } finally {
    await stripe.testHelpers.testClocks.del(clock.id).catch(() => {});
  }
  console.log(`\n${c.name}`);
  for (const [name, good, x] of lines) ok(name, good, x as string);
}

const cases: Case[] = [
  { name: "Month to month from the 31st, $250 off the first", start: "2027-01-31T12:00:00Z", amount: 150000, interval: "month", count: 1, payments: null, discount: 25000, until: "2027-06-15T00:00:00Z",
    expect: [["2027-01-31", 1250], ["2027-02-28", 1500], ["2027-03-31", 1500], ["2027-04-30", 1500], ["2027-05-31", 1500]] },
  { name: "Three monthly payments from the 31st", start: "2027-08-31T12:00:00Z", amount: 150000, interval: "month", count: 1, payments: 3, until: "2028-01-15T00:00:00Z",
    expect: [["2027-08-31", 1500], ["2027-09-30", 1500], ["2027-10-31", 1500]] },
  { name: "One payment covering six months", start: "2027-01-05T12:00:00Z", amount: 900000, interval: "month", count: 6, payments: 1, until: "2027-08-15T00:00:00Z",
    expect: [["2027-01-05", 9000]] },
  { name: "Four payments, every two weeks", start: "2027-01-05T12:00:00Z", amount: 50000, interval: "week", count: 2, payments: 4, until: "2027-04-01T00:00:00Z",
    expect: [["2027-01-05", 500], ["2027-01-19", 500], ["2027-02-02", 500], ["2027-02-16", 500]] },
];

(async () => {
  const results = await Promise.allSettled([checkoutProofs(), ...cases.map(clockProof)]);
  for (const r of results) if (r.status === "rejected") { fails++; console.log("  FAIL  crashed:", r.reason?.message ?? r.reason); }
  console.log(`\n${n} checks. FAILURES: ${fails}`);
  process.exit(fails ? 1 : 0);
})();

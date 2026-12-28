/** Pure proofs for custom retainers: wording, money, contract clause, end dates, and that no other
 *  deal type moved. Run: ./node_modules/.bin/tsx scripts/prove-retainer-terms.ts */
import { clientSentence, discountInfo, discountSentence, priceSuffix, amountBlockLabel, fullTermTotal, billingModel, billingAnchor, managementSchedule, termWindow, signupCharge, billingPeriodLabel, type BillingTerms } from "../lib/proposals/billing";
import { applyRetainerTerms } from "../lib/proposals/retainer-terms";
import { retainerTermEnd } from "../lib/proposals/retainer-billing";
import { MANAGEMENT_DEFAULTS, markdownToPlain } from "../lib/proposals/content";

let n = 0, fails = 0;
const ok = (name: string, c: boolean, x: unknown = "") => { n++; if (!c) { fails++; console.log("  FAIL ", name, x); } };
const mk = (o: Partial<BillingTerms> = {}): BillingTerms => ({ type: "management", paymentStructure: "subscription", totalAmount: 1500, currency: "usd", billingInterval: "month", billingIntervalCount: 1, autoRenew: true, managementOption: "retainer", autoRebillMode: "none", startDate: "2026-12-29T12:00:00Z", ...o });
const fmt = (x: number) => "$" + x.toLocaleString("en-US");
const TERMS = MANAGEMENT_DEFAULTS.terms;
const BANNED = /90[ -]?day|sprint|one[ -]?time|every 30 days/i;

const m2m = mk();
const once = mk({ discountScope: "first_payment", discountType: "fixed", discountValue: 250, listAmount: 1500 });
const recurringDisc = mk({ totalAmount: 1350, listAmount: 1500, discountType: "percent", discountValue: 10, discountScope: "recurring" });
const six = mk({ termPayments: 6, autoRenew: false });
const single = mk({ termPayments: 1, autoRenew: false, billingIntervalCount: 6, totalAmount: 9000 });
const biweekly = mk({ billingInterval: "week", billingIntervalCount: 2 });
const quarterly = mk({ billingIntervalCount: 3 });
const yearly = mk({ billingInterval: "year" });
const all = { m2m, once, recurringDisc, six, single, biweekly, quarterly, yearly };

for (const [k, p] of Object.entries(all)) {
  const text = [clientSentence(p), amountBlockLabel(p), priceSuffix(p), discountSentence(p, fmt) ?? "", applyRetainerTerms(TERMS, p)].join("\n");
  ok(`${k}: banned wording`, !BANNED.test(text), text.match(BANNED)?.[0]);
  ok(`${k}: no undefined/NaN`, !/undefined|NaN|null/.test(text));
  ok(`${k}: never a 90-day schedule`, managementSchedule(p) === null);
  ok(`${k}: headline is one payment`, fullTermTotal(p) === p.totalAmount);
  ok(`${k}: no date printed before payment`, billingAnchor(p) === null && termWindow(p) === null && !/2026/.test(clientSentence(p)));
  ok(`${k}: real start printed after payment`, clientSentence({ ...p, contractStartAt: "2027-01-05T15:00:00Z" }).includes("5 Jan 2027"));
  ok(`${k}: rest of contract intact`, ["Pause & Termination Policy", "30 days' written notice", "Governing Law", "Privacy & Confidentiality"].every((t) => applyRetainerTerms(TERMS, p).includes(t)));
  ok(`${k}: exactly one term clause`, applyRetainerTerms(TERMS, p).split("**Term & Renewal**").length === 2);
}
ok("m2m label", amountBlockLabel(m2m) === "Monthly Retainer" && priceSuffix(m2m) === "/mo" && billingModel(m2m) === "monthly_recurring");
ok("m2m sentence", clientSentence(m2m) === "Billed monthly with no end date. Your first payment is taken when you sign, then on the same date each month until you cancel with 30 days' written notice.", clientSentence(m2m));
ok("m2m clause", applyRetainerTerms(TERMS, m2m).includes("month-to-month basis") && applyRetainerTerms(TERMS, m2m).includes("same date each month"));
ok("only m2m says month-to-month", [six, single, biweekly, quarterly, yearly].every((p) => !/month-to-month/.test(applyRetainerTerms(TERMS, p))));
ok("clause idempotent", Object.values(all).every((p) => applyRetainerTerms(applyRetainerTerms(TERMS, p), p) === applyRetainerTerms(TERMS, p)));
ok("clause added when template lacks it", applyRetainerTerms("**Other**\n\nText", six).includes("6 payments") && applyRetainerTerms("**Other**\n\nText", six).includes("**Other**"));
ok("once: signup is 1250", signupCharge(once) === 1250 && clientSentence(once).includes("$1,250") && clientSentence(once).includes("then $1,500"));
ok("once: no strike-through, but explained", discountInfo(once) === null && !!discountSentence(once, fmt)?.includes("$250"));
ok("recurring discount shows list and price", discountInfo(recurringDisc)?.listAmount === 1500 && discountInfo(recurringDisc)?.saved === 150 && signupCharge(recurringDisc) === 1350);
ok("six: total", clientSentence(six).includes("6 payments, $9,000 in total"));
ok("six + once: total nets the discount", clientSentence({ ...once, termPayments: 6 }).includes("$8,750 in total"));
ok("single: one payment", clientSentence(single).startsWith("One payment of $9,000 covering 6 months"), clientSentence(single));
ok("price periods", billingPeriodLabel(m2m) === "per month" && billingPeriodLabel(biweekly) === "per 2 weeks");
ok("markdown to plain", markdownToPlain("## Email\n\n- **Weekly** campaigns, month-to-month\n- *Pop-up* [tests](https://x.co)\n\n---\n\nDone") === "Email\n\n• Weekly campaigns, month-to-month\n• Pop-up tests\n\nDone", JSON.stringify(markdownToPlain("## Email\n\n- **Weekly** campaigns, month-to-month\n- *Pop-up* [tests](https://x.co)\n\n---\n\nDone")));

const end = (d: string, i: "week" | "month" | "year", c: number, k: number) => retainerTermEnd(new Date(d), i, c, k).toISOString();
ok("end 31 Jan x1 clamps", end("2027-01-31T10:20:30Z", "month", 1, 1) === "2027-02-28T10:20:30.000Z");
ok("end 31 Jan x2 returns to 31", end("2027-01-31T10:20:30Z", "month", 1, 2) === "2027-03-31T10:20:30.000Z");
ok("end 31 Aug x3", end("2026-08-31T00:00:00Z", "month", 1, 3) === "2026-11-30T00:00:00.000Z");
ok("end leap year", end("2028-02-29T00:00:00Z", "year", 1, 1) === "2029-02-28T00:00:00.000Z");
ok("end 2-weekly x3", end("2026-12-29T00:00:00Z", "week", 2, 3) === "2027-02-09T00:00:00.000Z");

// Everything that is not a retainer, word for word as before this change (captured from main).
const legacy = mk({ managementOption: null, autoRebillMode: null });
ok("legacy retainer wording unchanged", clientSentence(legacy) === "Billed monthly, starting 29 Dec 2026. Renews automatically until you cancel.");
ok("legacy ignores termPayments", clientSentence({ ...legacy, termPayments: 6 }) === clientSentence(legacy));
ok("upfront unchanged", clientSentence(mk({ managementOption: "upfront" })) === "One payment of $4,500 covering the full 90-day term (29 Dec 2026 – 29 Mar 2027). No further charges.");
ok("spread unchanged", managementSchedule(mk({ managementOption: "spread" }))?.length === 3 && fullTermTotal(mk({ managementOption: "spread" })) === 4500);
ok("project unchanged", clientSentence(mk({ type: "project", paymentStructure: "single", managementOption: null })) === "One-time payment.");
ok("other contracts untouched", [legacy, mk({ managementOption: "spread" }), mk({ type: "project" })].every((p) => applyRetainerTerms(TERMS, p) === TERMS));

console.log(`${n} checks. FAILURES: ${fails}`);
for (const [k, p] of Object.entries(all)) console.log(`  ${k.padEnd(14)} ${amountBlockLabel(p)} | ${fmt(fullTermTotal(p))}${priceSuffix(p)} | ${clientSentence(p)}`);
process.exit(fails ? 1 : 0);

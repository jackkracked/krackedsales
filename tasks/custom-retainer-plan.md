# Custom retainer terms (month to month + any cadence)

Created 2026-12-29. Owner: Jack, for Gage. DEPLOYED 2026-12-29 (dpl_Hb7CePNTnU74HfsKg8qH7Qf3Npsr), migration 0066 applied.

Gage: "for management we need a retainer that is month to month and has no wording of onetime payment
or 90 day sprint ... No end date, we will only end if client gives us notice according to clause."

## Decisions (Jack, 2026-12-29)
1. Scope: month to month (default) PLUS custom terms: any billing frequency, ending never or after a
   set number of payments. The Term & Renewal clause is reworded to match anything not month to month.
2. Charged on the same date each month (12 a year). "(every 30 days)" is removed on these deals only.
3. First payment is always taken at signing. No future-dated start: Stripe shows those as a free trial.
4. 90-day deals, projects, and every existing proposal/subscription are unchanged.

## Design
- `management_option = 'retainer'` is the explicit marker. NULL stays "legacy", so old rows never move.
- `term_payments` (0066, additive, nullable): NULL = until cancelled, N = stops after N payments.
- lib/proposals/billing.ts: wording + maths. lib/proposals/retainer-billing.ts: Stripe, injected client.
  lib/proposals/retainer-fulfillment.ts: DB state, one atomic claim so receipt/onboarding fire once.
- /api/proposals/public/[token]/pay: durable pay link. Checkout Sessions die after 24h; this makes a
  fresh one when needed and never a second live one, or any once paid.

## Steps
- [x] 1 Wording + maths, clause rewriter, pure proofs
- [x] 2 Migration 0066 (dry run only until Jack says go)
- [x] 3 Stripe engine + Test Clock proof
- [x] 4 Sign, pay link, webhook, reconcile cron
- [x] 5 Shared PDF input (receipt PDF was printing the wrong terms)
- [x] 6 Builder UI, client page, detail panel; polish + harden
- [x] 7 Staff review, Gate 5 security, Gate 6 data
- [x] 8 Jack's go: migrate, deploy, verify

## Outcome (2026-12-29)
- Proofs: scripts/prove-retainer-terms.ts 88/88; scripts/stripe-test/prove-retainer.ts 21/21 on Test Clocks
  (month to month from the 31st, 3 payments, one 6-month payment, 2-weekly x4); 90-day date, discount and
  status suites unchanged and passing. 55/55 end to end through the real routes on a throwaway local
  database, plus one real card payment on Stripe's test Checkout.
- Reviews: staff (1 blocker, 6 should-fix) and security/data (2 high, 5 medium, 5 low), all fixed or listed here.
- Card only, signed currency only: Stripe otherwise offers local currencies at a floating rate, Cash App
  and bank debits. 90-day checkouts still use the account defaults; not changed.
- Fixed on the way: customer+amount fallback and renewals could mark another deal paid; receipt PDF printed
  placeholder terms, and upfront receipts showed one month instead of the 90-day total; editing a draft
  dropped a first-payment discount; a proposal could be marked lost over a payment that had just landed;
  the builder's review step described 90-day deals as auto-renewing monthly.
- Commission on a retainer counts ONE payment, as 90-day and old retainers already do. Jack to confirm.

## Deploy order (migration FIRST: the code names the column in every proposal query)
1. node scripts/apply-0066-retainer-term-payments.mjs --apply
2. vercel --prod with a valid team token (never 13:00-13:59 UTC)
3. Check production: /proposals loads, a client link opens, then push main.

## Follow-up (2026-12-29, Gage): scope is written freely
Custom retainers have no email/pop-up counts or line lists. The rep writes the scope (markdown in
service_description) in the builder or on the draft page. Sending is refused while it is empty.
90-day packages keep their counts. No migration.

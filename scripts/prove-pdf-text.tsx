/**
 * Renders the agreement PDF for every deal type and checks the money reads properly.
 * To prove a change leaves other deals alone, run it with a file argument on both versions and diff:
 *   ./node_modules/.bin/tsx scripts/prove-pdf-text.tsx /tmp/after.txt
 */
import React from "react";
import zlib from "node:zlib";
import { writeFileSync } from "node:fs";
import { renderToBuffer } from "@react-pdf/renderer";
import { AgreementPdf, type ProposalForPdf } from "../lib/pdf/agreement-pdf";
import { MANAGEMENT_DEFAULTS as M, PROJECT_DEFAULTS as P } from "../lib/proposals/content";

/** The text drawn on the pages, in order. A line can be drawn in pieces, so compare with has(). */
function pdfText(pdf: Buffer): string {
  const lines: string[] = [];
  for (const stream of pdf.toString("latin1").matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let body: string;
    try { body = zlib.inflateSync(Buffer.from(stream[1], "latin1")).toString("latin1"); } catch { continue; }
    for (const run of body.matchAll(/\[(.*?)\] TJ/g)) {
      lines.push([...run[1].matchAll(/<([0-9a-f]*)>/g)].map((h) => Buffer.from(h[1], "hex").toString("latin1")).join(""));
    }
  }
  return lines.join("\n");
}

/** Is this price on the page, whole? Ignores where the PDF happened to break the run. */
const has = (text: string, price: string) => {
  const flat = text.replace(/\s/g, ""), want = price.replace(/\s/g, "");
  return flat.includes(want);
};

const base: ProposalForPdf = {
  id: "x", title: "T", type: "management", contactName: "C", contactEmail: null, totalAmount: 1500, currency: "usd",
  serviceDescription: "Emails: 4\nPop-ups: 1", paymentStructure: "subscription", billingInterval: "month", billingIntervalCount: 1,
  autoRenew: true, startDate: "2026-08-10T12:00:00Z", endDate: null, signedAt: "2026-08-10T12:00:00Z", instalments: [],
  agreementTerms: M.terms, acceptance: M.acceptance, scopeIntro: M.scopeIntro, serviceLabel: M.serviceLabel,
};
const deliverables = { packageId: "core", packageName: "Core", emails: 18, popUps: 3, items: [{ id: "a", label: "Call", group: "included" as const, order: 0 }] };
const inst = (n: number) => ({ id: String(n), instalmentNumber: n, amount: 750, dueDate: "2026-09-10T12:00:00Z", status: "pending" });
const project = { ...base, type: "project", paymentStructure: "single", scopeIntro: P.scopeIntro, agreementTerms: P.terms };

const cases: Record<string, [ProposalForPdf, string]> = {
  "legacy retainer": [base, "$1,500/mo"],
  "legacy quarterly": [{ ...base, billingIntervalCount: 3 }, "$1,500 / 3 months"],
  "90-day upfront": [{ ...base, managementOption: "upfront", autoRenew: false, deliverables }, "$4,500"],
  "90-day spread, first-payment discount": [{ ...base, managementOption: "spread", autoRenew: false, deliverables, discountScope: "first_payment", discountType: "fixed", discountValue: 250, listAmount: 1500 }, "$4,250"],
  "project single": [project, "$1,500"],
  "project without scope text": [{ ...project, scopeIntro: null }, "$1,500"],
  "project instalments": [{ ...project, paymentStructure: "instalment", instalments: [inst(1), inst(2)] }, "$1,500"],
};
const retainer: ProposalForPdf = { ...base, managementOption: "retainer", serviceDescription: "## Email\n\n- **Weekly** help\n\nSee *our* [notes](https://x.co)" };

void (async () => {
  let fails = 0;
  const check = (name: string, good: boolean, detail = "") => { if (!good) fails++; console.log(`  ${good ? "PASS" : "FAIL"}  ${name}${detail && `  -> ${detail}`}`); };
  const render = async (p: ProposalForPdf) => pdfText(await renderToBuffer(<AgreementPdf proposal={p} />));
  const texts = await Promise.all(Object.entries(cases).map(async ([name, [p, price]]) => {
    const text = await render(p);
    check(`${name}: ${price}`, has(text, price) && !/\d\$(?!\d)|undefined|NaN/.test(text.replace(/\n/g, " ")));
    return `=== ${name}\n${text}`;
  }));
  const r = await render(retainer);
  check("custom retainer: price", has(r, "$1,500/mo") && !/\d\$(?!\d)/.test(r));
  check("custom retainer: written scope, no raw markdown", /Weekly/.test(r) && /notes/.test(r) && !/##|\*|\]\(/.test(r));
  if (process.argv[2]) writeFileSync(process.argv[2], texts.join("\n"));
  console.log(`FAILURES: ${fails}`);
  process.exit(fails ? 1 : 0);
})();

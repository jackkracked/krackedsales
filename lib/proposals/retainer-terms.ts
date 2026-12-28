/**
 * Makes the contract's Term & Renewal clause say what a custom retainer actually bills.
 *
 * The standard clause is written for a month-to-month deal charged "every 30 days". A retainer
 * charges on the same DATE each month, so that phrase goes; any other cadence or a fixed number of
 * payments needs the clause rewritten, or the client signs terms that contradict the price.
 *
 * Only this clause is touched. Notice, privacy, sale terms and any admin edits elsewhere in the
 * template are kept word for word.
 */
import { isMonthToMonth, isRetainer, cadencePhrase, periodPhrase, type BillingTerms } from "@/lib/proposals/billing";

const HEADING = "**Term & Renewal**";
const ADDITIONAL_SERVICES =
  "If the Client wishes to initiate any additional services during a billing period, a separate invoice will be issued based on the additional scope pricing as mutually agreed upon by both parties.";

function clauseFor(p: BillingTerms): string {
  const period = periodPhrase(p.billingInterval, p.billingIntervalCount);
  const cadence = cadencePhrase(p.billingInterval, p.billingIntervalCount);
  if (p.termPayments === 1) {
    return `This Agreement covers a fixed term of **${/^\d/.test(period) ? period : `one ${period}`}**, starting on the date of the Client's payment, and is paid in full by that single payment. It does not renew automatically.`;
  }
  if (p.termPayments != null) {
    return `This Agreement runs for a fixed term of **${p.termPayments} payments**, billed **${cadence}** starting on the date of the Client's first payment. Billing ends after the final payment. It does not renew automatically.`;
  }
  return `This Agreement has **no fixed end date**. Services and billing will **automatically renew ${cadence}**, starting on the date of the Client's first payment, unless terminated in accordance with the Pause & Termination Policy.`;
}

export function applyRetainerTerms(terms: string, p: BillingTerms): string {
  if (!isRetainer(p)) return terms;

  const start = terms.indexOf(HEADING);
  if (start === -1) {
    // An admin removed or renamed the clause. The billing terms must still be in the contract.
    return `${HEADING}\n\n${isMonthToMonth(p) ? monthToMonthClause() : clauseFor(p)}\n\n${ADDITIONAL_SERVICES}\n\n---\n\n${terms}`;
  }
  const bodyStart = start + HEADING.length;
  const rule = terms.indexOf("\n---", bodyStart);
  const end = rule === -1 ? terms.length : rule;
  const section = terms.slice(bodyStart, end);

  const next = isMonthToMonth(p)
    ? section.replace(/\s*\(every 30 days\)/gi, " on the same date each month")
    : `\n\n${clauseFor(p)}\n\n${ADDITIONAL_SERVICES}\n`;
  return terms.slice(0, bodyStart) + next + terms.slice(end);
}

function monthToMonthClause(): string {
  return "This Agreement operates on a **month-to-month basis** and will **automatically renew monthly** on the same date each month unless terminated in accordance with the Pause & Termination Policy.";
}

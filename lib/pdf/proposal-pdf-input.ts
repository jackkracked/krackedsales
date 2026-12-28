/**
 * The one mapping from a proposal row to the agreement PDF. The download, the signed copy and the
 * payment receipt each used to list these fields by hand, and the receipt had drifted: it printed
 * placeholder terms and a monthly price where the client had signed a 90-day total.
 */
import type { proposals } from "@/lib/db/schema";
import { resolveProposalContent } from "@/lib/proposals/templates";
import type { InstalmentForPdf, ProposalForPdf } from "@/lib/pdf/agreement-pdf";

export async function proposalPdfInput(
  proposal: typeof proposals.$inferSelect,
  instalments: InstalmentForPdf[],
  overrides: Partial<Pick<ProposalForPdf, "contactName" | "signedAt" | "signatureData">> = {},
): Promise<ProposalForPdf> {
  // Snapshot, then template, then defaults: the same terms the client read on the page.
  const content = await resolveProposalContent(proposal);
  return {
    id: proposal.id,
    title: proposal.title,
    type: proposal.type,
    contactName: proposal.contactName,
    contactEmail: proposal.contactEmail,
    totalAmount: proposal.totalAmount,
    currency: proposal.currency,
    serviceDescription: proposal.serviceDescription,
    paymentStructure: proposal.paymentStructure,
    billingInterval: proposal.billingInterval,
    billingIntervalCount: proposal.billingIntervalCount,
    autoRenew: proposal.autoRenew,
    listAmount: proposal.listAmount,
    discountType: proposal.discountType,
    discountValue: proposal.discountValue,
    discountScope: proposal.discountScope,
    startDate: proposal.startDate,
    managementOption: proposal.managementOption,
    termPayments: proposal.termPayments,
    autoRebillMode: proposal.autoRebillMode,
    firstPaymentSplit: proposal.firstPaymentSplit as ProposalForPdf["firstPaymentSplit"],
    contractStartAt: proposal.contractStartAt,
    scheduleSnapshot: proposal.scheduleSnapshot,
    endDate: proposal.endDate,
    signedAt: proposal.signedAt,
    instalments,
    agreementTerms: content.terms,
    acceptance: content.acceptance,
    deliverables: proposal.deliverables,
    scopeIntro: content.scopeIntro,
    serviceLabel: content.serviceLabel,
    signatureData: proposal.signatureData,
    ...overrides,
  };
}

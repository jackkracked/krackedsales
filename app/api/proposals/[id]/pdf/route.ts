import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { proposals, proposalInstalments } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { generateAgreementPdf } from "@/lib/pdf/render";
import { proposalPdfInput } from "@/lib/pdf/proposal-pdf-input";
import sharp from "sharp";

export const dynamic = "force-dynamic";

/**
 * Re-encode a signature PNG so @react-pdf renders it reliably. Its bundled PNG decoder
 * silently drops some canvas-produced RGBA data URIs (the smaller ones), leaving the
 * signature blank. Flattening onto white + re-encoding normalises every one.
 */
async function normalizeSignature(dataUri: string | null): Promise<string | null> {
  if (!dataUri || !dataUri.startsWith("data:image")) return dataUri;
  try {
    const buf = Buffer.from(dataUri.split(",")[1] ?? "", "base64");
    const out = await sharp(buf).flatten({ background: "#ffffff" }).png().toBuffer();
    return "data:image/png;base64," + out.toString("base64");
  } catch (e) {
    console.error("[pdf] signature normalize failed", e);
    return dataUri; // fall back to the original rather than lose it
  }
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    const [proposal] = await db().select().from(proposals).where(eq(proposals.id, id)).limit(1);
    if (!proposal) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const instalments =
      proposal.paymentStructure === "instalment"
        ? await db()
            .select()
            .from(proposalInstalments)
            .where(eq(proposalInstalments.proposalId, id))
        : [];

    const pdfBuffer = await generateAgreementPdf(
      await proposalPdfInput(proposal, instalments, { signatureData: await normalizeSignature(proposal.signatureData) }),
    );

    const filename = `kracked-retention-agreement-${proposal.contactName.toLowerCase().replace(/\s+/g, "-")}.pdf`;

    return new NextResponse(pdfBuffer as unknown as BodyInit, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  } catch (err) {
    console.error("[GET /api/proposals/[id]/pdf]", err);
    return NextResponse.json({ error: "Failed to generate PDF" }, { status: 500 });
  }
}

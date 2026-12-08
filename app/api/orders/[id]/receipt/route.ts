import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getOrderDocumentData, renderOrderConfirmationHtml, renderDocActionBar } from "@/lib/order-documents";
import { verifyOrderDocToken } from "@/lib/doc-token";

// "Фактура" quick-view button — the same order-confirmation document the
// welcome email sends (see lib/order-emails.ts sendWelcomeEmail), but
// without the greeting paragraph, and printable to PDF via the browser like
// invoice/waybill. ?greeting=1 shows it exactly as the customer received it
// (used by the "welcome email sent" preview on the order page).
//
// Also reachable without a session via ?token=... (see lib/doc-token.ts) —
// the links app/(admin)/orders/[id]/viber-messages generates for pasting
// into Viber must open directly for the customer, not behind the CRM login.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const orderId = parseInt(id);

  const session = await auth();
  const token = req.nextUrl.searchParams.get("token");
  const isPublic = !session;
  if (!session && !(await verifyOrderDocToken(orderId, token))) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  const greeting = req.nextUrl.searchParams.get("greeting") === "1";

  const doc = await getOrderDocumentData(orderId);
  if (!doc) return new NextResponse("Not found", { status: 404 });

  const actionBar = renderDocActionBar({ isPublic, orderId, date: doc.order.date });
  const html = renderOrderConfirmationHtml(doc, { greeting }).replace(/(<body[^>]*>)/, `$1${actionBar}`);

  return new NextResponse(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

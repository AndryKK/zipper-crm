import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getOrderDocumentData, renderWaybillHtml, renderDocActionBar } from "@/lib/order-documents";
import { verifyOrderDocToken } from "@/lib/doc-token";

// Also reachable without a session via ?token=... (see lib/doc-token.ts) —
// used by app/(admin)/orders/[id]/viber-messages's copy-to-Viber links.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const orderId = parseInt(id);

  const session = await auth();
  const token = req.nextUrl.searchParams.get("token");
  const isPublic = !session;
  if (!session && !(await verifyOrderDocToken(orderId, token))) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  const doc = await getOrderDocumentData(orderId);
  if (!doc) return new NextResponse("Not found", { status: 404 });

  const actionBar = renderDocActionBar({ isPublic, orderId, date: doc.order.date });
  const html = renderWaybillHtml(doc).replace("<body>", `<body>${actionBar}`);

  return new NextResponse(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

import { NextRequest, NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase";
import { auth } from "@/lib/auth";

// "Зберегти безготівковий" — lets a manager flip just the Організація
// (ЄДРПОУ) / "Оплата за доставку безготівковим розрахунком" checkboxes
// without going through /api/orders/[id]/process, which ALWAYS re-sends the
// invoice email to the client (STEP 3 there runs unconditionally, not only
// when discountPercent is passed) and can touch pricing. Same write this
// route's PUT and the "Змінити і надіслати повторно"/"Застосувати примусово
// знижку" buttons already do (see process/route.ts's own comment) — only
// the fields, no email/invoice/pricing/TTN side effects.
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const orderId = parseInt(id);
  const body = await req.json().catch(() => ({}));

  const isOrganization = !!body.isOrganization;
  const update = {
    is_organization: isOrganization,
    edrpou: isOrganization ? String(body.edrpou ?? "").trim() || null : null,
    np_noncash_payment: isOrganization ? !!body.nonCashPayment : false,
  };

  const { error } = await supabaseServer.from("orders").update(update).eq("id", orderId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json(update);
}

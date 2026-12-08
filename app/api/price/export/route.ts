import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase";
import { auth } from "@/lib/auth";
import { getUahRate } from "@/lib/pricing";
import * as XLSX from "xlsx";

// products.price/price_sale/price2/price3 are all raw USD values (same
// basis lib/pricing.ts multiplies by the "грн" currency rate at checkout)
// — this file's own column headers say "грн" but used to print the raw
// USD number unconverted, e.g. a $33.5 product showing as "33.5 грн".
// Converted here (and divided back out symmetrically in ../import) so the
// file actually matches its own header and a round-trip export→edit→
// import doesn't silently rescale every price by the currency rate.
function toUah(v: number | null | undefined, rate: number): number | "" {
  if (v == null) return "";
  return Math.round(v * rate * 100) / 100;
}

export async function GET() {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const rate = await getUahRate();

  const { data: products } = await supabaseServer
    .from("products")
    .select("*, labelAction:label_action, translationId:translation_id, categories:products_categories(cid)")
    .eq("lang", "uk")
    .eq("active", 1)
    .order("priority", { ascending: true })
    .order("id", { ascending: true });

  const allProducts = products || [];

  // Fetch category titles for all category ids referenced
  const allCids = [...new Set(allProducts.flatMap((p: any) => p.categories.map((c: any) => c.cid)))];
  let catTitleMap: Record<number, string> = {};
  if (allCids.length) {
    const { data: cats } = await supabaseServer
      .from("categories")
      .select("translation_id, title")
      .in("translation_id", allCids)
      .eq("lang", "uk");
    for (const cat of cats || []) {
      catTitleMap[(cat as any).translation_id] = (cat as any).title;
    }
  }

  const rows = allProducts.map((p: any) => ({
    "Артикул": p.pcode ?? "",
    "Назва": p.title,
    "Категорія": p.categories.map((c: any) => catTitleMap[c.cid] ?? "").filter(Boolean).join(", "),
    "Ціна (грн)": toUah(p.price, rate),
    "Акційна ціна": toUah(p.price_sale, rate),
    "Ціна 2": toUah(p.price2, rate),
    "Мін. к-сть 2": p.price2n ?? "",
    "Ціна 3": toUah(p.price3, rate),
    "Мін. к-сть 3": p.price3n ?? "",
    "Мін. замовлення": p.minquantity,
    "URI": p.uri,
    "ID": p.id,
  }));

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, "Прайс");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

  return new NextResponse(buf, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="price.xlsx"`,
    },
  });
}

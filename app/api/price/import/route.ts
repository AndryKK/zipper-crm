import { NextRequest, NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase";
import { auth } from "@/lib/auth";
import { getUahRate } from "@/lib/pricing";
import * as XLSX from "xlsx";

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const formData = await req.formData();
  const file = formData.get("file") as File;
  if (!file) return NextResponse.json({ error: "Файл не знайдено" }, { status: 400 });

  const buf = Buffer.from(await file.arrayBuffer());
  const wb = XLSX.read(buf, { type: "buffer" });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws) as Record<string, unknown>[];

  // products.price/price_sale/price2/price3 are stored as raw USD (see
  // ../export's own comment) — the file's columns are грн, so every price
  // read from it is divided back by the same currency rate the export
  // multiplied by, the mirror image of toUah() there. Without this, a
  // round-tripped file (export → edit a few cells → import) would save
  // every untouched price rescaled by the currency rate too.
  const rate = await getUahRate();
  const toUsd = (grn: number) => Math.round((grn / rate) * 100) / 100;

  const log: string[] = [];
  let updated = 0;

  for (const row of rows) {
    const pcode = String(row["Артикул"] ?? row["pcode"] ?? "").trim();
    if (!pcode) continue;

    const price = toUsd(parseFloat(String(row["Ціна (грн)"] ?? row["price"] ?? 0)));
    const price_sale = row["Акційна ціна"] ? toUsd(parseFloat(String(row["Акційна ціна"]))) : null;
    const price2 = row["Ціна 2"] ? toUsd(parseFloat(String(row["Ціна 2"]))) : null;
    const price2n = row["Мін. к-сть 2"] ? parseFloat(String(row["Мін. к-сть 2"])) : null;
    const price3 = row["Ціна 3"] ? toUsd(parseFloat(String(row["Ціна 3"]))) : null;
    const price3n = row["Мін. к-сть 3"] ? parseFloat(String(row["Мін. к-сть 3"])) : null;

    const { data: products } = await supabaseServer.from("products").select("id").eq("pcode", pcode);
    if (!products?.length) {
      log.push(`⚠ Артикул "${pcode}" не знайдено`);
      continue;
    }

    await supabaseServer.from("products").update({ price, price_sale, price2, price2n, price3, price3n }).eq("pcode", pcode);
    updated++;
    log.push(`✓ ${pcode} → ціна ${price} $ (${row["Ціна (грн)"]} грн за курсом ${rate})`);
  }

  return NextResponse.json({ updated, log });
}

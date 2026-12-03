// Server-only. Kept out of lib/returns.ts because that file's RETURN_STATUS
// constants are imported by client components — pulling supabaseServer (the
// service-role client) into that module would leak it into the client bundle.
import { supabaseServer } from "@/lib/supabase";
import { getDefaultWarehouseId } from "@/lib/inventory";
import { resolveStorefrontGroups, buildStorefrontProductPath } from "@/lib/products";

// The storefront's return form is typed on a Ukrainian/Russian keyboard
// layout, so codes that look Latin (e.g. pcode "T2480") sometimes get typed
// with visually-identical Cyrillic letters instead ("Т2480" — Cyrillic Т,
// U+0422). Byte-exact comparison would treat these as different strings, so
// both sides are normalized to Latin lookalikes before matching.
const CYRILLIC_TO_LATIN: Record<string, string> = {
  А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", Х: "X", У: "Y",
  а: "a", е: "e", о: "o", р: "p", с: "c", х: "x", у: "y",
};
function normalizeHomoglyphs(s: string): string {
  return s.replace(/[АВЕКМНОРСТХУаеорсху]/g, (ch) => CYRILLIC_TO_LATIN[ch] ?? ch);
}

// The storefront's return form writes only legacy free-text fields
// (`order`, `code`, `quantity` as text) — never the structured `oid`/
// `product`/`qty` this CRM actually uses to link a return to a real order
// and restock a real product. Every return submitted so far has all three
// legacy fields populated but the structured ones null, so this resolves
// them automatically: `order` → a real orders.id, `code` → matched against
// that order's own orders_item.product pcodes (exact, falling back to a
// prefix match for garbled/truncated codes like "Т2480 ( жо" — cut off
// mid-string, but still starting with the real pcode "T2480" once Cyrillic
// homoglyphs are normalized to Latin). Only resolves when exactly one item
// matches — an ambiguous or non-existent match is left for manual linking
// in the /returns UI rather than guessing.
//
// Only bails out on `ret.product` already being set, NOT on `ret.oid` —
// found live on order #21575's returns (#43-46): some legacy rows already
// carry oid+qty (apparently set by an earlier/partial resolution, or a
// migration) but never got `product` resolved, and the old `if (ret.oid ||
// ret.product) return null` guard treated "oid present" as "fully linked,"
// permanently skipping these even though they're exactly what this
// function exists to fix. Also matches case-insensitively now — these same
// 4 rows had codes like "S2996" while the real pcode is lowercase "s2996",
// which the exact-match comparison below silently never matched.
export async function resolveLegacyReturn(ret: {
  id: number;
  order: number | null;
  code: string | null;
  quantity: string | null;
  oid: number | null;
  product: number | null;
}): Promise<{ oid: number; product: number; qty: number; warehouse_id: number } | null> {
  if (ret.product) return null; // already linked, nothing to do
  const orderId = ret.oid ?? ret.order;
  if (!orderId || !ret.code) return null;

  const { data: order } = await supabaseServer.from("orders").select("id").eq("id", orderId).maybeSingle();
  if (!order) return null;

  const { data: items } = await supabaseServer
    .from("orders_item")
    .select("product, quantity")
    .eq("oid", orderId);
  if (!items?.length) return null;

  // orders_item.product has no FK to products (checked — only oid→orders
  // exists), so resolve pcodes with a separate lookup rather than an embed.
  const productIds = [...new Set(items.map((it: any) => it.product))];
  const { data: prods } = await supabaseServer.from("products").select("id, pcode").in("id", productIds);
  const pcodeById = new Map((prods ?? []).map((p: any) => [p.id, p.pcode]));

  const code = normalizeHomoglyphs(ret.code.trim()).toLowerCase();
  const withPcode = items.map((it: any) => ({ ...it, pcode: pcodeById.get(it.product) }));
  const exact = withPcode.filter((it) => it.pcode && normalizeHomoglyphs(it.pcode).toLowerCase() === code);
  const matches = exact.length
    ? exact
    : withPcode.filter((it) => it.pcode && code.startsWith(normalizeHomoglyphs(it.pcode).toLowerCase()));
  if (matches.length !== 1) return null; // no match, or ambiguous — leave for manual review

  const qtyMatch = (ret.quantity ?? "").match(/\d+/);
  const qty = ret.quantity ? (qtyMatch ? parseInt(qtyMatch[0], 10) : matches[0].quantity) : matches[0].quantity;
  const warehouseId = await getDefaultWarehouseId();
  if (!warehouseId) return null;

  const resolved = { oid: orderId, product: matches[0].product, qty, warehouse_id: warehouseId };
  await supabaseServer.from("orders_returns").update(resolved).eq("id", ret.id);
  return resolved;
}

// Runs resolveLegacyReturn over a batch of rows and returns them with the
// resolution merged in (or unchanged if it couldn't be resolved).
export async function resolveLegacyReturns<T extends { id: number; order: number | null; code: string | null; quantity: string | null; oid: number | null; product: number | null }>(
  rows: T[]
): Promise<T[]> {
  const unresolved = rows.filter((r) => !r.product && (r.oid || r.order) && r.code);
  if (!unresolved.length) return rows;

  const resolutions = await Promise.all(unresolved.map((r) => resolveLegacyReturn(r)));
  const byId = new Map(unresolved.map((r, i) => [r.id, resolutions[i]]));
  return rows.map((r) => {
    const res = byId.get(r.id);
    return res ? { ...r, ...res } : r;
  });
}

// Attaches productTitle/productPcode/productUrl/refundAmount to each return
// row — the returns list (standalone /returns page and the order page's own
// "Повернення" block) used to show only a bare `товар #123`, nothing a
// manager could actually identify the product from, or how much to refund.
// Product resolution (products -> "uk" sibling by translation_id ->
// storefront path) mirrors what app/api/orders/[id]/route.ts already does
// for orders_item, kept here as a shared helper since both the standalone
// returns list and the per-order one need it independently (their
// product-id sets aren't guaranteed to overlap — a legacy return can
// reference a product no longer on the order it's linked to).
//
// refundAmount uses the PRICE ACTUALLY CHARGED on that order's own
// orders_item row (oid+product), not products.price (today's catalog
// price, which can differ from what the customer paid due to a discount
// applied at the time) — qty × that line's unit price.
export async function enrichReturnsWithProduct<T extends { product: number | null; oid: number | null; qty: number | null }>(
  rows: T[]
): Promise<(T & { productTitle: string | null; productPcode: string | null; productUrl: string | null; refundAmount: number | null })[]> {
  const productIds = [...new Set(rows.map((r) => r.product).filter((p): p is number => !!p))];
  const oids = [...new Set(rows.filter((r) => r.oid && r.product).map((r) => r.oid as number))];

  const [{ data: products }, { data: itemRows }] = await Promise.all([
    productIds.length
      ? supabaseServer.from("products").select("id, title, pcode, uri, translation_id").in("id", productIds)
      : Promise.resolve({ data: [] as any[] }), // eslint-disable-line @typescript-eslint/no-explicit-any
    oids.length
      ? supabaseServer.from("orders_item").select("oid, product, price").in("oid", oids)
      : Promise.resolve({ data: [] as any[] }), // eslint-disable-line @typescript-eslint/no-explicit-any
  ]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const priceByOidProduct = new Map((itemRows ?? []).map((i: any) => [`${i.oid}:${i.product}`, i.price]));

  if (!productIds.length) {
    return rows.map((r) => ({ ...r, productTitle: null, productPcode: null, productUrl: null, refundAmount: null }));
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const prodMap = new Map((products ?? []).map((p: any) => [p.id, p]));

  const translationIds = [...new Set((products ?? []).map((p: any) => p.translation_id))]; // eslint-disable-line @typescript-eslint/no-explicit-any
  const { data: ukProducts } = translationIds.length
    ? await supabaseServer.from("products").select("translation_id, title, pcode").eq("lang", "uk").in("translation_id", translationIds)
    : { data: [] };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ukByTranslation = new Map((ukProducts ?? []).map((p: any) => [p.translation_id, p]));

  const groupIds = (products ?? []).map((p: any) => p.translation_id); // eslint-disable-line @typescript-eslint/no-explicit-any
  const { ukRowByGroupId, mainUkUriByGroupId } = await resolveStorefrontGroups(groupIds);

  return rows.map((r) => {
    const prod = r.product ? prodMap.get(r.product) : undefined;
    const uk = prod ? ukByTranslation.get(prod.translation_id) : undefined;
    const path = prod ? buildStorefrontProductPath(prod.translation_id, ukRowByGroupId, mainUkUriByGroupId, prod.uri) : null;
    const unitPrice = r.oid && r.product ? priceByOidProduct.get(`${r.oid}:${r.product}`) : undefined;
    const refundAmount = unitPrice != null && r.qty != null ? unitPrice * r.qty : null;
    return {
      ...r,
      productTitle: uk?.title ?? prod?.title ?? null,
      productPcode: uk?.pcode ?? prod?.pcode ?? null,
      productUrl: path ? `${process.env.MAIN_DOMAIN}${path}` : null,
      refundAmount,
    };
  });
}

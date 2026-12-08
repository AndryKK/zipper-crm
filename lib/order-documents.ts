import { supabaseServer } from "@/lib/supabase";

/* ── Ukrainian number-to-words ──────────────────────────────────────── */
const ONES_F  = ["", "одна", "дві", "три", "чотири", "п'ять", "шість", "сім", "вісім", "дев'ять"];
const ONES_M  = ["", "один", "два", "три", "чотири", "п'ять", "шість", "сім", "вісім", "дев'ять"];
const TEENS   = ["десять", "одинадцять", "дванадцять", "тринадцять", "чотирнадцять",
                 "п'ятнадцять", "шістнадцять", "сімнадцять", "вісімнадцять", "дев'ятнадцять"];
const TENS    = ["", "десять", "двадцять", "тридцять", "сорок", "п'ятдесят",
                 "шістдесят", "сімдесят", "вісімдесят", "дев'яносто"];
const HUNDREDS = ["", "сто", "двісті", "триста", "чотириста", "п'ятсот",
                  "шістсот", "сімсот", "вісімсот", "дев'ятсот"];

function plural(n: number, one: string, few: string, many: string) {
  const t = Math.abs(n) % 100;
  const u = t % 10;
  if (t >= 11 && t <= 19) return many;
  if (u === 1) return one;
  if (u >= 2 && u <= 4) return few;
  return many;
}

// One/few/many Ukrainian forms for each measures_real translation_id — see
// getOrderDocumentData's own comment on that table. It only stores one
// generic title per measure ("штук", "пачка", "пара", ...), not the three
// grammatical forms a printed quantity actually needs ("1 пачка" / "2
// пачки" / "5 пачок"), so this hardcodes them the same way the number-word
// arrays above are hardcoded — a small, fixed, effectively-closed set (5
// known measures_real rows; nothing in this app's own UI can add more).
const MEASURE_PLURAL_FORMS: Record<number, [one: string, few: string, many: string]> = {
  1: ["метр", "метри", "метрів"],
  2: ["рулон", "рулони", "рулонів"],
  3: ["штука", "штуки", "штук"],
  4: ["пачка", "пачки", "пачок"],
  5: ["пара", "пари", "пар"],
};

// Falls back to the raw, ungrammatical measures_real title only if
// measureId isn't one of the five known forms above — should never
// actually happen against live data, but keeps this from ever rendering a
// blank unit for a measure this map doesn't yet know about.
function measureLabelForQuantity(measureId: number, quantity: number, fallbackTitle: string): string {
  const forms = MEASURE_PLURAL_FORMS[measureId];
  return forms ? plural(quantity, forms[0], forms[1], forms[2]) : fallbackTitle;
}

function chunk(n: number, feminine: boolean): string {
  const parts: string[] = [];
  const h = Math.floor(n / 100);
  const rest = n % 100;
  if (h) parts.push(HUNDREDS[h]);
  if (rest >= 10 && rest <= 19) {
    parts.push(TEENS[rest - 10]);
  } else {
    const t = Math.floor(rest / 10);
    const u = rest % 10;
    if (t) parts.push(TENS[t]);
    if (u) parts.push(feminine ? ONES_F[u] : ONES_M[u]);
  }
  return parts.join(" ");
}

export function amountToWords(amount: number): string {
  const fixed = Math.round(amount * 100);
  const hrn   = Math.floor(fixed / 100);
  const kop   = fixed % 100;

  if (hrn === 0) {
    return `Нуль гривень, ${String(kop).padStart(2, "0")} коп.`;
  }

  const parts: string[] = [];
  const billions  = Math.floor(hrn / 1_000_000_000);
  const millions  = Math.floor((hrn % 1_000_000_000) / 1_000_000);
  const thousands = Math.floor((hrn % 1_000_000) / 1_000);
  const remainder = hrn % 1_000;

  if (billions) {
    parts.push(chunk(billions, false));
    parts.push(plural(billions, "мільярд", "мільярди", "мільярдів"));
  }
  if (millions) {
    parts.push(chunk(millions, false));
    parts.push(plural(millions, "мільйон", "мільйони", "мільйонів"));
  }
  if (thousands) {
    parts.push(chunk(thousands, true)); // тисяча — feminine
    parts.push(plural(thousands, "тисяча", "тисячі", "тисяч"));
  }
  if (remainder) {
    parts.push(chunk(remainder, true)); // гривня — feminine
  }

  const hrnWord = plural(hrn % 100 >= 11 && hrn % 100 <= 19 ? 5 : hrn % 10, "гривня", "гривні", "гривень");

  const words = parts.join(" ");
  const capitalized = words.charAt(0).toUpperCase() + words.slice(1);
  return `${capitalized} ${hrnWord}, ${String(kop).padStart(2, "0")} коп.`;
}

/* ────────────────────────────────────────────────────────────────────── */

export type OrderDocumentItem = {
  idx: number;
  pcode: string;
  name: string;
  img: string | null;
  quantity: number;
  // The product's real unit of sale, already grammatically inflected for
  // THIS item's own quantity — "1 пачка" / "2 пачки" / "5 пачок", not a
  // flat "пачка" regardless of count (see measureLabelForQuantity/
  // MEASURE_PLURAL_FORMS above). Sourced from products.measure ->
  // measures_real, NOT the "measures" table, which is actually
  // products.package's availability-status lookup — see this file's own
  // fetch of it below for that whole story. Every document used to
  // hardcode "штук" here regardless of what the product actually sells
  // in; ~13% of live products (measure=4 "пачка" or 5 "пара") were
  // printing the wrong unit on every invoice/waybill.
  measureLabel: string;
  price: number;
  priceBase: number;
  sum: number;
  sumBase: number;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type OrderDocumentData = {
  order: any;
  items: OrderDocumentItem[];
  orderTotal: number;
  docNumber: string;
  dateStr: string;
  supplierName: string;
  supplierAccount: string;
  supplierBank: string;
  supplierEdrpou: string;
  supplierLines: string;
  recipientLines: string;
  // "Інший платник" — see scripts/add-orders-alt-payer-column.sql. Both
  // non-null only when the order carries an alternate-payer blob, then they
  // replace the invoice's "Платник" value and the waybill's "Покупець"
  // value. altPayerLines is HTML-escaped, <br/>-joined (HTML docs);
  // altPayerText is the same content unescaped, still <br/>-joined so
  // lib/order-pdf.ts's drawLabelBlock (which splits on <br/>) can use it as
  // plain text. The parcel recipient / Nova Poshta data is untouched —
  // recipientLines still holds the actual delivery person.
  altPayerLines: string | null;
  altPayerText: string | null;
  amountWords: string;
};

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
}

// { name, code, address, iban, bank, phone } — every field optional; a
// manager pastes whatever requisites the client sent. Returns the raw
// (unescaped) requisite lines, or null when nothing usable is present so
// callers fall back to the normal party.
export function buildAltPayerParts(altPayer: unknown): string[] | null {
  if (!altPayer || typeof altPayer !== "object") return null;
  const p = altPayer as Record<string, unknown>;
  const code = String(p.code ?? "").trim();
  const codeLabel = code.replace(/\D/g, "").length === 10 ? "ІПН" : "ЄДРПОУ";
  const lines = [
    String(p.name ?? "").trim(),
    code ? `${codeLabel} ${code}` : "",
    String(p.address ?? "").trim(),
    String(p.iban ?? "").trim() ? `Р/р ${String(p.iban).trim()}` : "",
    String(p.bank ?? "").trim(),
    String(p.phone ?? "").trim() ? `тел. ${String(p.phone).trim()}` : "",
  ].filter(Boolean);
  return lines.length ? lines : null;
}

// order.person/phone/addr_delivery — despite the "recipient" name this has
// carried in this file historically — is actually the ЗАМОВНИК per the
// business's own definition: whoever placed the order. There is currently
// no separate "different recipient" data anywhere in the schema — Nova
// Poshta's own shipment (finishTtnCreation's recipientName/recipientPhone/
// address parsing, lib/order-ttn.ts) reads these exact same three columns,
// and so does every document here. That's why these three fields are
// mandatory at checkout and effectively always populated (unlike an
// account's own users-table profile, which can be null/blank for a guest
// checkout) — every invoice/waybill/customer communication is built from
// THIS data, never from the logged-in account's own stored profile
// (users.person/phone). The order page's
// "Замовник" card (app/(admin)/orders/[id]/page.tsx) shows these same
// three fields for exactly that reason, and "Отримувач" there mirrors them
// (no independent data of its own) until a genuinely separate recipient
// concept exists.
export function buildOrdererLines(order: { person?: string | null; phone?: string | null; addr_delivery?: string | null }): string {
  return [order.person || "", order.phone || "", order.addr_delivery || ""].filter(Boolean).join("<br/>");
}

const DEFAULT_THRESHOLD = 3000;

export async function getOrderDocumentData(orderId: number): Promise<OrderDocumentData | null> {
  const [{ data: order }, { data: items }, { data: allSettings }] = await Promise.all([
    supabaseServer.from("orders").select("*").eq("id", orderId).single(),
    // active=false items are removed from the order — see
    // scripts/add-orders-item-active-column.sql — an invoice/waybill must
    // never list something that's no longer actually being shipped.
    // order("id") so every document lists items in the same order the
    // customer added them to their cart: the storefront's checkout inserts
    // orders_item rows in that exact cart order (see cart.php's send-order
    // block, which reads the cart ORDER BY add_time/id before looping),
    // and PostgREST doesn't otherwise guarantee row order.
    supabaseServer.from("orders_item").select("*").eq("oid", orderId).eq("active", true).order("id", { ascending: true }),
    supabaseServer.from("settings").select("value, text"),
  ]);

  if (!order) return null;

  const s: Record<string, string> = {};
  for (const row of allSettings ?? []) s[row.value] = row.text;

  // Fetch product titles + pcode. Products are stored per-language with each
  // language row having its own distinct id, and orders_item.product is that
  // exact row id (often a non-"uk" row, e.g. orders placed on the Russian
  // site) — matching by id alone (no lang filter) is what actually finds
  // the purchased product row. Documents/emails must always show the
  // Ukrainian name regardless of which storefront the order came from, so
  // once we have that row's translation_id we look up its "uk" sibling and
  // prefer that title (falling back to whatever title the order's own
  // product row had if no Ukrainian translation exists).
  const productIds = (items ?? []).map((i: { product: number }) => i.product);
  const { data: products } = productIds.length
    ? await supabaseServer.from("products").select("id, translation_id, title, pcode, img, measure").in("id", productIds)
    : { data: [] };

  const translationIds = [...new Set((products ?? []).map((p: { translation_id: number }) => p.translation_id))];
  const { data: ukProducts } = translationIds.length
    ? await supabaseServer.from("products").select("translation_id, title, pcode").eq("lang", "uk").in("translation_id", translationIds)
    : { data: [] };
  const ukByTranslation = new Map(
    (ukProducts ?? []).map((p: { translation_id: number; title: string; pcode: string | null }) => [p.translation_id, p])
  );

  // measures_real (NOT measures — that table is products.package's
  // availability-status lookup, an entirely different enum that happens to
  // share the naming pattern) is products.measure's real lookup table:
  // штук/пачка/пара/метри/рулони. Same join the legacy admin invoice
  // generator (adm/invoiceRF.php) used — "m.title" there is exactly this
  // "uk" title. Falls back to "штук" when a product's own measure doesn't
  // resolve (defensive only — every live product currently has one set).
  //
  // products.measure comes back from PostgREST as a STRING ("5"), while
  // measures_real.translation_id comes back as a proper number (5) — two
  // Postgres columns with different underlying types (confirmed against
  // live data) despite both looking like plain ids. Map lookups are
  // strict-equality, so building/reading this map without normalizing
  // both sides to Number() silently missed on every single row — every
  // item rendered as the "штук" fallback regardless of its real measure,
  // which looked like the fix did nothing at all.
  const measureIds = [...new Set((products ?? []).map((p: { measure: number | string | null }) => Number(p.measure)).filter((m) => m > 0))];
  const { data: measureRows } = measureIds.length
    ? await supabaseServer.from("measures_real").select("translation_id, title").eq("lang", "uk").in("translation_id", measureIds)
    : { data: [] };
  const measureTitleById = new Map((measureRows ?? []).map((m: { translation_id: number; title: string }) => [Number(m.translation_id), m.title]));

  const prodMap: Record<number, { title: string; pcode: string | null; img: string | null; measureId: number; measureFallbackTitle: string }> = {};
  for (const p of products ?? []) {
    const uk = ukByTranslation.get(p.translation_id);
    const measureId = Number(p.measure);
    prodMap[p.id] = {
      title: uk?.title ?? p.title,
      pcode: uk?.pcode ?? p.pcode,
      img: p.img ?? null,
      measureId,
      measureFallbackTitle: (measureId > 0 && measureTitleById.get(measureId)) || "штук",
    };
  }

  const orderTotal = (items ?? []).reduce(
    (sum: number, i: { price: number; quantity: number }) => sum + i.price * i.quantity, 0
  );

  const docNumber = order.doc_field_1 || String(order.id);
  // order.date, NOT today — this used to be `new Date()`, which made the
  // invoice/waybill's printed date silently drift to whatever day someone
  // happened to reopen it, instead of staying fixed at when the order was
  // actually placed. "Накладна зі знижкою" (renderOrderConfirmationHtml
  // below) already got this right using order.date; this just matches it.
  const dateStr = new Date(order.date).toLocaleDateString("uk-UA", { day: "numeric", month: "long", year: "numeric" });

  // Supplier selection — supplier2_* is used once the order total exceeds
  // the configured threshold, falling back to supplier_* if not configured.
  // A manager can force this per order (stock-confirmation popup →
  // orders.supplier_override, 1 or 2) when the automatic pick isn't right
  // for a specific case; NULL/unset keeps the automatic behavior.
  const threshold = parseFloat(s["supplier_threshold"]) || DEFAULT_THRESHOLD;
  const autoUseSupplier2 = orderTotal > threshold && (s["supplier2_name"] || "").trim() !== "";
  const useSupplier2 = order.supplier_override === 2 ? true
    : order.supplier_override === 1 ? false
    : autoUseSupplier2;

  const supplierName    = (useSupplier2 ? s["supplier2_name"]    : s["supplier_name"])    || "";
  const supplierAccount = (useSupplier2 ? s["supplier2_account"] : s["supplier_account"]) || "";
  const supplierBank    = (useSupplier2 ? s["supplier2_bank"]    : s["supplier_bank"])    || "";
  const supplierEdrpou  = (useSupplier2 ? s["supplier2_edrpou"]  : s["supplier_edrpou"])  || "";

  const supplierLines = [
    supplierName,
    supplierAccount ? `Р/р ${supplierAccount}` : "",
    supplierBank,
    supplierEdrpou ? `ЄДРПОУ ${supplierEdrpou}` : "",
  ].filter(Boolean).join("<br/>");

  const recipientLines = buildOrdererLines(order);

  const docItems: OrderDocumentItem[] = (items ?? []).map(
    (item: { product: number; quantity: number; price: number; price_base: number }, idx: number) => {
      const prod = prodMap[item.product];
      const priceBase = item.price_base > 0 ? item.price_base : item.price;
      return {
        idx: idx + 1,
        pcode: prod?.pcode ?? "",
        name: prod?.title ?? `Товар #${item.product}`,
        img: prod?.img ?? null,
        quantity: item.quantity,
        measureLabel: measureLabelForQuantity(prod?.measureId ?? 0, item.quantity, prod?.measureFallbackTitle ?? "штук"),
        price: item.price,
        priceBase,
        sum: item.price * item.quantity,
        sumBase: priceBase * item.quantity,
      };
    }
  );

  const amountWords = amountToWords(orderTotal);
  const altPayerParts = buildAltPayerParts(order.alt_payer);
  const altPayerLines = altPayerParts ? altPayerParts.map(esc).join("<br/>") : null;
  const altPayerText = altPayerParts ? altPayerParts.join("<br/>") : null;

  return {
    order,
    items: docItems,
    orderTotal,
    docNumber,
    dateStr,
    supplierName,
    supplierAccount,
    supplierBank,
    supplierEdrpou,
    supplierLines,
    recipientLines,
    altPayerLines,
    altPayerText,
    amountWords,
  };
}

/* ── Document HTML bodies (shared by the browser view and email attachments) ── */

const DOC_STYLE = `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: "Times New Roman", Times, serif;
      font-size: 12pt;
      color: #000;
      background: #fff;
      padding: 15mm 20mm 15mm;
      max-width: 210mm;
      margin: 0 auto;
    }
    .req-table { border-collapse: collapse; margin-bottom: 18pt; font-size: 11pt; line-height: 1.6; }
    .req-table td { padding: 1.5pt 0; vertical-align: top; }
    .req-label { white-space: nowrap; padding-right: 16pt; text-decoration: underline; font-size: 11pt; }
    .req-value { font-size: 11pt; padding-left: 4pt; }
    .inv-title { text-align: center; font-size: 14pt; font-weight: 700; margin: 14pt 0 2pt; }
    .inv-date  { text-align: center; font-size: 13pt; font-weight: 700; margin-bottom: 14pt; }
    .items-table { width: 100%; border-collapse: collapse; margin-bottom: 2pt; font-size: 10.5pt; }
    /* table-header/row-group + break-inside:avoid on tr is what makes the
       header repeat on every printed page and stops a single item's row
       from being sliced across a page boundary — @page's margin (below)
       is what actually repeats per page, unlike body padding, which the
       browser only applies at the very first/last page of the fragmented
       body box, not on every page in between. */
    .items-table thead { display: table-header-group; }
    .items-table tbody { display: table-row-group; }
    /* Both the legacy (page-break-*) and modern Fragmentation (break-*,
       including the page-specific avoid-page variant) properties — browser
       print engines and physical printer drivers don't all honor the same
       one, so setting every variant is what actually holds up on real
       paper, not just in a browser's own print preview. */
    .items-table tr {
      page-break-inside: avoid; break-inside: avoid; break-inside: avoid-page;
    }
    /* Best-effort nudge (not a hard guarantee — "avoid" is a hint the
       renderer can still override if a page is genuinely full) to keep the
       last item row on the same page as the totals/signature block that
       immediately follows it, so a document doesn't end on an almost-empty
       final page with zero item rows next to the signature. */
    .items-table tbody tr:last-child {
      page-break-after: avoid; break-after: avoid; break-after: avoid-page;
    }
    .items-table th {
      border: 1px solid #000; background: #d9d9d9;
      -webkit-print-color-adjust: exact; print-color-adjust: exact;
      padding: 4pt 5pt; text-align: center; font-weight: 700;
      vertical-align: middle; line-height: 1.3; font-size: 10pt;
    }
    .items-table td { border: 1px solid #000; padding: 4pt 5pt; vertical-align: middle; }
    .c { text-align: center; }
    .r { text-align: right; }
    /* Totals + amount-in-words + signature — kept as one non-splitting
       block (paired with tbody tr:last-child above) so it can't be torn
       across two pages, and can't visually "repeat" on multiple pages
       either, since an atomic break-inside:avoid block only ever renders
       once, wherever it lands. */
    .doc-summary {
      page-break-inside: avoid; break-inside: avoid; break-inside: avoid-page;
      page-break-before: avoid; break-before: avoid; break-before: avoid-page;
    }
    .totals { margin-top: 8pt; margin-bottom: 16pt; border-top: 1pt solid #000; padding-top: 6pt; }
    .totals-row { display: flex; justify-content: flex-end; font-size: 11pt; line-height: 1.9; color: #000; }
    .totals-row .lbl { min-width: 148pt; text-align: right; padding-right: 8pt; font-weight: 600; }
    .totals-row .val { min-width: 56pt;  text-align: right; font-weight: 700; }
    /* The actual amount due (last totals-row, "Всього із ПДВ") — bumped up
       so it's unmistakably the headline number, solid black/bold rather
       than a background-fill tint a toner-saving printer might drop. */
    .totals-row.final { font-size: 13pt; font-weight: 700; border-top: 1pt solid #000; margin-top: 2pt; padding-top: 4pt; }
    .totals-row.final .lbl, .totals-row.final .val { font-weight: 700; }
    .summary-line { font-size: 11pt; font-weight: 600; color: #000; margin-bottom: 10pt; }
    .words { font-size: 11pt; line-height: 1.65; margin-bottom: 30pt; color: #000; }
    .words b { font-weight: 700; }
    .sign-block { margin-top: 10pt; display: flex; justify-content: flex-end; }
    .sign-block.split { justify-content: space-between; gap: 40pt; }
    .sign-col { flex: 1; font-size: 11pt; }
    .sign-inner { display: flex; align-items: flex-end; gap: 6pt; font-size: 11pt; }
    .sign-line { width: 160pt; border-bottom: 1px solid #000; margin-bottom: 1pt; }
    .sign-col .sign-line { width: auto; margin-top: 26pt; }
    .footer { text-align: right; font-size: 9pt; color: #333; margin-top: 14pt; font-style: italic; }
    /* @page's own margin — NOT body padding — is what actually repeats on
       every physical page. Top raised well past the old 12mm print value
       (the root cause of "breaks items": with margin:0 here, body's own
       top padding only ever rendered on page 1, so page 2+ started flush
       against the paper edge). Bottom raised further still (20mm -> 35mm)
       — real printers have their own hardware non-printable margin near
       the edge that a browser's print preview doesn't show, and a page
       break landing right at that edge is exactly what can make it look
       like a row got cut in half on the physical page even though the
       break-inside:avoid rules above never actually split it — a bigger
       reserved buffer means the break lands well clear of that zone,
       giving the last-page-summary block (see .doc-summary above) real
       room to land next to at least one item instead of alone, too. */
    @page { size: A4; margin: 18mm 16mm 35mm; }
    @media print { body { padding: 0; max-width: none; } }
`;

function itemRowsHtml(items: OrderDocumentItem[]): string {
  return items.map((item) => `
      <tr>
        <td class="c">${item.idx}.</td>
        <td class="c">${item.pcode}</td>
        <td>${item.name}</td>
        <td class="c">${item.quantity}</td>
        <td class="c">${esc(item.measureLabel)}</td>
        <td class="r">${item.price.toFixed(2)}</td>
        <td class="r">${item.sum.toFixed(2)}</td>
      </tr>`).join("");
}

const ITEMS_TABLE_COLGROUP = `
    <colgroup>
      <col style="width:22pt"/><col style="width:52pt"/><col/>
      <col style="width:38pt"/><col style="width:28pt"/>
      <col style="width:52pt"/><col style="width:58pt"/>
    </colgroup>`;

// Shared action bar for every browser-viewed document (invoice/waybill/
// receipt route.ts's GET) — print/close buttons plus, for a logged-in
// manager only (never a public ?token= link), a "Змінити дату" button. A
// manager opening an already-created invoice/waybill days after the order
// shipped had no way to correct its printed date except editing the raw
// DB row directly; this opens a small <dialog> with a date input, PUTs
// the new date to /api/orders/[id] on save, then reloads — dateStr above
// is read fresh from order.date on every request, so the reload alone is
// what "substitutes it into the document"; the fetch is what saves it.
export function renderDocActionBar(opts: { isPublic: boolean; orderId: number; date: string }): string {
  const { isPublic, orderId, date } = opts;
  const dateInputValue = new Date(date).toISOString().slice(0, 10);
  const editControls = isPublic ? "" : `
    <button class="btn btn-amber" onclick="document.getElementById('date-edit-dialog').showModal()">📅 Змінити дату</button>
    <dialog id="date-edit-dialog">
      <label for="date-edit-input">Дата документа</label>
      <input type="date" id="date-edit-input" value="${esc(dateInputValue)}"/>
      <div class="row">
        <button class="btn btn-ghost" type="button" onclick="document.getElementById('date-edit-dialog').close()">Скасувати</button>
        <button class="btn btn-dark" type="button" id="date-edit-save">Зберегти</button>
      </div>
    </dialog>
    <script>
      document.getElementById('date-edit-save').addEventListener('click', async function () {
        var v = document.getElementById('date-edit-input').value;
        if (!v) return;
        this.disabled = true;
        try {
          var res = await fetch('/api/orders/${orderId}', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ date: new Date(v + 'T12:00:00').toISOString() }),
          });
          if (!res.ok) { alert('Помилка збереження дати'); this.disabled = false; return; }
          location.reload();
        } catch (e) { alert("Помилка з'єднання"); this.disabled = false; }
      });
    </script>`;

  return `
  <style>
    /* margin-bottom is deliberately huge (not a typo) — screen-only, since
       @media print below hides this bar entirely for the actual printed
       page. Gives a big blank buffer between the buttons and the document
       so a manager can screenshot just the document (or just the buttons)
       without a tight crop clipping the other. */
    .action-bar { display: flex; gap: 8px; justify-content: flex-end; margin-bottom: 90px; }
    .btn {
      padding: 7px 16px; border-radius: 5px; font-size: 12px;
      font-weight: 600; cursor: pointer; border: none; font-family: Arial, sans-serif;
    }
    .btn-dark  { background: #111; color: #fff; }
    .btn-ghost { background: #f1f1f1; color: #333; border: 1px solid #ccc; }
    .btn-amber { background: #d97706; color: #fff; }
    @media print { .action-bar { display: none !important; } }
    #date-edit-dialog { border: none; border-radius: 10px; padding: 20px 22px; font-family: Arial, sans-serif; box-shadow: 0 10px 40px rgba(0,0,0,0.25); }
    #date-edit-dialog::backdrop { background: rgba(0,0,0,0.4); }
    #date-edit-dialog label { display: block; font-size: 13px; color: #333; margin-bottom: 6px; }
    #date-edit-dialog input[type=date] { font-size: 14px; padding: 6px 8px; border: 1px solid #ccc; border-radius: 5px; width: 200px; }
    #date-edit-dialog .row { display: flex; gap: 8px; justify-content: flex-end; margin-top: 16px; }
  </style>
  <div class="action-bar">
    ${editControls}
    ${isPublic ? "" : `<button class="btn btn-ghost" onclick="window.close()">✕ Закрити</button>`}
    <button class="btn btn-dark"  onclick="window.print()">🖨 Зберегти / Друкувати</button>
  </div>`;
}

export function renderInvoiceHtml(doc: OrderDocumentData): string {
  const { order, items, orderTotal, docNumber, dateStr, supplierLines, recipientLines, altPayerLines, amountWords } = doc;
  return `<!DOCTYPE html>
<html lang="uk">
<head><meta charset="UTF-8"/><title>Рахунок-фактура ${docNumber}</title><style>${DOC_STYLE}</style></head>
<body>
  <table class="req-table">
    <tbody>
      <tr><td class="req-label">Постачальник:</td><td class="req-value">${supplierLines}</td></tr>
      <tr><td style="padding-top:6pt"></td></tr>
      <tr><td class="req-label">Одержувач:</td><td class="req-value">${recipientLines || "—"}</td></tr>
      ${order.notes ? `<tr><td class="req-label">Примітка:</td><td class="req-value">${order.notes}</td></tr>` : ""}
      <tr><td class="req-label">Платник:</td><td class="req-value">${altPayerLines || "<b>той самий</b>"}</td></tr>
      <tr><td class="req-label">Замовлення:</td><td class="req-value">Замовлення №${order.id}</td></tr>
    </tbody>
  </table>

  <div class="inv-title">Рахунок-фактура №${docNumber}</div>
  <div class="inv-date">від ${dateStr}</div>

  <table class="items-table">
    ${ITEMS_TABLE_COLGROUP}
    <thead>
      <tr>
        <th rowspan="2">№</th><th rowspan="2">Артикул</th><th rowspan="2">Назва</th>
        <th colspan="2">Кількість</th><th rowspan="2">Ціна<br/>без ПДВ</th><th rowspan="2">Сума без<br/>ПДВ</th>
      </tr>
      <tr><th>кількість</th><th>од.</th></tr>
    </thead>
    <tbody>${itemRowsHtml(items)}</tbody>
  </table>

  <div class="doc-summary">
    <div class="totals">
      <div class="totals-row"><span class="lbl">Разом без ПДВ:</span><span class="val">${orderTotal.toFixed(2)}</span></div>
      <div class="totals-row"><span class="lbl">ПДВ:</span><span class="val">0.00</span></div>
      <div class="totals-row final"><span class="lbl">Всього із ПДВ:</span><span class="val">${orderTotal.toFixed(2)}</span></div>
    </div>

    <div class="words">
      Всього на суму:<br/><b>${amountWords}</b><br/>ПДВ:&nbsp;&nbsp;0.00 грн.
    </div>

    <div class="sign-block">
      <div class="sign-inner"><span>Виписав(ла)</span><span class="sign-line"></span></div>
    </div>

    <div class="footer">Рахунок дійсний до сплати протягом трьох банківських днів.</div>
  </div>
</body>
</html>`;
}

export function renderWaybillHtml(doc: OrderDocumentData): string {
  const { order, items, orderTotal, docNumber, dateStr, supplierLines, altPayerLines, amountWords } = doc;
  // "Покупець" here is deliberately NOT recipientLines (person+phone+
  // delivery address) — a видаткова накладна only ever names who bought
  // the goods, never the phone number or Nova Poshta delivery details
  // those three lines also carry. Falls back to just the orderer's name
  // (order.person), nothing else, UNLESS "Інший платник" is set, in which
  // case ONLY that entity prints — not the orderer's name alongside it.
  // Both altPayerLines and order.person are read fresh from the order row
  // on every request (getOrderDocumentData), so toggling/saving the alt-
  // payer checkbox on the order page is reflected the very next time this
  // document is opened, at any stage, with no separate step needed.
  const buyerLine = altPayerLines || esc(order.person) || "—";
  return `<!DOCTYPE html>
<html lang="uk">
<head><meta charset="UTF-8"/><title>Видаткова накладна ${docNumber}</title><style>${DOC_STYLE}</style></head>
<body>
  <div class="inv-title">Видаткова накладна №${docNumber}</div>
  <div class="inv-date">від ${dateStr}</div>

  <table class="req-table">
    <tbody>
      <tr><td class="req-label">Постачальник:</td><td class="req-value">${supplierLines}</td></tr>
      <tr><td style="padding-top:6pt"></td></tr>
      <tr><td class="req-label">Покупець:</td><td class="req-value">${buyerLine}</td></tr>
    </tbody>
  </table>

  <table class="items-table">
    ${ITEMS_TABLE_COLGROUP}
    <thead>
      <tr>
        <th rowspan="2">№</th><th rowspan="2">Артикул</th><th rowspan="2">Товар</th>
        <th colspan="2">Кількість</th><th rowspan="2">Ціна<br/>без ПДВ</th><th rowspan="2">Сума без<br/>ПДВ</th>
      </tr>
      <tr><th>кількість</th><th>од.</th></tr>
    </thead>
    <tbody>${itemRowsHtml(items)}</tbody>
  </table>

  <div class="doc-summary">
    <div class="totals">
      <div class="totals-row"><span class="lbl">Всього:</span><span class="val">${orderTotal.toFixed(2)}</span></div>
      <div class="totals-row"><span class="lbl">Сума ПДВ:</span><span class="val">0.00</span></div>
      <div class="totals-row final"><span class="lbl">Всього із ПДВ:</span><span class="val">${orderTotal.toFixed(2)}</span></div>
    </div>

    <div class="summary-line">Всього найменувань: ${items.length} на суму ${orderTotal.toFixed(2)} грн.</div>

    <div class="words">
      <b>${amountWords}</b><br/>У т.ч. ПДВ: нуль гривень, 00 коп.
    </div>

    <div class="sign-block split">
      <div class="sign-col">Від постачальника<div class="sign-line"></div></div>
      <div class="sign-col">Отримав(ла)<div class="sign-line"></div></div>
    </div>
  </div>
</body>
</html>`;
}

/* ── Order confirmation ("вітальне повідомлення") ────────────────────────
   Mirrors the legacy storefront's order-confirmation letter (adm/letter*.php)
   — a red-headed items table with product thumbnails and struck-through
   pre-discount prices, plus an order-summary header block. Shared by:
   - the "Фактура" quick-view button (app/api/orders/[id]/receipt), which
     renders it standalone (no greeting) for browsing/printing any time, and
   - the automatic "order received, checking stock" email
     (lib/order-emails.ts sendWelcomeEmail), which renders it with the
     greeting paragraph prepended — same table both places, sent once. */

const CONFIRMATION_ACCENT = "#bc0f0d";

function confirmationItemRowsHtml(items: OrderDocumentItem[]): string {
  return items.map((item) => {
    const discounted = item.priceBase > item.price + 0.001;
    return `
      <tr>
        <td style="padding:10px 8px; border-bottom:1px solid #eee; text-align:center; color:#888; font-size:13px;">${item.idx}.</td>
        <td style="padding:10px 8px; border-bottom:1px solid #eee; width:56px;">
          ${item.img
            ? `<img src="${item.img}" alt="" width="48" height="48" style="width:48px; height:48px; object-fit:cover; border-radius:6px; display:block;"/>`
            : `<div style="width:48px; height:48px; border-radius:6px; background:#f1f1f1;"></div>`}
        </td>
        <td style="padding:10px 8px; border-bottom:1px solid #eee;">
          <div style="font-weight:600; color:${CONFIRMATION_ACCENT}; font-size:14px;">${item.name}</div>
          <div style="color:#888; font-size:12px; margin-top:2px;">Код товару: ${item.pcode || "—"}</div>
        </td>
        <td style="padding:10px 8px; border-bottom:1px solid #eee; text-align:center; white-space:nowrap; font-size:13px;">
          ${item.price.toFixed(2)} грн
          ${discounted ? `<br/><span style="font-size:11px; text-decoration:line-through; color:#000;">${item.priceBase.toFixed(2)} грн</span>` : ""}
        </td>
        <td style="padding:10px 8px; border-bottom:1px solid #eee; text-align:center; white-space:nowrap; font-size:13px;">${item.quantity} ${esc(item.measureLabel)}</td>
        <td style="padding:10px 8px; border-bottom:1px solid #eee; text-align:center; white-space:nowrap; font-size:13px;">
          ${item.sum.toFixed(2)} грн
          ${discounted ? `<br/><span style="font-size:11px; text-decoration:line-through; color:#000;">${item.sumBase.toFixed(2)} грн</span>` : ""}
        </td>
      </tr>`;
  }).join("");
}

// Exported — app/api/orders/[id]/viber-messages/route.ts reuses this exact
// copy for its "Вітальне повідомлення" Viber message, so the two channels
// never say something different for the same stage.
export function welcomeGreetingText(name: string, orderId: number): string {
  return `Дякуємо за замовлення, ${name}! Ваше замовлення №${orderId} наразі перевіряється на наявність необхідної кількості товару на наших складах. Щойно ми підтвердимо наявність — надішлемо вам повідомлення та рахунок на оплату.\n\nДякуємо, що обираєте Zipper — ми намагаємось опрацювати кожне замовлення якнайшвидше!`;
}

export function renderOrderConfirmationHtml(doc: OrderDocumentData, opts: { greeting?: boolean } = {}): string {
  const { order, items, orderTotal } = doc;
  // original_client_name is purely a greeting/address name for letters —
  // e.g. the person placing the order on someone else's behalf, or a name
  // the client prefers to be addressed by that differs from who the
  // parcel ships to. It never affects Nova Poshta data or the
  // recipient/"Одержувач" line above (recipientLines, both still built
  // from order.person only) — only which name appears in "Дякуємо, {name}".
  const name = order.original_client_name || order.person || order.login || "клієнте";
  const dateStr = new Date(order.date).toLocaleDateString("uk-UA", { day: "numeric", month: "long", year: "numeric" });
  const baseTotal = items.reduce((s, i) => s + i.sumBase, 0);
  const discountedTotal = baseTotal > orderTotal + 0.001;

  // The struck-through pre-discount price/sum lines (per item, white rows)
  // used to be a pale #999 — barely legible on screen, worse printed —
  // now solid black against those rows' own white background. The footer
  // row went through a few rounds of fill colors (#778085 gray, then
  // solid black) chasing contrast for its text — but a filled stripe was
  // never actually wanted; it's dropped entirely now in favor of a plain
  // white footer with black text and a solid top border for emphasis,
  // same visual language the invoice/waybill's own totals block uses.
  const greetingHtml = opts.greeting
    ? `<p style="margin:0 0 18px; font-size:14px; line-height:1.6; color:#1c1d1f;">${welcomeGreetingText(name, order.id).replace(/\n\n/, "<br/><br/>")}</p>`
    : "";

  return `<!DOCTYPE html>
<html lang="uk">
<head><meta charset="UTF-8"/><title>Замовлення №${order.id}</title></head>
<body style="margin:0; padding:16px; font-family:Tahoma,Arial,sans-serif; font-size:14px; line-height:1.35; color:#1c1d1f;">
  <img src="https://zipper.in.ua/img/logo.jpg" alt="Zipper" style="width:150px; margin-bottom:24px; display:block;"/>

  ${greetingHtml}

  <div style="font-weight:700; font-size:15px; margin-bottom:6px;">Замовлення №${order.id} від ${dateStr}</div>
  <div><b>Отримувач:</b> ${order.person || "—"}</div>
  <div><b>Телефон:</b> ${order.phone || "—"}</div>
  <div><b>Адреса доставки:</b> ${order.addr_delivery || "—"}</div>
  ${order.notes ? `<div><b>Примітка:</b> ${order.notes}</div>` : ""}

  <table cellpadding="0" cellspacing="0" style="width:100%; border-collapse:collapse; margin-top:18px;">
    <thead>
      <tr style="background:${CONFIRMATION_ACCENT}; color:#fff; -webkit-print-color-adjust:exact; print-color-adjust:exact;">
        <th style="padding:10px 8px; text-align:center; font-size:12px; font-weight:600; width:4%;"></th>
        <th style="padding:10px 8px; font-size:12px; font-weight:600;" colspan="2">Товар</th>
        <th style="padding:10px 8px; text-align:center; font-size:12px; font-weight:600; width:17%;">Ціна</th>
        <th style="padding:10px 8px; text-align:center; font-size:12px; font-weight:600; width:15%;">Кількість</th>
        <th style="padding:10px 8px; text-align:center; font-size:12px; font-weight:600; width:17%;">Всього</th>
      </tr>
    </thead>
    <tbody>${confirmationItemRowsHtml(items)}</tbody>
    <tfoot>
      <tr style="background:#fff; color:#000;">
        <td colspan="6" style="padding:14px 18px; text-align:right; border-top:3px solid #000;">
          <div style="font-weight:700; font-size:16px; color:#000;">Всього по замовленню: ${orderTotal.toFixed(2)} грн</div>
          ${discountedTotal ? `<div style="font-size:12px; text-decoration:line-through; color:#000;">${baseTotal.toFixed(2)} грн</div>` : ""}
        </td>
      </tr>
    </tfoot>
  </table>
</body>
</html>`;
}

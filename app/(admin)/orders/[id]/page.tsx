"use client";
import { useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { parseNpAddress } from "@/lib/nova-poshta";
import { Header } from "@/components/admin/header";
import { BusyOverlay } from "@/components/admin/busy-overlay";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "sonner";
import { formatDate } from "@/lib/utils";
import { RETURN_STATUS, RETURN_STATUS_COLOR } from "@/lib/returns";
import { orderStatusLabel } from "@/lib/order-status";
import { isGuestCheckoutEmail, GUEST_CHECKOUT_EMAIL } from "@/lib/guest-checkout";
import { checkEmailForMistakes } from "@/lib/email-typo-check";
import { ConfirmDialog } from "@/components/admin/confirm-dialog";
import { NpAddressPicker } from "@/components/admin/np-address-picker";
import {
  ArrowLeft, Loader2, Zap, Check, CheckCircle2, XCircle,
  AlertTriangle, MinusCircle, FileText, Package, CreditCard,
  Truck, MapPin, Star, Pencil, Plus, X, Search, ClipboardList,
  Mail, Banknote, PackageSearch, SlidersHorizontal, RotateCcw,
  MessageCircle, Building2,
} from "lucide-react";

// "Отримано" used to be its own pipeline step with a separate manual/14-day
// wait before "Завершено" — collapsed into one: once the client has the
// parcel, the order is done, nothing further to wait on.
const PIPELINE = [
  { status: "В роботі",    label: "Опрацювання",  sublabel: "Рахунок + Email",     color: "#d97706" },
  { status: "Оплачено",    label: "Оплата",        sublabel: "Підтверджено",         color: "#2563eb" },
  { status: "Відправлено", label: "Відправлено",   sublabel: "ТТН відстеження",      color: "#7c3aed" },
  { status: "Завершено",   label: "Завершено",     sublabel: "Клієнт отримав",       color: "#059669" },
];

// "Інший платник" requisites — every field optional (see the state block
// and scripts/add-orders-alt-payer-column.sql). `code` is ЄДРПОУ or ІПН;
// the document render picks the label by digit count.
const EMPTY_ALT_PAYER = { name: "", code: "", address: "", iban: "", bank: "", phone: "" };
const ALT_PAYER_FIELDS: { key: keyof typeof EMPTY_ALT_PAYER; label: string; placeholder: string; wide?: boolean }[] = [
  { key: "name",    label: "Назва / ПІБ",      placeholder: "ФОП Іваненко Іван Іванович", wide: true },
  { key: "code",    label: "ЄДРПОУ / ІПН",     placeholder: "1234567890" },
  { key: "phone",   label: "Телефон",          placeholder: "+380..." },
  { key: "address", label: "Адреса",           placeholder: "м. Київ, вул. ...", wide: true },
  { key: "iban",    label: "IBAN",             placeholder: "UA..." },
  { key: "bank",    label: "Банк",             placeholder: "АТ КБ «ПриватБанк»" },
];

// Shared by the stock-confirmation popup and the standalone Step-0 panel.
// Every field optional; only "Назва / ПІБ" is softly required before a save
// goes through (a "Платник" line with nothing in it isn't a document).
function AltPayerFields({
  value, onChange,
}: {
  value: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
}) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 8 }}>
      {ALT_PAYER_FIELDS.map((f) => (
        <div key={f.key} style={f.wide ? { gridColumn: "1 / -1" } : undefined}>
          <Label style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{f.label}</Label>
          <Input
            value={value[f.key] ?? ""}
            onChange={(e) => onChange({ ...value, [f.key]: e.target.value })}
            onClick={(e) => e.stopPropagation()}
            placeholder={f.placeholder}
            style={{ height: 30, fontSize: 12.5, marginTop: 2 }}
          />
        </div>
      ))}
    </div>
  );
}

// Nova Poshta's own brand red — used for every action whose primary
// purpose is a Nova Poshta shipment (postomat, cash-on-delivery, manual
// city/warehouse TTN creation), so it's visually obvious which buttons
// leave this app and talk to NP, distinct from this app's own indigo
// accent and from the order-status pipeline colors above. "Підтвердити
// оплату" stays blue (that button's own purpose is payment, not
// shipping, even though it also creates a TTN as a side effect).
const NP_RED = "linear-gradient(135deg,#e4032e,#b8021f)";

// Shared by every processing-flow DialogContent below — the base component
// centers vertically with no height cap or scroll, so a popup whose content
// can grow (an item checklist, a long email preview) overflowed the
// viewport on ANY screen size with no way to reach the buttons below the
// fold — reported live on desktop with a large order, not just mobile.
// `dvh` not `vh` for the cap: mobile Safari/Chrome report `vh` against the
// LARGEST viewport (address bar hidden), so a `vh`-sized cap sat partly
// behind the address bar whenever it was showing. sm+ gets a bigger margin
// since desktop has more room to spare.
const SCROLLABLE_DIALOG_CLASS =
  "top-4 translate-y-0 max-h-[calc(100dvh-2rem)] overflow-y-auto sm:top-[50%] sm:translate-y-[-50%] sm:max-h-[calc(100dvh-4rem)]";

const ALL_STATUSES = [
  { label: "Новий",        color: "#6b7280" },
  { label: "В роботі",    color: "#d97706" },
  { label: "Оплачено",    color: "#2563eb" },
  { label: "Відправлено", color: "#7c3aed" },
  { label: "Завершено",   color: "#059669" },
  { label: "Скасовано",   color: "#dc2626" },
];

type StepStatus = "ok" | "error" | "skipped" | "warn";
type StepLog = { step: string; status: StepStatus; msg: string; data?: Record<string, unknown> };

const STEP_ICON: Record<StepStatus, React.ReactNode> = {
  ok:      <CheckCircle2  size={15} color="#059669" />,
  error:   <XCircle       size={15} color="#dc2626" />,
  warn:    <AlertTriangle size={15} color="#d97706" />,
  skipped: <MinusCircle   size={15} color="#9ca3af" />,
};

const STEP_BG: Record<StepStatus, string> = {
  ok:      "rgba(16,185,129,0.10)",
  error:   "rgba(239,68,68,0.10)",
  warn:    "rgba(245,158,11,0.10)",
  skipped: "rgba(148,163,184,0.07)",
};

export default function OrderDetailPage() {
  const params  = useParams<{ id: string }>();
  const router  = useRouter();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [order,       setOrder]       = useState<any>(null);
  const [saving,      setSaving]      = useState(false);
  const [processing,  setProcessing]  = useState(false);
  const [confirming,  setConfirming]  = useState(false);
  const [status,      setStatus]      = useState("");
  // The pipeline step card (step = PIPELINE.findIndex(...) below) renders
  // off `status` — fine for every OTHER setStatus call site (autoProcess,
  // markShipped, advanceStatus), which only ever set it right after their
  // own request already committed the transition. The "Ручне управління"
  // dropdown is different: picking a new value there is just a draft until
  // "Зберегти" is clicked. It used to write straight into `status`, so
  // merely opening the dropdown and picking e.g. "Завершено" instantly
  // collapsed the (much taller) in-progress step card above into the tiny
  // "completed" one — a sudden page-height change far above the visible
  // "Ручне управління"/"Товари замовлення" cards that looked like an
  // autoscroll throwing the page down to them. statusDraft is the
  // dropdown's own state; it's kept in sync with `status` everywhere
  // `status` is set from a confirmed source, but only save() below ever
  // promotes it back into `status` (via the refreshOrder() it awaits).
  const [statusDraft, setStatusDraft] = useState("");
  const [notes,       setNotes]       = useState("");
  const [ttn,         setTtn]         = useState("");
  const [processLog,  setProcessLog]  = useState<StepLog[] | null>(null);
  const [confirmLog,  setConfirmLog]  = useState<StepLog[] | null>(null);
  const [ttnInputVal, setTtnInputVal] = useState("");
  const [ttnError,    setTtnError]    = useState("");
  const [checkingNp,  setCheckingNp]  = useState(false);

  // Cancel TTN — only ever offered for TTNs the CRM itself created via the
  // API (order.ttn_auto_created); manually-typed TTNs might belong to a
  // shipment that already left our control, so those aren't touchable here.
  const [showCancelTtnDialog, setShowCancelTtnDialog] = useState(false);
  const [cancellingTtn, setCancellingTtn] = useState(false);

  // Warehouse stock-confirmation popup — shown before "Опрацювати замовлення"
  // so a warehouse worker visually confirms every item is physically in
  // stock before the invoice/email pipeline fires.
  const [showStockConfirm, setShowStockConfirm] = useState(false);
  // Guest-checkout warning — shown INSTEAD of the stock-confirm popup above
  // when this order's login is the storefront's shared placeholder (see
  // lib/guest-checkout.ts): no automated email will ever reach this
  // address, so a manager needs to check the customer's real phone/name
  // and call them before processing normally. "Все одно опрацювати"
  // proceeds straight to openStockConfirm exactly as if this check hadn't
  // fired at all — the email-skip itself is enforced server-side
  // regardless (see /api/orders/[id]/process), so overriding here only
  // ever skips the warning, never the "don't email the fake address" rule.
  const [showGuestCheckoutWarning, setShowGuestCheckoutWarning] = useState(false);
  const [stockChecks, setStockChecks] = useState<Record<number, boolean>>({});
  // Forces which supplier (settings "Постачальник 1"/"Постачальник 2") the
  // invoice/waybill for this order is generated from, overriding the
  // automatic amount-vs-threshold pick — "auto" leaves that pick alone.
  const [supplierOverride, setSupplierOverride] = useState<"auto" | "1" | "2">("auto");
  const [supplierNames, setSupplierNames] = useState<{ 1: string; 2: string }>({ 1: "", 2: "" });
  // Client discount %% — prefilled from the order's own override
  // (order.discount_percent) or the client's rank-based default
  // (order.clientDiscountPercent, see lib/pricing.ts), editable here and
  // via the separate "змінити знижку і надіслати повторно" control once
  // the order is already in progress (see resendWithDiscount below).
  const [discountInput, setDiscountInput] = useState("5");
  // False until a manager actually types into "Знижка клієнта, %"
  // themselves — while false, the field auto-refreshes to whatever
  // resolveEffectiveDiscountForOrder (lib/pricing.ts) says should
  // currently apply (e.g. jumping to a category's own 20%-at-1000-units
  // bulk discount the moment a quantity edit in this same popup crosses
  // that threshold), instead of sitting on a stale flat default. Once
  // touched, it stops auto-refreshing AND is sent to /process as a
  // genuine override (forceDiscountPercent) that wins even over a
  // category/tier discount — see confirmStockAndProcess.
  const [discountTouched, setDiscountTouched] = useState(false);
  // Mirrors discountTouched for refreshDiscountPreview's async callback to
  // read synchronously (a functional setState would work too, but a ref
  // reads without also having to thread a no-op state update through it —
  // matches itemSaveGenerationRef's own reasoning elsewhere on this page).
  const discountTouchedRef = useRef(false);
  const [resendingDiscount, setResendingDiscount] = useState(false);
  // "Застосувати примусово знижку" — its own deliberate, separately-
  // confirmed action (see process/route.ts's own comment on
  // forceDiscountPercent for why this must never be a side effect of
  // something else, like the ordinary "Змінити і надіслати повторно"
  // button used to make it). showForceDiscountConfirm gates a confirm
  // dialog since this can genuinely overcharge/undercharge relative to
  // what a category's own bulk discount would give — not a click to make
  // casually.
  const [showForceDiscountConfirm, setShowForceDiscountConfirm] = useState(false);
  const [forcingDiscount, setForcingDiscount] = useState(false);
  // Organization/ЄДРПОУ — prefilled from order.is_organization/order.edrpou
  // (set either by the storefront checkout or a manager here) but always
  // editable, same override relationship as the manual-TTN dialog's own
  // copy of this pair (see openNpManualDialog below). Saved via
  // /api/orders/[id]/process, alongside either the first "Опрацювати
  // замовлення" or a later "змінити і надіслати повторно" — see autoProcess
  // and resendWithDiscount.
  const [orgCheckbox, setOrgCheckbox] = useState(false);
  const [edrpouInput, setEdrpouInput] = useState("");
  // "Оплата за доставку безготівково" — only ever shown/meaningful once
  // orgCheckbox (ЄДРПОУ) is on; see scripts/add-orders-np-noncash-payment-
  // column.sql. Same save path as orgCheckbox/edrpouInput above (process
  // route), and forced false there the moment isOrganization is false.
  const [nonCashCheckbox, setNonCashCheckbox] = useState(false);
  const [savingNonCash, setSavingNonCash] = useState(false);

  // "Інший платник" — the invoice's "Платник" line and the waybill's
  // "Покупець" line get issued to this ФОП/entity instead of the parcel
  // recipient (who stays the Nova Poshta recipient regardless). Every field
  // optional — a manager pastes whatever requisites the client sent. Stored
  // as one JSONB blob on the order (scripts/add-orders-alt-payer-column.sql)
  // via /api/orders/[id]/alt-payer (the standalone panel's "Перегенерувати
  // документи" button) or /api/orders/[id]/process (the stock-check popup).
  // Editing here never re-sends anything to the client — the docs/PDF/Viber
  // links just read the new data on next open.
  const [altPayerOn, setAltPayerOn] = useState(false);
  const [altPayer, setAltPayer] = useState<Record<string, string>>(EMPTY_ALT_PAYER);
  const [savingAltPayer, setSavingAltPayer] = useState(false);

  function fillAltPayerFrom(data: { alt_payer?: Record<string, string> | null }) {
    const ap = data.alt_payer;
    setAltPayerOn(!!ap && Object.keys(ap).length > 0);
    setAltPayer({ ...EMPTY_ALT_PAYER, ...(ap ?? {}) });
  }

  // The blob to send — null when the checkbox is off or every field is blank.
  function altPayerPayload() {
    if (!altPayerOn) return null;
    const clean = Object.fromEntries(Object.entries(altPayer).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));
    return Object.keys(clean).length ? clean : null;
  }

  // Resend email — lets a manager fix a typo'd address before either the
  // payment-request or payment-confirmed letter is (re)sent via the
  // preview/edit dialog below, without re-running the whole
  // process/confirm-payment pipeline (no TTN/status side-effects).
  const [resendEmail, setResendEmail] = useState("");
  const [editingResendEmail, setEditingResendEmail] = useState(false);
  const [fixingEmailTypo, setFixingEmailTypo] = useState(false);

  // Postomat shipping — Nova Poshta only releases postomat parcels once
  // fully prepaid and wants real per-parcel dimensions (OptionsSeat), so it
  // gets its own button + small form instead of the plain "Підтвердити
  // оплату" flow, which is hidden entirely for postomat destinations.
  const [showPostomatDialog, setShowPostomatDialog] = useState(false);
  const [postomatForm, setPostomatForm] = useState({ weight: "1", length: "20", width: "15", height: "10" });
  const [postomatSubmitting, setPostomatSubmitting] = useState(false);

  // Cash-on-delivery ("накладений платіж") — resolve what would be sent to
  // Nova Poshta first (read-only), show it for review, only then create the
  // TTN. Not offered at all for postomat destinations (see above).
  const [showCodDialog, setShowCodDialog] = useState(false);
  const [codPreview, setCodPreview] = useState<Record<string, unknown> | null>(null);
  const [codPreviewError, setCodPreviewError] = useState("");
  const [codLoadingPreview, setCodLoadingPreview] = useState(false);
  const [codSubmitting, setCodSubmitting] = useState(false);
  const [codAmountInput, setCodAmountInput] = useState("");

  // Передоплата — persisted on the order (`orders.prepayment`) so the
  // накладений платіж amount always reflects what the customer still owes,
  // not the full order total.
  const [prepaymentInput, setPrepaymentInput] = useState("0");
  const [savingPrepayment, setSavingPrepayment] = useState(false);

  // Manual invoice-number generation — the invoice/waybill/email pipeline
  // already falls back to the order id when doc_field_1 isn't set, so this
  // mainly unlocks the "Рахунок"/"Накладна" quick-view buttons without
  // running the full autoProcess pipeline (status change, stock popup).
  const [generatingInvoice, setGeneratingInvoice] = useState(false);

  // Standalone TTN (re)generation from the Manual Control panel — retries
  // just the TTN step (no email/status side-effects), e.g. after a
  // transient Nova Poshta error.
  const [generatingTtn, setGeneratingTtn] = useState(false);
  const [ttnGenError, setTtnGenError] = useState("");
  // Quick "just the weight was too high for the sender/recipient branch"
  // retry (see translateNpError in lib/nova-poshta.ts) — a manager types a
  // smaller kg and regenerates without going through the full "Вручну"
  // city/warehouse picker, which would otherwise be the only way to
  // override weight even when the parsed city/warehouse were already
  // correct. Shown only once a TTN attempt has actually failed; cleared on
  // every fresh attempt so a stale number never lingers into an unrelated
  // later failure.
  const [ttnWeightOverride, setTtnWeightOverride] = useState("");

  // Manual Nova Poshta city/warehouse picker — the escape hatch offered
  // whenever automatic TTN creation can't parse the order's free-text
  // delivery address (or the city/warehouse it names isn't found in NP):
  // search-as-you-type against NP's own API instead of fixing the address
  // text, then create the TTN with the refs picked here.
  const [showNpManualDialog, setShowNpManualDialog] = useState(false);
  const [npCityQuery, setNpCityQuery] = useState("");
  const [npCityResults, setNpCityResults] = useState<{ ref: string; description: string }[]>([]);
  const [npCitySelected, setNpCitySelected] = useState<{ ref: string; description: string } | null>(null);
  const [npCitySearching, setNpCitySearching] = useState(false);
  const [npWhQuery, setNpWhQuery] = useState("");
  const [npWhResults, setNpWhResults] = useState<{ ref: string; description: string; number: string; isPostomat: boolean }[]>([]);
  const [npWhSelected, setNpWhSelected] = useState<{ ref: string; description: string; number: string; isPostomat: boolean } | null>(null);
  const [npWhSearching, setNpWhSearching] = useState(false);
  const [npManualSeat, setNpManualSeat] = useState({ weight: "1", length: "20", width: "15", height: "10" });
  const [npManualSubmitting, setNpManualSubmitting] = useState(false);
  const [npManualError, setNpManualError] = useState("");
  // Pre-filled from order.is_organization/order.edrpou when the dialog
  // opens (see openNpManualDialog) but always manager-editable — the order
  // may not carry these at all (older order / storefront hasn't been
  // updated to send them yet), in which case it just starts unchecked.
  const [npManualIsOrg, setNpManualIsOrg] = useState(false);
  const [npManualEdrpou, setNpManualEdrpou] = useState("");
  const [npManualNonCash, setNpManualNonCash] = useState(false);
  // Revealed only after a failed organization attempt (see submitNpManual)
  // — the "якщо не підтягне, проси заповнити інші дані" retry path: an
  // org's real pickup contact often isn't order.person/order.phone, and
  // this is also the fix if NP's ContactPerson/save rejects the order's own
  // phone format.
  const [npManualOrgContactFailed, setNpManualOrgContactFailed] = useState(false);
  const [npManualOrgContactName, setNpManualOrgContactName] = useState("");
  const [npManualOrgContactPhone, setNpManualOrgContactPhone] = useState("");

  useEffect(() => {
    if (!showNpManualDialog || npCityQuery.trim().length < 2) return;
    const t = setTimeout(async () => {
      setNpCitySearching(true);
      try {
        const res = await fetch(`/api/nova-poshta/cities?q=${encodeURIComponent(npCityQuery)}`);
        const data = await res.json();
        setNpCityResults(Array.isArray(data) ? data : []);
      } finally {
        setNpCitySearching(false);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [npCityQuery, showNpManualDialog]);

  useEffect(() => {
    if (!npCitySelected) return;
    const t = setTimeout(async () => {
      setNpWhSearching(true);
      try {
        const res = await fetch(`/api/nova-poshta/warehouses?cityRef=${npCitySelected.ref}&q=${encodeURIComponent(npWhQuery)}`);
        const data = await res.json();
        setNpWhResults(Array.isArray(data) ? data : []);
      } finally {
        setNpWhSearching(false);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [npWhQuery, npCitySelected]);

  // Manual control card gets scrolled into view + briefly highlighted when
  // an automated flow (postomat/COD) fails and a manager needs the escape
  // hatch instead of retrying the API.
  const manualCardRef = useRef<HTMLDivElement>(null);
  const [manualHighlight, setManualHighlight] = useState(false);

  // Explicit "Ручне керування" menu — available at every step, mirrors the
  // automatic pipeline's own steps (stock check, invoice, email) but lets a
  // manager trigger each individually instead of running the whole thing.
  const [showManualPanel, setShowManualPanel] = useState(false);
  const [stockCheckResult, setStockCheckResult] = useState<{ status: "ok" | "warn"; msg: string } | null>(null);
  const [stockChecking, setStockChecking] = useState(false);

  // Email preview/edit — review the exact rendered email (and optionally
  // add a personal note) before actually sending it.
  const [showEmailPreview, setShowEmailPreview] = useState(false);
  const [emailPreviewKind, setEmailPreviewKind] = useState<"invoice" | "confirmed" | "welcome" | null>(null);
  const [emailPreviewLoading, setEmailPreviewLoading] = useState(false);
  const [emailPreviewSubject, setEmailPreviewSubject] = useState("");
  const [emailPreviewNote, setEmailPreviewNote] = useState("");
  const [emailPreviewHtml, setEmailPreviewHtml] = useState("");
  const [emailSending, setEmailSending] = useState(false);

  function goToManualControl() {
    setShowPostomatDialog(false);
    setShowCodDialog(false);
    manualCardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    setManualHighlight(true);
    setTimeout(() => setManualHighlight(false), 2200);
  }

  // "Замовник" edit — order.person/phone/addr_delivery is NOT a separate
  // recipient's data despite the variable names this carries elsewhere
  // (lib/order-documents.ts's recipientLines/buildOrdererLines) — it's the
  // ЗАМОВНИК per the business's own definition, and every invoice/waybill/
  // Nova Poshta shipment is built from exactly these three columns (see
  // buildOrdererLines' own comment). "Отримувач" on the order page mirrors
  // these same values read-only — there is no independent recipient data
  // to edit there, so this is the ONE edit surface for all of it. login
  // re-points the order at a different account entirely; original_client_name
  // is a this-order-only display name (see its own column comment) for
  // when the account holder wants to be addressed differently in emails
  // without changing their real account. order.customer (the account's
  // OWN stored profile, see app/api/orders/[id]/route.ts) is shown
  // read-only as supplementary info only — editing it here would silently
  // change that person's account for every other order too.
  const [editingOrderer, setEditingOrderer] = useState(false);
  const [ordererDraft, setOrdererDraft] = useState({ login: "", original_client_name: "", person: "", phone: "", addr_delivery: "", pay_method: "" });
  const [savingOrderer, setSavingOrderer] = useState(false);

  // Returns
  const [returnProduct, setReturnProduct] = useState("");
  const [returnQty, setReturnQty] = useState("1");
  const [returnReason, setReturnReason] = useState("");
  const [submittingReturn, setSubmittingReturn] = useState(false);

  // Items edit
  const [editingItems, setEditingItems] = useState(false);
  const [savingItemId, setSavingItemId] = useState<number | null>(null);
  // Ids with a local price/quantity edit not yet confirmed saved —
  // updateItemField only ever touched client state, so a manager who
  // edited a row and clicked "Завершити редагування" without also
  // clicking that row's own checkmark lost the edit silently (nothing
  // was ever sent to the server, so invoices/накладні built from
  // orders_item never changed). Tracked so both the per-field onBlur
  // auto-save and the "Завершити редагування" flush below know what
  // still needs saving. See updateItemField/saveItem/finishEditingItems.
  const [dirtyItemIds, setDirtyItemIds] = useState<Set<number>>(new Set());
  const [finishingEdit, setFinishingEdit] = useState(false);
  // Guards against a slow/earlier saveItem() call for the same row
  // clobbering local state with its (now stale) result after a NEWER edit
  // already started saving — e.g. tab out of quantity (fires a save),
  // then immediately retype price before that first request returns: its
  // response landing after the price edit's own save would otherwise
  // overwrite the just-saved manual price back to the quantity-only
  // recompute. Bumped at the start of every saveItem() call for an item;
  // a response is only applied if its call is still the latest one.
  const itemSaveGenerationRef = useRef<Map<number, number>>(new Map());
  const [itemSearch, setItemSearch] = useState("");
  const [itemSearching, setItemSearching] = useState(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [itemSearchResults, setItemSearchResults] = useState<any[]>([]);
  // Dashed "+" add-item panel — shared between the main items table and the
  // stock-check popup below, since only one is ever actually visible/
  // interactive at a time (the popup overlays the page).
  const [showAddItem, setShowAddItem] = useState(false);
  // Soft-remove confirm — see toggleItemActive. Removing (unlike restoring)
  // asks first since it releases reserved stock and drops the line from
  // the invoice/TTN weight.
  const [removeItemConfirm, setRemoveItemConfirm] = useState<{ id: number; title: string } | null>(null);

  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    apiFetch<any>(`/api/orders/${params.id}`).then((data) => {
      if (!data) return;
      setOrder(data);
      // Legacy raw statuses like "Получен"/"Отримано" (storefront's "we
      // received the order", not a distinct pipeline stage — see
      // isNewStatus() in lib/order-status.ts) get normalized to the
      // canonical "Новий" here, same as everywhere else it's displayed
      // (/orders list, dashboard). Editing this dropdown must never offer
      // the raw legacy string as its own option.
      setStatus(orderStatusLabel(data.status));
      setStatusDraft(orderStatusLabel(data.status));
      setNotes(data.notes ?? "");
      setTtn(data.ttn ?? "");
      setResendEmail(data.login ?? "");
      setPrepaymentInput(String(data.prepayment ?? 0));
      setDiscountInput(String(data.discount_percent ?? data.clientDiscountPercent ?? 5));
      setOrgCheckbox(!!data.is_organization);
      setEdrpouInput(data.edrpou ?? "");
      setNonCashCheckbox(!!data.np_noncash_payment);
      fillAltPayerFrom(data);
    });
  }, [params.id]);

  // Supplier names shown in parens on the "Постачальник для рахунку"
  // picker in the stock-confirmation popup, so a manager can tell the two
  // apart by who they actually are, not just "1"/"2".
  useEffect(() => {
    apiFetch<{ value: string; text: string }[]>("/api/settings").then((data) => {
      if (!data) return;
      setSupplierNames({
        1: data.find((s) => s.value === "supplier_name")?.text ?? "",
        2: data.find((s) => s.value === "supplier2_name")?.text ?? "",
      });
    });
  }, []);

  async function refreshOrder() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updated = await apiFetch<any>(`/api/orders/${params.id}`);
    // Keep the separate `ttn` input state (manual "Ручне керування" field)
    // in sync with the server value — otherwise it goes stale the moment a
    // TTN is created automatically (confirmPayment/postomat/COD, which
    // only update `order.ttn` via this same refresh), and the next save()
    // from that panel would silently overwrite the real TTN with the
    // stale empty value. See advanceStatus() above for the other half of
    // this same bug class.
    if (updated) { setOrder(updated); setStatus(orderStatusLabel(updated.status)); setStatusDraft(orderStatusLabel(updated.status)); setPrepaymentInput(String(updated.prepayment ?? 0)); setTtn(updated.ttn ?? ""); }
  }

  // Silently checks Nova Poshta's delivery status once whenever a shipped
  // order with a TTN is opened, so the status advances to "Завершено" on
  // its own instead of only updating via the once-a-day cron
  // (vercel.json) or an explicit "Перевірити статус НП" click. Quiet on
  // failure/not-yet-delivered — this is a background convenience, not a
  // user-initiated action, so it shouldn't toast noise on every visit.
  useEffect(() => {
    if (!order?.ttn) return;
    const s = (order.status ?? "").toLowerCase();
    if (!s.includes("відправлен") && !s.includes("отправлен")) return;
    (async () => {
      try {
        const res = await fetch(`/api/cron/sync-ttn-status?orderId=${params.id}`);
        const data = await res.json();
        const entry = data.log?.[0];
        if (res.ok && entry?.delivered) {
          toast.success("Нова Пошта підтвердила отримання — статус оновлено");
          await refreshOrder();
        } else if (res.ok && entry?.reverted) {
          toast.warning("ТТН ще не здано до відправки — статус повернуто на «Оплачено»");
          await refreshOrder();
        }
      } catch {
        // silent — background check only
      }
    })();
    // params.id/refreshOrder are stable for the life of this page (route
    // param + a function closing over it) — only order's own fields
    // should re-trigger this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id, order?.ttn, order?.status]);

  async function save() {
    setSaving(true);
    // A TTN typed here overwrites whatever it was — if that differs from
    // what's on the order, it's a manual edit, so the "created via CRM"
    // flag (which gates the cancel-TTN button) no longer applies.
    const ttnChanged = ttn.trim() !== (order.ttn ?? "");
    await fetch(`/api/orders/${params.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: statusDraft, notes, ttn: ttn.trim() || null, ...(ttnChanged ? { ttn_auto_created: false } : {}) }),
    });
    toast.success("Збережено!");
    setSaving(false);
    await refreshOrder();
  }

  function markDiscountTouched() {
    discountTouchedRef.current = true;
    setDiscountTouched(true);
  }

  function openStockConfirm() {
    setStockChecks({});
    setSupplierOverride("auto");
    // Instant value so the popup never opens blank — refreshDiscountPreview
    // (below) immediately supersedes this with the real category-aware
    // figure once it resolves.
    setDiscountInput(String(order.discount_percent ?? order.clientDiscountPercent ?? 5));
    discountTouchedRef.current = false;
    setDiscountTouched(false);
    setOrgCheckbox(!!order.is_organization);
    setEdrpouInput(order.edrpou ?? "");
    setNonCashCheckbox(!!order.np_noncash_payment);
    fillAltPayerFrom(order);
    setShowStockConfirm(true);
    refreshDiscountPreview();
  }

  // Pulls what "Знижка клієнта, %" SHOULD show right now (category/tier
  // bulk discount if any active item's quantity qualifies, else the
  // client's own rank/order-level default — see
  // resolveEffectiveDiscountForOrder in lib/pricing.ts) and applies it,
  // UNLESS a manager already typed their own value into that field this
  // session (see discountTouched) — never clobber a deliberate override.
  async function refreshDiscountPreview() {
    try {
      const res = await fetch(`/api/orders/${params.id}/discount-preview`);
      if (!res.ok) return;
      const data = await res.json();
      if (!discountTouchedRef.current && typeof data.discountPercent === "number") {
        setDiscountInput(String(data.discountPercent));
      }
    } catch { /* best-effort preview — a failed refresh just leaves the field as-is */ }
  }

  // Entry point for the "Опрацювати замовлення" button — routes through
  // the guest-checkout warning first when this order has no real customer
  // email on file (see showGuestCheckoutWarning above).
  function handleProcessClick() {
    if (isGuestCheckoutEmail(order.login)) {
      setShowGuestCheckoutWarning(true);
    } else {
      openStockConfirm();
    }
  }

  async function confirmStockAndProcess() {
    if (orgCheckbox && !edrpouInput.trim()) { toast.error("Вкажіть код ЄДРПОУ для організації"); return; }
    if (altPayerOn && !altPayer.name.trim()) { toast.error("Вкажіть щонайменше назву іншого платника"); return; }
    setShowStockConfirm(false);
    const discountPercent = parseFloat(discountInput);
    await autoProcess(supplierOverride, Number.isFinite(discountPercent) ? discountPercent : undefined);
  }

  async function autoProcess(supplier?: "auto" | "1" | "2", discountPercent?: number) {
    setProcessing(true);
    setProcessLog(null);
    setStatus("В роботі");
    setStatusDraft("В роботі");
    try {
      const res  = await fetch(`/api/orders/${params.id}/process`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          supplierOverride: supplier === "1" ? 1 : supplier === "2" ? 2 : null,
          isOrganization: orgCheckbox,
          edrpou: orgCheckbox ? edrpouInput.trim() : undefined,
          nonCashPayment: orgCheckbox ? nonCashCheckbox : undefined,
          altPayer: altPayerPayload(),
          // newDiscountPercent is only ever the FALLBACK rate now (see
          // process/route.ts's own comment) — an item's own qualifying
          // category discount always wins regardless of this value, so
          // there's no separate "force" flag to send anymore.
          ...(discountPercent !== undefined ? { discountPercent } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка"); return; }
      setProcessLog(data.log);
      await refreshOrder();
      const hasError = data.log.some((l: StepLog) => l.status === "error");
      if (hasError) toast.warning("Опрацьовано з помилками");
      else          toast.success("Замовлення опрацьовано!");
    } catch { toast.error("Помилка з'єднання"); }
    finally  { setProcessing(false); }
  }

  // "Перегенерувати документи" on the standalone «Інший платник» panel —
  // store-only (see /api/orders/[id]/alt-payer). The invoice/waybill (their
  // quick-view links, the PDF attachments, the Viber-message doc links) all
  // read orders.alt_payer fresh on next open, so saving IS the regenerate;
  // nothing is re-emailed to the client here.
  async function saveAltPayer() {
    if (altPayerOn && !altPayer.name.trim()) { toast.error("Вкажіть щонайменше назву платника"); return; }
    setSavingAltPayer(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/alt-payer`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ altPayer: altPayerPayload() }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка"); return; }
      fillAltPayerFrom({ alt_payer: data.altPayer });
      await refreshOrder();
      toast.success(data.altPayer ? "Платника збережено — документи оновлено" : "Іншого платника вимкнено — документи на клієнта");
    } catch { toast.error("Помилка з'єднання"); }
    finally { setSavingAltPayer(false); }
  }

  // "Змінити знижку і надіслати повторно" — used once the order already
  // has an invoice (order.doc_field_1 set): recomputes every active item's
  // price from its price_base at the new %%, regenerates the invoice, and
  // resends it with the "Ми перерахували вартість товару..." copy (see
  // lib/email-templates.ts's "discountChanged" reason) instead of the
  // normal "Наявність підтверджено" text — then leaves the order at "В
  // роботі" (awaiting payment), same as first-time processing.
  //
  // discountPercent here only sets the FALLBACK rate (same as the
  // stock-confirm popup's own field) — an item whose own quantity already
  // qualifies for its category's bulk discount keeps that discount
  // regardless of what's typed here; see process/route.ts's own comment
  // for why a flat "force, ignore category" mode used to exist and got
  // removed (order 21526 charged 12635.06 instead of the invoiced
  // 10955.06 because of it).
  async function resendWithDiscount() {
    const discountPercent = parseFloat(discountInput);
    if (!Number.isFinite(discountPercent) || discountPercent < 0) { toast.error("Некоректна знижка"); return; }
    if (orgCheckbox && !edrpouInput.trim()) { toast.error("Вкажіть код ЄДРПОУ для організації"); return; }
    setResendingDiscount(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/process`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          discountPercent,
          isOrganization: orgCheckbox,
          edrpou: orgCheckbox ? edrpouInput.trim() : undefined,
          nonCashPayment: orgCheckbox ? nonCashCheckbox : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка"); return; }
      await refreshOrder();
      const hasError = data.log.some((l: StepLog) => l.status === "error");
      if (hasError) toast.warning("Надіслано з помилками");
      else          toast.success("Знижку застосовано, рахунок надіслано повторно!");
    } catch { toast.error("Помилка з'єднання"); }
    finally { setResendingDiscount(false); }
  }

  // "Застосувати примусово знижку" — deliberately its OWN action, never
  // bundled into resendWithDiscount above. Sends forceDiscountPercent:
  // true, which makes process/route.ts apply this %% straight to every
  // active item (computeFlatItemPricing), bypassing any category/quantity
  // bulk discount those items would otherwise get — see that route's own
  // comment for exactly why this must stay separate and confirmed rather
  // than a side effect of some other button.
  // "Зберегти безготівковий" — saves ONLY the Організація (ЄДРПОУ) / non-
  // cash checkboxes, for the common case where that's the only thing that
  // actually changed. Deliberately its own endpoint rather than
  // resendWithDiscount/forceApplyDiscount above — those go through
  // /api/orders/[id]/process, which always re-sends the invoice email and
  // can touch pricing, even when nothing about the price or invoice
  // changed.
  async function saveNonCash() {
    if (orgCheckbox && !edrpouInput.trim()) { toast.error("Вкажіть код ЄДРПОУ для організації"); return; }
    setSavingNonCash(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/noncash`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          isOrganization: orgCheckbox,
          edrpou: orgCheckbox ? edrpouInput.trim() : undefined,
          nonCashPayment: orgCheckbox ? nonCashCheckbox : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка"); return; }
      await refreshOrder();
      toast.success("Збережено — нічого не надсилалось клієнту");
    } catch { toast.error("Помилка з'єднання"); }
    finally { setSavingNonCash(false); }
  }

  async function forceApplyDiscount() {
    const discountPercent = parseFloat(discountInput);
    if (!Number.isFinite(discountPercent) || discountPercent < 0) { toast.error("Некоректна знижка"); return; }
    if (orgCheckbox && !edrpouInput.trim()) { toast.error("Вкажіть код ЄДРПОУ для організації"); return; }
    setForcingDiscount(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/process`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          discountPercent,
          forceDiscountPercent: true,
          isOrganization: orgCheckbox,
          edrpou: orgCheckbox ? edrpouInput.trim() : undefined,
          nonCashPayment: orgCheckbox ? nonCashCheckbox : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка"); return; }
      await refreshOrder();
      const hasError = data.log.some((l: StepLog) => l.status === "error");
      if (hasError) toast.warning("Надіслано з помилками");
      else          toast.success("Знижку примусово застосовано до всіх товарів, рахунок надіслано повторно!");
    } catch { toast.error("Помилка з'єднання"); }
    finally { setForcingDiscount(false); }
  }

  async function confirmPayment() {
    setConfirming(true);
    setConfirmLog(null);
    try {
      const res  = await fetch(`/api/orders/${params.id}/confirm-payment`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка"); return; }
      setConfirmLog(data.log);
      await refreshOrder();
      const hasError = data.log.some((l: StepLog) => l.status === "error");
      if (hasError) toast.warning("Підтверджено з помилками");
      else          toast.success("Оплату підтверджено!");
    } catch { toast.error("Помилка з'єднання"); }
    finally  { setConfirming(false); }
  }

  async function submitPostomat() {
    const weight = parseFloat(postomatForm.weight);
    const length = parseFloat(postomatForm.length);
    const width  = parseFloat(postomatForm.width);
    const height = parseFloat(postomatForm.height);
    if (![weight, length, width, height].every((n) => Number.isFinite(n) && n > 0)) {
      toast.error("Заповніть коректні габарити посилки"); return;
    }
    setPostomatSubmitting(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/ttn/postomat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ weight, length, width, height }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка"); return; }
      setConfirmLog(data.log);
      setShowPostomatDialog(false);
      await refreshOrder();
      const hasError = data.log.some((l: StepLog) => l.status === "error");
      if (hasError) toast.warning("Відправлено на поштомат з помилками");
      else          toast.success("ТТН на поштомат створено!");
    } catch { toast.error("Помилка з'єднання"); }
    finally { setPostomatSubmitting(false); }
  }

  async function generateInvoiceManually() {
    setGeneratingInvoice(true);
    try {
      const res = await fetch(`/api/orders/${params.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doc_field_1: order.doc_field_1 || String(order.id) }),
      });
      if (!res.ok) { toast.error("Не вдалося сформувати рахунок"); return; }
      await refreshOrder();
      toast.success("Рахунок сформовано");
    } catch { toast.error("Помилка з'єднання"); }
    finally { setGeneratingInvoice(false); }
  }

  function openManualPanel() {
    setShowManualPanel(true);
    if (!stockCheckResult) runStockCheck();
  }

  async function runStockCheck() {
    setStockChecking(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/stock-check`);
      const data = await res.json();
      setStockCheckResult(data);
    } catch { toast.error("Помилка з'єднання"); }
    finally { setStockChecking(false); }
  }

  async function generateTtnManually(opts: { weight?: number } = {}) {
    setGeneratingTtn(true);
    setTtnGenError("");
    try {
      const body: Record<string, unknown> = {
        // Always sent explicitly (not left to /ttn/generate's own DB
        // fallback) — a retry after a "перевищено X кг" error must never
        // silently drop back to Cash/individual just because this call
        // happens to omit them. Sourced from the same state the stock-
        // confirm popup and «Організація (ЄДРПОУ)» card edit, so whatever
        // a manager sees checked there (or edits right in the retry panel
        // below, see the ttnGenError block) is exactly what gets resent —
        // and re-persisted to the order by the route itself.
        isOrganization: orgCheckbox,
        edrpou: orgCheckbox ? edrpouInput.trim() : undefined,
        nonCashPayment: orgCheckbox ? nonCashCheckbox : undefined,
      };
      if (opts.weight) body.weight = opts.weight;
      const res = await fetch(`/api/orders/${params.id}/ttn/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) { setTtnGenError(data.error ?? "Помилка"); toast.error(data.error ?? "Помилка"); return; }
      setTtnWeightOverride("");
      await refreshOrder();
      toast.success(data.demo ? `ТТН згенеровано (демо): ${data.ttn}` : `ТТН ${data.ttn} створено`);
      // Nova Poshta can silently adjust the request (e.g. downgrade
      // PaymentMethod:"NonCash" to Cash when the ЄДРПОУ has no active
      // безготівковий договір with them) — see npCreateTtn's own comment.
      // Surfaced here instead of a manager only finding out in NP's cabinet.
      // No explicit duration override anymore — every toast in the app
      // (see app/layout.tsx's <Toaster duration={1000}>) disappears after
      // 1s now, this one included, per explicit instruction to apply that
      // uniformly with no exceptions even for longer diagnostic text.
      if (data.npWarnings?.length) toast.warning(`Нова Пошта: ${data.npWarnings.join("; ")}`);
    } catch { setTtnGenError("Помилка з'єднання"); toast.error("Помилка з'єднання"); }
    finally { setGeneratingTtn(false); }
  }

  function openNpManualDialog() {
    setNpCityQuery(""); setNpCityResults([]); setNpCitySelected(null);
    setNpWhQuery(""); setNpWhResults([]); setNpWhSelected(null);
    setNpManualSeat({ weight: "1", length: "20", width: "15", height: "10" });
    setNpManualError("");
    setNpManualIsOrg(!!order?.is_organization);
    setNpManualEdrpou(order?.edrpou ?? "");
    setNpManualNonCash(!!order?.np_noncash_payment);
    setNpManualOrgContactFailed(false);
    setNpManualOrgContactName(order?.person ?? "");
    setNpManualOrgContactPhone(order?.phone ?? "");
    setShowNpManualDialog(true);
  }

  async function submitNpManual() {
    if (!npCitySelected || !npWhSelected) { setNpManualError("Оберіть місто і відділення/поштомат"); return; }
    if (npManualIsOrg && !npManualEdrpou.trim()) { setNpManualError("Вкажіть код ЄДРПОУ для організації"); return; }
    setNpManualSubmitting(true);
    setNpManualError("");
    try {
      const body: Record<string, unknown> = {
        cityRef: npCitySelected.ref,
        warehouseRef: npWhSelected.ref,
        isPostomat: npWhSelected.isPostomat,
        isOrganization: npManualIsOrg,
        edrpou: npManualIsOrg ? npManualEdrpou.trim() : undefined,
        nonCashPayment: npManualIsOrg ? npManualNonCash : undefined,
        // Only sent once the manager has actually edited the revealed
        // retry fields — an empty override would otherwise silently
        // replace a perfectly good order.person/order.phone with "".
        orgContactName: npManualIsOrg && npManualOrgContactFailed ? npManualOrgContactName.trim() : undefined,
        orgContactPhone: npManualIsOrg && npManualOrgContactFailed ? npManualOrgContactPhone.trim() : undefined,
      };
      if (npWhSelected.isPostomat) {
        body.seat = {
          weight: parseFloat(npManualSeat.weight),
          length: parseFloat(npManualSeat.length),
          width: parseFloat(npManualSeat.width),
          height: parseFloat(npManualSeat.height),
        };
      }
      const res = await fetch(`/api/orders/${params.id}/ttn/manual`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        setNpManualError(data.error ?? "Помилка");
        toast.error(data.error ?? "Помилка");
        // The org-Counterparty/ContactPerson step is the only thing that can
        // fail here once city/warehouse are chosen — reveal the contact
        // override fields so a manager can retry with different details
        // instead of just seeing the same NP error again.
        if (npManualIsOrg) setNpManualOrgContactFailed(true);
        return;
      }
      await refreshOrder();
      setShowNpManualDialog(false);
      setTtnGenError("");
      toast.success(data.demo ? `ТТН згенеровано (демо): ${data.ttn}` : `ТТН ${data.ttn} створено`);
      if (data.npWarnings?.length) toast.warning(`Нова Пошта: ${data.npWarnings.join("; ")}`);
    } catch { setNpManualError("Помилка з'єднання"); toast.error("Помилка з'єднання"); }
    finally { setNpManualSubmitting(false); }
  }

  async function openEmailPreview(kind: "invoice" | "confirmed" | "welcome") {
    setEmailPreviewKind(kind);
    setEmailPreviewNote("");
    setEmailPreviewSubject("");
    setEmailPreviewHtml("");
    setShowEmailPreview(true);
    setEmailPreviewLoading(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/email-preview?kind=${kind}`);
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка"); setShowEmailPreview(false); return; }
      setEmailPreviewSubject(data.subject);
      setEmailPreviewHtml(data.html);
    } catch { toast.error("Помилка з'єднання"); setShowEmailPreview(false); }
    finally { setEmailPreviewLoading(false); }
  }

  async function refreshEmailPreview() {
    if (!emailPreviewKind) return;
    setEmailPreviewLoading(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/email-preview?kind=${emailPreviewKind}&note=${encodeURIComponent(emailPreviewNote)}`);
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка"); return; }
      setEmailPreviewHtml(data.html);
    } catch { toast.error("Помилка з'єднання"); }
    finally { setEmailPreviewLoading(false); }
  }

  async function sendPreviewedEmail() {
    if (!emailPreviewKind) return;
    const email = resendEmail.trim();
    if (!email) { toast.error("Введіть email отримувача"); return; }
    setEmailSending(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/resend-email`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: emailPreviewKind, email, subject: emailPreviewSubject, note: emailPreviewNote }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка надсилання"); return; }
      toast.success("Лист надіслано!");
      setShowEmailPreview(false);
      if (emailPreviewKind === "welcome") await refreshOrder();
    } catch { toast.error("Помилка з'єднання"); }
    finally { setEmailSending(false); }
  }

  async function cancelTtnNow() {
    setCancellingTtn(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/ttn/cancel`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Не вдалося скасувати ТТН"); return; }
      setTtn("");
      setShowCancelTtnDialog(false);
      await refreshOrder();
      toast.success(data.demo ? "ТТН скасовано (демо-режим)" : "ТТН скасовано в Новій Пошті");
    } catch { toast.error("Помилка з'єднання"); }
    finally { setCancellingTtn(false); }
  }

  async function savePrepayment() {
    const value = parseFloat(prepaymentInput);
    if (!Number.isFinite(value) || value < 0) { toast.error("Некоректна сума передоплати"); return; }
    setSavingPrepayment(true);
    try {
      const res = await fetch(`/api/orders/${params.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prepayment: value }),
      });
      if (!res.ok) { toast.error("Не вдалося зберегти передоплату"); return; }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      setOrder((prev: any) => ({ ...prev, prepayment: value }));
      toast.success("Передоплату збережено");
    } catch { toast.error("Помилка з'єднання"); }
    finally { setSavingPrepayment(false); }
  }

  async function openCodDialog() {
    setShowCodDialog(true);
    setCodPreview(null);
    setCodPreviewError("");
    setCodAmountInput("");
    setCodLoadingPreview(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/ttn/cod`);
      const data = await res.json();
      if (!res.ok) { setCodPreviewError(data.error ?? "Помилка"); return; }
      setCodPreview(data);
      setCodAmountInput(String(data.codAmount));
    } catch { setCodPreviewError("Помилка з'єднання"); }
    finally { setCodLoadingPreview(false); }
  }

  async function confirmCod() {
    const amount = parseFloat(codAmountInput);
    if (!Number.isFinite(amount) || amount <= 0) { toast.error("Некоректна сума накладеного платежу"); return; }
    setCodSubmitting(true);
    try {
      const res = await fetch(`/api/orders/${params.id}/ttn/cod`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ codAmount: amount }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка"); return; }
      setConfirmLog(data.log);
      setShowCodDialog(false);
      await refreshOrder();
      const hasError = data.log.some((l: StepLog) => l.status === "error");
      if (hasError) toast.warning("Відправлено накладеним платежем з помилками");
      else          toast.success("ТТН з накладеним платежем створено!");
    } catch { toast.error("Помилка з'єднання"); }
    finally { setCodSubmitting(false); }
  }

  function validateTtn(value: string): string {
    const digits = value.replace(/\s/g, "");
    if (!digits) return "Введіть номер ТТН";
    if (!/^\d+$/.test(digits)) return "ТТН має містити лише цифри";
    if (digits.length !== 14) return `ТТН має бути 14 цифр (введено ${digits.length})`;
    return "";
  }

  async function markShipped() {
    const err = validateTtn(ttnInputVal);
    if (err) { setTtnError(err); return; }
    const digits = ttnInputVal.replace(/\s/g, "");
    setTtn(digits);
    await fetch(`/api/orders/${params.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "Відправлено", notes, ttn: digits, ttn_auto_created: false }),
    });
    setStatus("Відправлено");
    setStatusDraft("Відправлено");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setOrder((prev: any) => ({ ...prev, status: "Відправлено", ttn: digits }));
    setTtnInputVal("");
    setTtnError("");
    toast.success("Статус: «Відправлено»");
  }

  async function advanceStatus(newStatus: string) {
    // Only ever touches status — must NOT include `ttn` here. This is
    // called right after automatic TTN creation (confirmPayment etc.),
    // which updates order.ttn server-side but never syncs the separate
    // local `ttn` input state (that's only for the manual "Ручне
    // керування" TTN field) — sending that stale/empty `ttn` here used to
    // silently null out a just-created real TTN on the very next status
    // click, while leaving ttn_auto_created=true (this PUT never touched
    // it), which is exactly the ttn=null / ttn_auto_created=true state
    // that broke "Перевірити статус НП" for real, trackable shipments.
    await fetch(`/api/orders/${params.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: newStatus, notes }),
    });
    setStatus(newStatus);
    setStatusDraft(newStatus);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setOrder((prev: any) => ({ ...prev, status: newStatus }));
    toast.success(`Статус: «${newStatus}»`);
  }

  async function checkNpStatus() {
    setCheckingNp(true);
    try {
      const res = await fetch(`/api/cron/sync-ttn-status?orderId=${params.id}`);
      const data = await res.json();
      if (!res.ok) { toast.error(data.error ?? "Помилка"); return; }
      const entry = data.log?.[0];
      if (!entry) { toast.info("Нема ТТН для перевірки"); return; }
      if (entry.error) { toast.error(entry.error); return; }
      if (entry.delivered) {
        toast.success("Нова Пошта підтвердила отримання — статус оновлено");
        await refreshOrder();
      } else if (entry.reverted) {
        toast.warning(`ТТН ще не здано до відправки — статус повернуто на «Оплачено». ${entry.status ?? ""}`);
        await refreshOrder();
      } else {
        toast.info(`Статус НП: ${entry.status || "ще в дорозі"}`);
      }
    } catch { toast.error("Помилка з'єднання"); }
    finally { setCheckingNp(false); }
  }

  function startEditOrderer() {
    setOrdererDraft({
      login: order.login ?? "",
      original_client_name: order.original_client_name ?? "",
      person: order.person ?? "",
      phone: order.phone ?? "",
      addr_delivery: order.addr_delivery ?? "",
      pay_method: order.pay_method ?? "",
    });
    setEditingOrderer(true);
  }

  async function saveOrderer() {
    setSavingOrderer(true);
    const res = await fetch(`/api/orders/${params.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ordererDraft),
    });
    setSavingOrderer(false);
    if (!res.ok) { toast.error("Не вдалося зберегти дані замовника"); return; }
    // login can change which account this order belongs to, so
    // order.customer (that account's own profile) needs a real re-fetch
    // rather than just merging the draft in — refreshOrder() re-runs the
    // GET, which resolves order.customer fresh for whatever login ends up
    // in the response.
    await refreshOrder();
    setEditingOrderer(false);
    toast.success("Дані замовника оновлено");
  }

  // Applies the typo-detector's suggested address both to the local resend
  // state (so the very next send/preview uses it) and to orders.login
  // itself, since that's the single field every send path reads from (see
  // checkEmailForMistakes usage below) — a manager clicking "виправити" is
  // correcting the order's actual email, not just this one outgoing letter.
  async function fixEmailTypo(suggestion: string) {
    setFixingEmailTypo(true);
    const res = await fetch(`/api/orders/${params.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ login: suggestion }),
    });
    setFixingEmailTypo(false);
    if (!res.ok) { toast.error("Не вдалося зберегти виправлений email"); return; }
    setResendEmail(suggestion);
    setEditingResendEmail(false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setOrder((prev: any) => ({ ...prev, login: suggestion }));
    toast.success("Email виправлено та збережено");
  }

  function updateItemField(itemId: number, field: "price" | "quantity", value: string) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setOrder((prev: any) => ({
      ...prev,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      items: prev.items.map((i: any) => (i.id === itemId ? { ...i, [field]: value } : i)),
    }));
    setDirtyItemIds((prev) => new Set(prev).add(itemId));
  }

  // Returns whether the save actually succeeded — finishEditingItems below
  // needs to know before it's safe to close editing mode (a manager's
  // pending edit must never be silently dropped just because they clicked
  // "Завершити редагування" instead of the row's own checkmark).
  async function saveItem(itemId: number, opts: { silent?: boolean } = {}): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const item = order.items.find((i: any) => i.id === itemId);
    if (!item) return true; // nothing to save — don't block the caller on it
    const price = parseFloat(item.price);
    const quantity = parseInt(item.quantity);
    if (!Number.isFinite(price) || price < 0 || !Number.isFinite(quantity) || quantity < 1) {
      toast.error("Некоректна ціна або кількість");
      return false;
    }
    // This call's generation — see itemSaveGenerationRef's own comment.
    const gen = (itemSaveGenerationRef.current.get(itemId) ?? 0) + 1;
    itemSaveGenerationRef.current.set(itemId, gen);

    setSavingItemId(itemId);
    const res = await fetch(`/api/orders/${params.id}/items/${itemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ price, quantity }),
    });
    setSavingItemId(null);
    if (!res.ok) { toast.error("Не вдалося зберегти товар"); return false; }
    const updated = await res.json();

    // A newer save for this same row already started (and its own response
    // will merge instead) — applying this stale one would clobber whatever
    // that later edit set, silently reverting it.
    if (itemSaveGenerationRef.current.get(itemId) !== gen) return true;

    // Merge the server's response rather than just {price, quantity} — it
    // carries price_manual (set server-side only when price actually
    // changed, see the PUT route) and, on a genuine quantity change, the
    // recomputed price/price_base for whatever category/tier discount the
    // new quantity now qualifies for — the badge below reads price_manual
    // to show this line is exempt from that automatic recompute.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setOrder((prev: any) => ({
      ...prev,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      items: prev.items.map((i: any) => (i.id === itemId ? { ...i, ...updated } : i)),
    }));
    setDirtyItemIds((prev) => { const next = new Set(prev); next.delete(itemId); return next; });
    if (!opts.silent) toast.success("Товар оновлено");
    return true;
  }

  // Auto-save on blur (price OR quantity field) — matches the stock-check
  // popup's own self-saving quantity field, so a manager sees the
  // recomputed price the moment they tab off a quantity edit instead of
  // only after an explicit checkmark click. `silent` avoids a toast per
  // field for what's usually one logical edit (typing a price then
  // tabbing through quantity fires two blurs).
  function autoSaveItemOnBlur(itemId: number) {
    if (dirtyItemIds.has(itemId)) saveItem(itemId, { silent: true });
  }

  // "Завершити редагування" — flushes any row a manager edited but never
  // explicitly saved (see dirtyItemIds) before actually closing edit mode,
  // so invoices/rахунки built from orders_item afterward always reflect
  // what's on screen. Stays open (returns without toggling) if a save
  // fails, so nothing is lost silently.
  async function finishEditingItems() {
    if (dirtyItemIds.size === 0) { setEditingItems(false); return; }
    setFinishingEdit(true);
    let allOk = true;
    for (const itemId of Array.from(dirtyItemIds)) {
      const ok = await saveItem(itemId, { silent: true });
      if (!ok) allOk = false;
    }
    setFinishingEdit(false);
    if (!allOk) { toast.error("Деякі товари не вдалося зберегти — перевірте поля та спробуйте ще раз"); return; }
    toast.success("Зміни збережено");
    setEditingItems(false);
  }

  // Self-saving quantity field for the stock-check popup — that list has
  // no per-row "Save" button (unlike the main table's editingItems mode),
  // so a quantity edit there persists straight on blur instead. Report:
  // the popup showed quantity as plain "{n} шт" text with no way to
  // change it at all, both for existing lines and ones just added there.
  async function saveItemQuantity(itemId: number, rawQuantity: string) {
    const quantity = parseInt(rawQuantity);
    if (!Number.isFinite(quantity) || quantity < 1) return;
    setSavingItemId(itemId);
    const res = await fetch(`/api/orders/${params.id}/items/${itemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity }),
    });
    setSavingItemId(null);
    if (!res.ok) { toast.error("Не вдалося оновити кількість"); return; }
    // Merge the full server response, not just {quantity} — the route may
    // have just recomputed price/price_base for the new quantity's
    // category/tier discount (see the PUT route), and the old
    // quantity-only merge here left the table showing the stale price
    // until a full page refresh.
    const updated = await res.json();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setOrder((prev: any) => ({
      ...prev,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      items: prev.items.map((i: any) => (i.id === itemId ? { ...i, ...updated } : i)),
    }));
    // This quantity might have just crossed (or dropped back out of) a
    // category's own bulk-discount threshold — refresh "Знижка клієнта, %"
    // to match (a no-op once a manager has typed their own value there).
    refreshDiscountPreview();
  }

  // Soft-remove/restore a line item — see
  // scripts/add-orders-item-active-column.sql. Removing releases the stock
  // this line had reserved and drops it from the invoice/TTN weight (the
  // webhook reacts to this exact PUT — see
  // app/api/webhooks/inventory-sync/route.ts); restoring re-reserves it.
  // The row itself is never deleted — it stays visible, struck through.
  async function toggleItemActive(itemId: number, active: boolean) {
    setSavingItemId(itemId);
    const res = await fetch(`/api/orders/${params.id}/items/${itemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active }),
    });
    setSavingItemId(null);
    if (!res.ok) { toast.error(active ? "Не вдалося відновити товар" : "Не вдалося прибрати товар"); return; }
    setOrder((prev: any) => ({
      ...prev,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      items: prev.items.map((i: any) => (i.id === itemId ? { ...i, active } : i)),
    }));
    toast.success(active ? "Товар відновлено" : "Товар прибрано із замовлення");
  }

  async function searchProducts(q: string) {
    setItemSearch(q);
    if (!q.trim()) { setItemSearchResults([]); return; }
    setItemSearching(true);
    const data = await apiFetch<{ items: { id: number; title: string; pcode: string | null; price: number; minquantity: number | null; img: string | null }[] }>(
      `/api/products?q=${encodeURIComponent(q)}&lang=uk&limit=8`
    );
    setItemSearching(false);
    setItemSearchResults(data?.items ?? []);
  }

  async function addItem(product: { id: number; title: string; price: number; minquantity: number | null }) {
    // Quantity defaults to the product's own minimum order step
    // (products.minquantity) — the site enforces the same minimum, e.g.
    // 100pc for a product only sold in bags of 100. Price is not sent —
    // the server recomputes it from products.price × the грн currency
    // rate itself (see app/api/orders/[id]/items/route.ts) so this client
    // value is never trusted for the actual insert.
    const quantity = product.minquantity && product.minquantity > 0 ? product.minquantity : 1;
    const res = await fetch(`/api/orders/${params.id}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product: product.id, quantity }),
    });
    if (!res.ok) { const e = await res.json().catch(() => ({})); toast.error(e.error ?? "Не вдалося додати товар"); return; }
    // POST /api/orders/[id]/items only returns the raw orders_item row —
    // no productTitle/productImg/productPcode/productUrl, those are joined
    // in by GET /api/orders/[id] only. Appending that raw row straight into
    // state (the old behavior) made a freshly-added item show with no
    // photo/title until the next full page reload — refetching here gets
    // the same enrichment every other item already has, immediately.
    await refreshOrder();
    setItemSearch("");
    setItemSearchResults([]);
    toast.success(`Додано: ${product.title}`);
  }

  async function submitReturn() {
    const product = parseInt(returnProduct);
    const qty = parseInt(returnQty);
    if (!Number.isFinite(product) || !Number.isFinite(qty) || qty < 1) {
      toast.error("Оберіть товар і вкажіть кількість");
      return;
    }
    setSubmittingReturn(true);
    const res = await fetch(`/api/orders/${params.id}/returns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product, qty, reason: returnReason.trim() || undefined }),
    });
    setSubmittingReturn(false);
    if (!res.ok) { toast.error("Не вдалося оформити повернення"); return; }
    const ret = await res.json();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setOrder((prev: any) => ({ ...prev, returns: [ret, ...(prev.returns ?? [])] }));
    setReturnProduct("");
    setReturnQty("1");
    setReturnReason("");
    toast.success("Повернення заявлено — товар повернеться на склад після підтвердження отримання");
  }

  async function setReturnStatus(returnId: number, newStatus: string) {
    const res = await fetch(`/api/returns/${returnId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: newStatus }),
    });
    if (!res.ok) { const e = await res.json(); toast.error(e.error ?? "Помилка"); return; }
    const updated = await res.json();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setOrder((prev: any) => ({
      ...prev,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      returns: prev.returns.map((r: any) => (r.id === returnId ? updated : r)),
    }));
    toast.success(`Статус повернення: «${newStatus}»`);
  }

  if (!order) return (
    <div className="p-6 text-center"><Loader2 className="h-6 w-6 animate-spin mx-auto" /></div>
  );

  const step        = PIPELINE.findIndex((p) => p.status === status);
  const isCancelled = status === "Скасовано";
  // active === false items are soft-removed (see
  // scripts/add-orders-item-active-column.sql) — shown struck-through with
  // a 0 sum in the table below, excluded from the real total here.
  const activeItems = (order.items ?? []).filter((i: { active?: boolean }) => i.active !== false);
  const orderTotal  = activeItems.reduce(
    (s: number, i: { price: number; quantity: number }) => s + i.price * i.quantity, 0
  );
  const currentPipe = PIPELINE[Math.max(0, step)];
  const npParsed    = order.addr_delivery ? parseNpAddress(order.addr_delivery) : null;
  const isPostomat  = npParsed?.isPostomat ?? false;

  // Any in-flight write/API call blocks the whole page — deliberately
  // excludes itemSearching, which fires on every keystroke of the live
  // product search and already has its own small inline spinner.
  const isBusy =
    saving || processing || confirming || checkingNp || cancellingTtn ||
    postomatSubmitting || codLoadingPreview || codSubmitting ||
    savingPrepayment || generatingInvoice || generatingTtn || stockChecking ||
    emailPreviewLoading || emailSending || savingOrderer || submittingReturn ||
    npManualSubmitting ||
    savingItemId !== null;

  return (
    <>
      <Header
        title={
          <>
            <span className="sm:hidden">#{order.id}</span>
            <span className="hidden sm:inline">Замовлення #{order.id}</span>
          </>
        }
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={() => router.push(`/orders/${params.id}/viber-messages`)}
            style={{ gap: 6, borderColor: "#7360f255", color: "#8f5db7" }}
          >
            <MessageCircle size={14} />
            <span className="hidden sm:inline">Viber</span>
          </Button>
        }
      />
      {isBusy && <BusyOverlay />}
      <div className="p-4 md:p-6 space-y-5 max-w-5xl">

        <button
          onClick={() => router.push("/orders")}
          className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-900"
        >
          <ArrowLeft className="h-4 w-4" />Назад до замовлень
        </button>

        {/* ── PIPELINE BAR ──────────────────────────────────────────────── */}
        {isCancelled ? (
          <Card style={{ borderColor: "#dc262640" }}>
            <CardContent style={{ padding: "16px 20px", display: "flex", alignItems: "center", gap: 10 }}>
              <XCircle size={20} color="#dc2626" />
              <span style={{ fontWeight: 600, color: "#dc2626" }}>Замовлення скасовано</span>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardContent className="px-2 pt-4 pb-4 sm:px-5 sm:pt-6 sm:pb-5">
              {/* Sized to genuinely fit all 4 steps on a 375px phone
                  (iPhone SE) without scrolling — smaller circle, column
                  width and font below `sm`, verified live. overflow-x:auto
                  stays only as a safety net for anything even narrower. */}
              <div style={{ display: "flex", alignItems: "flex-start", overflowX: "auto" }}>
                {PIPELINE.flatMap((p, i) => {
                  const isDone   = step > i;
                  const isActive = step === i;
                  const isFuture = step < i;

                  const circle = (
                    <div key={p.status} className="w-[68px] sm:w-[84px]" style={{ display: "flex", flexDirection: "column", alignItems: "center", flexShrink: 0 }}>
                      <div
                        className="w-9 h-9 sm:w-11 sm:h-11"
                        style={{
                          borderRadius: "50%",
                          background: isDone || isActive ? p.color : "transparent",
                          border: isFuture ? "2px dashed #cbd5e1" : `2px solid ${p.color}`,
                          display: "flex", alignItems: "center", justifyContent: "center",
                          color: isDone || isActive ? "#fff" : "#94a3b8",
                          fontWeight: 700, fontSize: 15,
                          boxShadow: isActive ? `0 0 0 5px ${p.color}28, 0 0 0 10px ${p.color}0f` : "none",
                          transition: "all 0.3s ease",
                          flexShrink: 0,
                        }}
                      >
                        {isDone ? <Check size={18} strokeWidth={3} /> : <span>{i + 1}</span>}
                      </div>
                      {/* overflowWrap:break-word as a safety net only —
                          columns are sized so labels fit on one line at
                          both breakpoints, but this stops any bleed into
                          the next step if a label ever runs long. */}
                      <div
                        className="text-[9.5px] sm:text-[11.5px]"
                        style={{
                          marginTop: 7, textAlign: "center", lineHeight: 1.2, width: "100%",
                          fontWeight: isActive ? 700 : isDone ? 600 : 400,
                          color: isFuture ? "var(--text-muted)" : "var(--text)",
                          overflowWrap: "break-word",
                        }}
                      >{p.label}</div>
                      <div
                        className="text-[8.5px] sm:text-[10px]"
                        style={{
                          color: "var(--text-muted)", textAlign: "center",
                          width: "100%", lineHeight: 1.25, marginTop: 2,
                          overflowWrap: "break-word",
                        }}
                      >{p.sublabel}</div>
                    </div>
                  );

                  const connector = i < PIPELINE.length - 1 ? (
                    <div
                      key={`line-${i}`}
                      className="mt-[15px] sm:mt-[19px]"
                      style={{
                        flex: 1, height: 3, borderRadius: 2,
                        background: isDone
                          ? `linear-gradient(to right, ${p.color}, ${PIPELINE[i + 1].color})`
                          : "var(--border)",
                        transition: "background 0.5s ease",
                      }}
                    />
                  ) : null;

                  return connector ? [circle, connector] : [circle];
                })}
              </div>
            </CardContent>
          </Card>
        )}

        {/* ── ACTION PANEL ──────────────────────────────────────────────── */}
        {!isCancelled && (
          <Card style={{
            border: step >= 0
              ? `1.5px solid ${currentPipe.color}50`
              : "1.5px solid var(--border)",
          }}>
            <CardContent style={{ padding: "20px 24px" }}>

              {/* Новий / не розпочато */}
              {step === -1 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <p style={{ fontSize: 14, color: "var(--text-muted)", margin: 0 }}>
                    {isGuestCheckoutEmail(order.login)
                      ? "Замовлення без реєстрації — email клієнта відсутній, автоматичний лист надіслано не буде. Зателефонуйте клієнту."
                      : "Натисніть «Опрацювати» — сформується рахунок та клієнту надійде email з рахунком і накладною."}
                  </p>
                  <div>
                    <Button
                      onClick={handleProcessClick} disabled={processing}
                      style={{ background: "linear-gradient(135deg,#f59e0b,#d97706)", border: "none", color: "#fff", gap: 8, height: 44, fontSize: 15 }}
                    >
                      {processing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap size={17} />}
                      Опрацювати замовлення
                    </Button>
                  </div>
                </div>
              )}

              {/* Step 0 — В роботі */}
              {step === 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderRadius: 10, background: "rgba(245,158,11,0.1)" }}>
                    <Zap size={16} color="#d97706" />
                    <span style={{ fontSize: 13, fontWeight: 600, color: "#d97706" }}>Замовлення в роботі — очікуємо оплату від клієнта</span>
                  </div>
                  {order.doc_field_1 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <FileText size={14} color="var(--text-muted)" />
                        <span style={{ fontSize: 13 }}>Рахунок: <strong>{order.doc_field_1}</strong></span>
                      </div>
                      {/* grid-cols-3 on phone — three equal-width buttons on
                          their own row, instead of squeezing into the label
                          row above (or wrapping unevenly). Back to a plain
                          inline row from `sm` up. */}
                      <div className="grid grid-cols-3 sm:flex" style={{ gap: 8 }}>
                        <button
                          onClick={() => window.open(`/api/orders/${params.id}/invoice`, "_blank")}
                          className="w-full sm:w-auto"
                          style={{ padding: "5px 12px", borderRadius: 6, fontSize: 12, fontWeight: 600, textAlign: "center", background: "rgba(99,102,241,0.12)", color: "#6366f1", border: "1px solid rgba(99,102,241,0.22)", cursor: "pointer" }}
                        >
                          Рахунок
                        </button>
                        <button
                          onClick={() => window.open(`/api/orders/${params.id}/waybill`, "_blank")}
                          className="w-full sm:w-auto"
                          style={{ padding: "5px 12px", borderRadius: 6, fontSize: 12, fontWeight: 600, textAlign: "center", background: "rgba(16,185,129,0.12)", color: "#059669", border: "1px solid rgba(16,185,129,0.22)", cursor: "pointer" }}
                        >
                          Видаткова
                        </button>
                        <button
                          onClick={() => window.open(`/api/orders/${params.id}/receipt`, "_blank")}
                          className="w-full sm:w-auto"
                          style={{ padding: "5px 12px", borderRadius: 6, fontSize: 12, fontWeight: 600, textAlign: "center", background: "rgba(245,158,11,0.12)", color: "#d97706", border: "1px solid rgba(245,158,11,0.22)", cursor: "pointer" }}
                        >
                          Накладна
                        </button>
                      </div>
                    </div>
                  )}
                  {order.doc_field_1 && (
                    // Blocked off like the prepayment card below, instead
                    // of one cramped row — label/input/%/button now have
                    // room to breathe, and the button goes full-width on
                    // phone.
                    //
                    // This panel (discount %% + org/non-cash checkboxes)
                    // now has TWO buttons on purpose (see process/route.ts's
                    // own comment and order 21526): "Змінити і надіслати
                    // повторно" resends with this %% as only the FALLBACK
                    // rate — an item's own category/bulk discount always
                    // wins regardless, so it's safe to click even when the
                    // manager's only actual intent was flipping the org/
                    // non-cash checkboxes below. "Застосувати примусово
                    // знижку" is the separate, confirmed, deliberate
                    // override that forces this %% onto every item instead
                    // — never the other way around.
                    <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "10px 12px", borderRadius: 8, background: "var(--bg)", border: "1px solid var(--border)" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontSize: 12.5, color: "var(--text-muted)", flexShrink: 0 }}>Знижка клієнта:</span>
                        <Input
                          type="number" min={0} max={100} step="0.1"
                          value={discountInput}
                          onChange={(e) => setDiscountInput(e.target.value)}
                          style={{ width: 70, height: 28, fontSize: 12.5, flexShrink: 0 }}
                        />
                        <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>%</span>
                      </div>
                      <div className="flex-col sm:flex-row sm:items-center" style={{ display: "flex", gap: 8 }}>
                        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, cursor: "pointer", flexShrink: 0 }}>
                          <input
                            type="checkbox"
                            checked={orgCheckbox}
                            onChange={(e) => setOrgCheckbox(e.target.checked)}
                            style={{ width: 14, height: 14, cursor: "pointer" }}
                          />
                          Організація (ЄДРПОУ)
                        </label>
                        {orgCheckbox && (
                          <Input
                            value={edrpouInput}
                            onChange={(e) => setEdrpouInput(e.target.value)}
                            placeholder="Код ЄДРПОУ"
                            style={{ width: 140, height: 28, fontSize: 12.5 }}
                          />
                        )}
                      </div>
                      {orgCheckbox && (
                        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={nonCashCheckbox}
                            onChange={(e) => setNonCashCheckbox(e.target.checked)}
                            style={{ width: 14, height: 14, cursor: "pointer" }}
                          />
                          Оплата за доставку безготівковим розрахунком
                        </label>
                      )}
                      <div className="flex flex-col sm:flex-row" style={{ gap: 8 }}>
                        <button
                          onClick={resendWithDiscount}
                          disabled={resendingDiscount}
                          className="w-full sm:w-auto"
                          style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "6px 12px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: "rgba(99,102,241,0.12)", color: "#6366f1", border: "1px solid rgba(99,102,241,0.22)", cursor: "pointer" }}
                          title="Перерахувати ціни за новою знижкою (категорійна/оптова знижка товару має пріоритет) і надіслати рахунок та накладну повторно"
                        >
                          {resendingDiscount ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Mail size={12} />}
                          Змінити і надіслати повторно
                        </button>
                        {/* Separate, deliberately-confirmed override — see
                            process/route.ts's forceDiscountPercent comment
                            and forceApplyDiscount above for why this must
                            never be the default/the button above. */}
                        <button
                          onClick={() => setShowForceDiscountConfirm(true)}
                          disabled={forcingDiscount}
                          className="w-full sm:w-auto"
                          style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "6px 12px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: "rgba(245,158,11,0.12)", color: "#d97706", border: "1px solid rgba(245,158,11,0.22)", cursor: "pointer" }}
                          title="Застосувати цю %% до КОЖНОГО товару напряму, навіть якщо в нього є власна категорійна/оптова знижка"
                        >
                          {forcingDiscount ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <AlertTriangle size={12} />}
                          Застосувати примусово знижку
                        </button>
                        {/* For when only the org/non-cash checkboxes above
                            changed — saves just those, no email/invoice. */}
                        <button
                          onClick={saveNonCash}
                          disabled={savingNonCash}
                          className="w-full sm:w-auto"
                          style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "6px 12px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: "rgba(16,185,129,0.12)", color: "#059669", border: "1px solid rgba(16,185,129,0.22)", cursor: "pointer" }}
                          title="Зберегти лише організацію/ЄДРПОУ і безготівковий розрахунок — нічого не надсилається клієнту"
                        >
                          {savingNonCash ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check size={12} />}
                          Зберегти безготівковий
                        </button>
                      </div>
                    </div>
                  )}
                  {/* «Інший платник» — issues the рахунок-фактура ("Платник")
                      and видаткова накладна ("Покупець") to a different
                      ФОП/entity than the parcel recipient. Store-only: the
                      docs, PDF attachments and Viber links all read
                      orders.alt_payer on next open, so "Перегенерувати
                      документи" just saves. Nothing is re-emailed to the
                      client here — that's the separate "надіслати повторно"
                      action above. */}
                  {order.doc_field_1 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "10px 12px", borderRadius: 8, background: altPayerOn ? "rgba(245,158,11,0.08)" : "var(--bg)", border: "1px solid var(--border)" }}>
                      <label style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={altPayerOn}
                          onChange={(e) => setAltPayerOn(e.target.checked)}
                          style={{ width: 14, height: 14, marginTop: 2, cursor: "pointer", flexShrink: 0 }}
                        />
                        <span>
                          <span style={{ fontWeight: 500 }}>Інший платник</span>
                          <span style={{ display: "block", fontSize: 11, color: "var(--text-muted)", marginTop: 1 }}>
                            Рахунок-фактура («Платник») і видаткова накладна («Покупець») будуть на цей ФОП. Доставка й отримувач Нової Пошти не змінюються.
                          </span>
                        </span>
                      </label>
                      {altPayerOn && <AltPayerFields value={altPayer} onChange={setAltPayer} />}
                      <button
                        onClick={saveAltPayer}
                        disabled={savingAltPayer}
                        className="w-full sm:w-auto"
                        style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "6px 12px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: "rgba(99,102,241,0.12)", color: "#6366f1", border: "1px solid rgba(99,102,241,0.22)", cursor: "pointer" }}
                        title="Зберегти дані платника — рахунок, накладна й посилання у Viber одразу віддаватимуть нового платника"
                      >
                        {savingAltPayer ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileText size={12} />}
                        Перегенерувати документи
                      </button>
                    </div>
                  )}
                  {/* Postomat orders confirm payment here too — /api/orders/[id]/confirm-payment
                      already skips TTN creation for a postomat address (via skipPostomat)
                      but still sends the thank-you email and advances status to "Оплачено"
                      unconditionally, so this is the same button/action either way. The
                      postomat-specific TTN (with parcel dimensions) is a distinct action,
                      offered only once payment is confirmed — see Step 1 below. Cash-on-
                      delivery isn't offered for postomat destinations (NP doesn't support it
                      there — release is prepayment-only). */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <div className="flex-col sm:flex-row" style={{ display: "flex", alignItems: "stretch", gap: 10 }}>
                      <Button
                        onClick={confirmPayment} disabled={confirming}
                        className="w-full sm:w-auto"
                        style={{ background: "linear-gradient(135deg,#3b82f6,#2563eb)", border: "none", color: "#fff", gap: 8, height: 42, fontSize: 14 }}
                      >
                        {confirming ? <Loader2 className="h-4 w-4 animate-spin" /> : <CreditCard size={16} />}
                        Підтвердити оплату
                      </Button>
                      {!isPostomat && (
                        <Button
                          onClick={openCodDialog}
                          className="w-full sm:w-auto"
                          style={{ background: NP_RED, border: "none", color: "#fff", gap: 8, height: 42, fontSize: 14 }}
                        >
                          <Banknote size={16} />
                          Відправити накладеним платежем
                        </Button>
                      )}
                      <Button variant="outline" onClick={openManualPanel} className="w-full sm:w-auto" style={{ gap: 8, height: 42, fontSize: 14 }}>
                        <SlidersHorizontal size={14} /> Ручне керування
                      </Button>
                    </div>
                    <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
                      {isPostomat
                        ? "Поштомат — це лише підтвердить оплату; ТТН і габарити посилки вводяться окремо на наступному кроці. Накладений платіж тут неможливий (видача лише після повної передоплати)."
                        : `Оплата вже надійшла (переказ) — автоматично створить ТТН. Або накладений платіж — отримувач сплачує ${Math.max(0, orderTotal - (parseFloat(prepaymentInput) || 0)).toFixed(2)} грн при отриманні.`}
                    </p>
                    {!isPostomat && (
                      // Stacked, blocked-off card on mobile instead of a
                      // cramped single row — label + number input + save
                      // button don't fit one 375px line.
                      <div
                        className="flex-col sm:flex-row sm:items-center"
                        style={{ display: "flex", gap: 8, padding: "10px 12px", borderRadius: 8, background: "var(--bg)", border: "1px solid var(--border)" }}
                      >
                        <Label style={{ fontSize: 12, color: "var(--text-muted)" }}>Врахувати передоплату, грн</Label>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <Input
                            type="number" step="0.01" min="0" value={prepaymentInput}
                            onChange={(e) => setPrepaymentInput(e.target.value)}
                            style={{ width: 110, height: 30, fontSize: 13 }}
                          />
                          <button
                            onClick={savePrepayment} disabled={savingPrepayment}
                            style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 10px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: "rgba(99,102,241,0.1)", color: "#6366f1", border: "none", cursor: "pointer" }}
                          >
                            {savingPrepayment ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check size={12} />} Зберегти для замовлення
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Step 1 — Оплачено */}
              {step === 1 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderRadius: 10, background: "rgba(37,99,235,0.1)" }}>
                    <CheckCircle2 size={16} color="#2563eb" />
                    <span style={{ fontSize: 13, fontWeight: 600, color: "#2563eb" }}>Оплату підтверджено — готуємо до відправки</span>
                  </div>

                  {order.ttn ? (
                    /* TTN вже є — одразу кнопка */
                    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                      <Package size={14} color="var(--text-muted)" />
                      <span style={{ fontSize: 13 }}>ТТН: <strong className="font-mono">{order.ttn}</strong></span>
                      <a
                        href={`https://novaposhta.ua/tracking/${order.ttn}`}
                        target="_blank" rel="noreferrer"
                        style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 10px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: "#e4032e18", color: "#e4032e", border: "1px solid #e4032e40", textDecoration: "none" }}
                      >
                        <Truck size={11} /> Відстежити
                      </a>
                      {order.ttn_auto_created && (
                        <button
                          onClick={() => setShowCancelTtnDialog(true)}
                          style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "none", border: "none", cursor: "pointer", color: "#dc2626", fontSize: 12, padding: 0 }}
                        >
                          <XCircle size={11} /> Скасувати
                        </button>
                      )}
                    </div>
                  ) : isPostomat ? (
                    /* Поштомат: оплату вже підтверджено на попередньому
                       кроці (без створення ТТН — skipPostomat) — тут єдина
                       дія: ввести габарити посилки й створити ТТН. */
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                        <Button
                          onClick={() => setShowPostomatDialog(true)}
                          style={{ background: NP_RED, border: "none", color: "#fff", gap: 8, height: 42, fontSize: 14 }}
                        >
                          <PackageSearch size={16} />
                          Відправити на поштомат
                        </Button>
                        <Button variant="outline" onClick={openManualPanel} style={{ gap: 8, height: 42, fontSize: 14 }}>
                          <SlidersHorizontal size={14} /> Ручне керування
                        </Button>
                      </div>
                      <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
                        Поштомат — видача лише після повної передоплати.
                      </p>
                    </div>
                  ) : (
                    /* TTN відсутній — можна спробувати згенерувати автоматично ще раз, або ввести вручну */
                    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <Button
                            onClick={() => generateTtnManually()} disabled={generatingTtn}
                            style={{ background: NP_RED, border: "none", color: "#fff", gap: 8 }}
                          >
                            {generatingTtn ? <Loader2 className="h-4 w-4 animate-spin" /> : <Truck size={15} />}
                            {ttnGenError ? "Спробувати ще раз" : "Згенерувати ТТН автоматично"}
                          </Button>
                          {ttnGenError && (
                            <Button
                              onClick={openNpManualDialog}
                              style={{ background: NP_RED, border: "none", color: "#fff", gap: 8 }}
                            >
                              <MapPin size={15} /> Обрати вручну
                            </Button>
                          )}
                          <Button variant="outline" onClick={openManualPanel} style={{ gap: 8 }}>
                            <SlidersHorizontal size={14} /> Ручне керування
                          </Button>
                        </div>
                        {ttnGenError && (
                          <>
                            <span style={{ fontSize: 12, color: "#dc2626", display: "flex", alignItems: "center", gap: 4 }}>
                              <XCircle size={12} /> {ttnGenError}
                            </span>
                            {/* Every retry below (weight, №100, plain
                                "Перегенерувати") now resends isOrganization/
                                edrpou/nonCashPayment explicitly — see
                                generateTtnManually — instead of leaning on
                                the route's own DB fallback, so a manager
                                retrying after a NP rejection sees exactly
                                what's about to be resent and can fix it
                                right here instead of it silently reverting
                                to Cash/individual. */}
                            {orgCheckbox && (
                              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer" }}>
                                <input
                                  type="checkbox"
                                  checked={nonCashCheckbox}
                                  onChange={(e) => setNonCashCheckbox(e.target.checked)}
                                  style={{ width: 14, height: 14, cursor: "pointer" }}
                                />
                                Оплата за доставку безготівковим розрахунком (ЄДРПОУ {edrpouInput || "—"})
                              </label>
                            )}
                            {/* Weight-only retry — city/warehouse stay exactly what
                                automatic parsing already resolved; only the kg sent
                                to Nova Poshta changes. Separate from "Обрати вручну"
                                above, which re-picks city/warehouse too — overkill
                                when those were already correct and only the
                                auto-estimated weight got rejected (see
                                translateNpError's "max allowed volumeweight" case). */}
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <Input
                                type="number" min="0.1" step="0.1"
                                placeholder="Вага, кг"
                                value={ttnWeightOverride}
                                onChange={(e) => setTtnWeightOverride(e.target.value)}
                                style={{ width: 100, height: 32 }}
                              />
                              <Button
                                size="sm" variant="outline"
                                disabled={generatingTtn || !ttnWeightOverride || parseFloat(ttnWeightOverride) <= 0}
                                onClick={() => generateTtnManually({ weight: parseFloat(ttnWeightOverride) })}
                              >
                                Змінити вагу і перегенерувати
                              </Button>
                            </div>
                            {/* ТТН не вдалось створити автоматично — лист-подяка з
                                номером ТТН теж не пішов (див. confirm-payment/route.ts).
                                Поки клієнт не отримав жодного листа, дозволяємо
                                надіслати той самий лист без номера ТТН вручну. */}
                            <Button
                              variant="outline" onClick={() => openEmailPreview("confirmed")}
                              style={{ gap: 8, alignSelf: "flex-start" }}
                            >
                              <Mail size={14} /> Надіслати повідомлення про оплату без ТТН
                            </Button>
                          </>
                        )}
                      </div>

                      <Label style={{ fontSize: 13 }}>Або введіть номер ТТН вручну</Label>
                      <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                        <div style={{ flex: 1 }}>
                          <Input
                            value={ttnInputVal}
                            onChange={(e) => { setTtnInputVal(e.target.value); setTtnError(""); }}
                            onKeyDown={(e) => e.key === "Enter" && markShipped()}
                            placeholder="59000000000000 (14 цифр)"
                            className="font-mono"
                            style={ttnError ? { borderColor: "#dc2626" } : {}}
                          />
                          {ttnError && (
                            <div style={{ marginTop: 4, fontSize: 12, color: "#dc2626", display: "flex", alignItems: "center", gap: 4 }}>
                              <XCircle size={12} /> {ttnError}
                            </div>
                          )}
                        </div>
                        <Button
                          onClick={markShipped}
                          style={{ background: "linear-gradient(135deg,#8b5cf6,#7c3aed)", border: "none", color: "#fff", gap: 8, height: 40, fontSize: 14, flexShrink: 0 }}
                        >
                          <Truck size={15} />
                          Відправити
                        </Button>
                      </div>
                    </div>
                  )}

                  {order.ttn && (
                    <div className="flex-col sm:flex-row" style={{ display: "flex", alignItems: "stretch", gap: 10 }}>
                      <Button
                        onClick={() => advanceStatus("Відправлено")}
                        className="w-full sm:w-auto"
                        style={{ background: "linear-gradient(135deg,#8b5cf6,#7c3aed)", border: "none", color: "#fff", gap: 8, height: 42, fontSize: 14 }}
                      >
                        <Truck size={16} />
                        Позначити відправленим
                      </Button>
                      <Button variant="outline" onClick={openManualPanel} className="w-full sm:w-auto" style={{ gap: 8, height: 42, fontSize: 14 }}>
                        <SlidersHorizontal size={14} /> Ручне керування
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* Step 2 — Відправлено */}
              {step === 2 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderRadius: 10, background: "rgba(124,58,237,0.1)" }}>
                    <Truck size={16} color="#7c3aed" />
                    <span style={{ fontSize: 13, fontWeight: 600, color: "#7c3aed" }}>Посилка у дорозі</span>
                  </div>
                  {order.ttn && (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <Package size={14} color="var(--text-muted)" />
                      <span style={{ fontSize: 13 }}>ТТН: <strong className="font-mono">{order.ttn}</strong></span>
                      <a
                        href={`https://novaposhta.ua/tracking/${order.ttn}`}
                        target="_blank" rel="noreferrer"
                        style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 10px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: "#e4032e18", color: "#e4032e", border: "1px solid #e4032e40", textDecoration: "none" }}
                      >
                        <Truck size={11} /> Відстежити
                      </a>
                    </div>
                  )}
                  <div className="flex-col sm:flex-row" style={{ display: "flex", gap: 10, alignItems: "stretch" }}>
                    <Button
                      onClick={() => advanceStatus("Завершено")}
                      className="w-full sm:w-auto"
                      style={{ background: "linear-gradient(135deg,#10b981,#059669)", border: "none", color: "#fff", gap: 8, height: 42, fontSize: 14 }}
                    >
                      <MapPin size={16} />
                      Позначити отриманим / завершити
                    </Button>
                    <Button
                      onClick={checkNpStatus} disabled={checkingNp}
                      className="w-full sm:w-auto"
                      style={{ background: NP_RED, border: "none", color: "#fff", gap: 8, height: 42, fontSize: 14 }}
                    >
                      {checkingNp ? <Loader2 className="h-4 w-4 animate-spin" /> : <Truck size={16} />}
                      Перевірити статус НП
                    </Button>
                    <Button variant="outline" onClick={openManualPanel} className="w-full sm:w-auto" style={{ gap: 8, height: 42, fontSize: 14 }}>
                      <SlidersHorizontal size={14} /> Ручне керування
                    </Button>
                  </div>
                </div>
              )}

              {/* Step 3 — Завершено (клієнт отримав — це вже фінальний крок) */}
              {step === 3 && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderRadius: 10, background: "rgba(5,150,105,0.1)" }}>
                  <Star size={16} color="#059669" />
                  <span style={{ fontSize: 13, fontWeight: 600, color: "#059669" }}>Замовлення успішно завершено</span>
                </div>
              )}

            </CardContent>
          </Card>
        )}

        {/* ── WAREHOUSE STOCK-CONFIRMATION POPUP ─────────────────────────── */}
        <Dialog open={showStockConfirm} onOpenChange={setShowStockConfirm}>
          {/* This popup's content (item checklist + add-item + discount +
              supplier picker + footer buttons) scales with the order's item
              count and can be taller than the viewport on ANY screen size —
              a big order overflowed a full desktop monitor just as easily
              as a phone, with the base DialogContent's uncapped centered
              layout giving no way to scroll down to the confirm button
              (originally fixed for mobile only; the same overflow was
              reported live on desktop with a large order, so the cap+scroll
              now applies at every breakpoint — sm just gets a bigger margin
              since desktop viewports have more room to spare).
              `dvh` not `vh` for the cap — mobile Safari/Chrome report `vh`
              against the LARGEST viewport (address bar hidden), so a cap
              sized in `vh` sat partly behind the address bar whenever it
              was showing: the dialog's own bottom edge (and the confirm
              button right above it) ended up below the real visible area,
              and since the page behind a modal can't be scrolled, that
              sliver was permanently unreachable no matter how far the
              dialog's internal content was scrolled. `dvh` tracks the
              actual visible viewport as the address bar shows/hides. */}
          <DialogContent
            style={{ maxWidth: 680 }}
            className={SCROLLABLE_DIALOG_CLASS}
          >
            <DialogHeader>
              <DialogTitle style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Package size={16} /> Перевірка наявності на складі
              </DialogTitle>
            </DialogHeader>
            <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "-4px 0 4px" }}>
              Позначте кожен товар, переконавшись, що він фізично є на складі, перед формуванням рахунку та відправкою листа клієнту.
            </p>
            {/* Removed lines (see scripts/add-orders-item-active-column.sql)
                have nothing to physically check — they're excluded from
                this whole checklist, not just hidden. */}
            {!!activeItems.length && (
              <label
                style={{
                  display: "flex", alignItems: "center", gap: 10, padding: "8px 10px",
                  borderRadius: 8, border: "1px dashed var(--border)", cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={activeItems.every((i: { id: number }) => stockChecks[i.id])}
                  ref={(el) => {
                    if (el) el.indeterminate = activeItems.some((i: { id: number }) => stockChecks[i.id]) && !activeItems.every((i: { id: number }) => stockChecks[i.id]);
                  }}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setStockChecks(Object.fromEntries(activeItems.map((i: { id: number }) => [i.id, checked])));
                  }}
                  style={{ width: 17, height: 17, flexShrink: 0, cursor: "pointer" }}
                />
                <span style={{ fontSize: 13, fontWeight: 500 }}>Вибрати всі товари</span>
              </label>
            )}
            <div style={{ maxHeight: 340, overflowY: "auto", display: "flex", flexDirection: "column", gap: 8 }}>
              {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
              {activeItems.map((item: any) => (
                <div
                  key={item.id}
                  // Stacked on mobile (checkbox+photo+title on their own
                  // line, qty/remove below) — at the fixed single-row width
                  // this had before, the title's flex:1 share shrank to
                  // ~100px on a phone and wrapped one word per line. `sm:`
                  // restores the exact original single-row layout.
                  className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-2.5"
                  style={{
                    padding: "8px 10px",
                    borderRadius: 8, border: "1px solid var(--border)",
                    background: stockChecks[item.id] ? "rgba(16,185,129,0.08)" : "transparent",
                  }}
                >
                  <label className="flex items-center gap-2.5 flex-1 min-w-0" style={{ cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={!!stockChecks[item.id]}
                      onChange={(e) => setStockChecks((prev) => ({ ...prev, [item.id]: e.target.checked }))}
                      style={{ width: 17, height: 17, flexShrink: 0, cursor: "pointer" }}
                    />
                    {item.productImg ? (
                      <img src={item.productImg} alt="" style={{ width: 32, height: 32, objectFit: "cover", borderRadius: 6, flexShrink: 0, background: "var(--bg)" }} />
                    ) : (
                      <div style={{ width: 32, height: 32, borderRadius: 6, flexShrink: 0, background: "var(--bg)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                        <Package size={14} color="var(--text-muted)" />
                      </div>
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      {item.productUrl ? (
                        <a
                          href={item.productUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          style={{ fontSize: 13, fontWeight: 500, color: "inherit", textDecoration: "none" }}
                          onMouseEnter={(e) => (e.currentTarget.style.textDecoration = "underline")}
                          onMouseLeave={(e) => (e.currentTarget.style.textDecoration = "none")}
                        >
                          {item.productTitle ?? `Товар #${item.product}`}
                        </a>
                      ) : (
                        <div style={{ fontSize: 13, fontWeight: 500 }}>
                          {item.productTitle ?? `Товар #${item.product}`}
                        </div>
                      )}
                      {item.productPcode && (
                        <div className="font-mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {item.productPcode}
                        </div>
                      )}
                    </div>
                  </label>
                  {/* Self-saving on blur (see saveItemQuantity) — this
                      popup has no per-row "Save" button the way the main
                      table's editingItems mode does. Outside the <label>
                      on purpose, alongside the remove button, so a click
                      here never risks also toggling the checkbox.
                      `sm:contents` unwraps this div at `sm`+ so Input/span/
                      button become direct flex children of the row again —
                      identical desktop DOM/spacing to before; below `sm` it
                      stays a real row, the stacked 2nd line under the label. */}
                  <div className="flex items-center gap-2 sm:contents">
                    <Input
                      type="number" min={1} step="1"
                      defaultValue={item.quantity}
                      key={`${item.id}-${item.quantity}`}
                      onBlur={(e) => { if (e.target.value !== String(item.quantity)) saveItemQuantity(item.id, e.target.value); }}
                      disabled={savingItemId === item.id}
                      style={{ width: 110, flexShrink: 0, textAlign: "right", height: 32 }}
                      title="Кількість"
                    />
                    <span style={{ flexShrink: 0, fontSize: 11.5, color: "var(--text-muted)" }}>шт</span>
                    <button
                      onClick={() => setRemoveItemConfirm({ id: item.id, title: item.productTitle ?? `Товар #${item.product}` })}
                      disabled={savingItemId === item.id}
                      style={{ flexShrink: 0, padding: 5, borderRadius: 6, background: "rgba(220,38,38,0.1)", color: "#dc2626", border: "none", cursor: "pointer", display: "flex" }}
                      title="Прибрати з замовлення"
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {!showAddItem ? (
              <button
                onClick={() => { setShowAddItem(true); setEditingItems(true); }}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
                  width: "100%", padding: "10px", borderRadius: 8,
                  border: "2px dashed var(--border)", background: "transparent",
                  color: "var(--text-muted)", cursor: "pointer", fontSize: 13, fontWeight: 600,
                }}
              >
                <Plus size={15} /> Додати товар
              </button>
            ) : (
              <div style={{ position: "relative" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Search size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                  <Input
                    autoFocus
                    value={itemSearch}
                    onChange={(e) => searchProducts(e.target.value)}
                    placeholder="Пошук товару за назвою або артикулом…"
                  />
                  {itemSearching && <Loader2 className="h-4 w-4 animate-spin" style={{ flexShrink: 0 }} />}
                  <button
                    onClick={() => { setShowAddItem(false); setItemSearch(""); setItemSearchResults([]); }}
                    style={{ flexShrink: 0, background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", display: "flex", padding: 4 }}
                    title="Закрити"
                  >
                    <X size={16} />
                  </button>
                </div>
                {itemSearchResults.length > 0 && (
                  <div style={{ marginTop: 6, border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden" }}>
                    {itemSearchResults.map((p) => (
                      <button
                        key={p.id}
                        onClick={() => addItem(p)}
                        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", padding: "8px 12px", background: "var(--bg)", border: "none", borderBottom: "1px solid var(--border)", cursor: "pointer", textAlign: "left", fontSize: 13 }}
                      >
                        <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                          {p.img ? (
                            <img src={p.img} alt="" style={{ width: 28, height: 28, objectFit: "cover", borderRadius: 5, flexShrink: 0, background: "var(--bg-secondary)" }} />
                          ) : (
                            <div style={{ width: 28, height: 28, borderRadius: 5, flexShrink: 0, background: "var(--bg-secondary)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                              <Package size={12} color="var(--text-muted)" />
                            </div>
                          )}
                          <span>
                            {p.pcode && <span className="font-mono text-xs" style={{ color: "var(--text-muted)", marginRight: 8 }}>{p.pcode}</span>}
                            {p.title}
                          </span>
                        </span>
                        {/* products.price is a raw USD value (see addItem's
                            own comment — the server recomputes the real
                            грн price from this × the currency rate), but
                            this was rendering it bare with a "грн" suffix,
                            e.g. an $0.09 product shown as "0.09 грн" —
                            wildly wrong. Simplest correct fix: don't show
                            a price here at all. */}
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "#6366f1", fontWeight: 600, flexShrink: 0, marginLeft: 10 }}>
                          <Plus size={13} />
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            <div className="space-y-1.5">
              <Label style={{ fontSize: 13, fontWeight: 500 }}>Знижка клієнта, %</Label>
              <Input
                type="number" min={0} max={100} step="0.1"
                value={discountInput}
                onChange={(e) => { markDiscountTouched(); setDiscountInput(e.target.value); }}
                style={{ width: 100 }}
              />
              <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                {discountTouched
                  ? "Вказано вручну — застосується як знижка групи клієнта до товарів, для яких не діє власна знижка категорії/кількості (категорія завжди має пріоритет, навіть для цього поля; товари зі вже зміненою вручну ціною теж не чіпаються)."
                  : `Автоматично: знижка категорії/кількості, якщо вона діє для товару в цьому замовленні, інакше знижка групи клієнта (${order.clientDiscountPercent ?? 5}%, за рангом клієнта). Впишіть своє значення, щоб призначити його як знижку групи клієнта для товарів без власної знижки категорії.`}
              </div>
            </div>
            <label
              style={{
                display: "flex", alignItems: "center", gap: 10, padding: "8px 10px",
                borderRadius: 8, border: "1px solid var(--border)", cursor: "pointer",
                background: orgCheckbox ? "rgba(245,158,11,0.08)" : "transparent",
              }}
            >
              <input
                type="checkbox"
                checked={orgCheckbox}
                onChange={(e) => setOrgCheckbox(e.target.checked)}
                style={{ width: 17, height: 17, flexShrink: 0, cursor: "pointer" }}
              />
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13, fontWeight: 500 }}>Організація (юридична особа)</div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  Пізніше ТТН Нової Пошти формуватиметься на організацію за цим кодом ЄДРПОУ
                </div>
                {orgCheckbox && (
                  <>
                    <Input
                      value={edrpouInput}
                      onChange={(e) => setEdrpouInput(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      placeholder="Код ЄДРПОУ"
                      style={{ marginTop: 8, width: 160 }}
                    />
                    {/* Тільки для ФОП/організації — оплата за доставку
                        (не за товар) безготівковим розрахунком замість
                        готівки кур'єру/у відділенні. Накладений платіж за
                        сам товар (BackwardDeliveryData) — окрема, незалежна
                        річ, див. openCodDialog нижче. */}
                    <label
                      onClick={(e) => e.stopPropagation()}
                      style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, cursor: "pointer" }}
                    >
                      <input
                        type="checkbox"
                        checked={nonCashCheckbox}
                        onChange={(e) => setNonCashCheckbox(e.target.checked)}
                        style={{ width: 15, height: 15, cursor: "pointer" }}
                      />
                      <span style={{ fontSize: 12.5 }}>Оплата за доставку безготівковим розрахунком</span>
                    </label>
                  </>
                )}
              </div>
            </label>
            <label
              style={{
                display: "flex", alignItems: "flex-start", gap: 10, padding: "8px 10px",
                borderRadius: 8, border: "1px solid var(--border)", cursor: "pointer",
                background: altPayerOn ? "rgba(245,158,11,0.08)" : "transparent",
              }}
            >
              <input
                type="checkbox"
                checked={altPayerOn}
                onChange={(e) => setAltPayerOn(e.target.checked)}
                style={{ width: 17, height: 17, flexShrink: 0, marginTop: 1, cursor: "pointer" }}
              />
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13, fontWeight: 500 }}>Інший платник</div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  Рахунок-фактура («Платник») і видаткова накладна («Покупець») будуть на цей ФОП. Доставка й отримувач Нової Пошти не змінюються.
                </div>
                {altPayerOn && <AltPayerFields value={altPayer} onChange={setAltPayer} />}
              </div>
            </label>
            <div className="space-y-1.5">
              <Label style={{ fontSize: 13, fontWeight: 500 }}>Постачальник для рахунку</Label>
              <Select value={supplierOverride} onValueChange={(v) => setSupplierOverride(v as "auto" | "1" | "2")}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">Автоматично (за налаштуваннями)</SelectItem>
                  <SelectItem value="1">Постачальник 1{supplierNames[1] ? ` (${supplierNames[1]})` : ""}</SelectItem>
                  <SelectItem value="2">Постачальник 2{supplierNames[2] ? ` (${supplierNames[2]})` : ""}</SelectItem>
                </SelectContent>
              </Select>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                За замовчуванням постачальник обирається автоматично за сумою замовлення й порогом у налаштуваннях — тут можна змінити лише для цього конкретного замовлення.
              </div>
            </div>
            <div className="flex flex-col sm:flex-row sm:justify-end gap-2.5 mt-1">
              <Button variant="outline" className="w-full sm:w-auto" onClick={() => setShowStockConfirm(false)}>Скасувати</Button>
              <Button
                className="w-full sm:w-auto"
                onClick={confirmStockAndProcess}
                disabled={!activeItems.length || !activeItems.every((i: { id: number }) => stockChecks[i.id])}
                style={{ background: "linear-gradient(135deg,#f59e0b,#d97706)", border: "none", color: "#fff", gap: 8 }}
              >
                <Zap size={15} /> Підтвердити і опрацювати
              </Button>
            </div>
          </DialogContent>
        </Dialog>

        {/* ── POSTOMAT SHIPPING ────────────────────────────────────────────── */}
        <Dialog open={showPostomatDialog} onOpenChange={setShowPostomatDialog}>
          <DialogContent style={{ maxWidth: 420 }} className={SCROLLABLE_DIALOG_CLASS}>
            <DialogHeader>
              <DialogTitle style={{ display: "flex", alignItems: "center", gap: 8, color: "#e4032e" }}>
                <PackageSearch size={16} /> Відправка на поштомат
              </DialogTitle>
            </DialogHeader>
            <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "-4px 0 4px" }}>
              Нова Пошта вимагає точні габарити посилки для поштоматів. Накладений платіж тут неможливий — видача лише після повної передоплати.
            </p>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div className="space-y-1.5">
                <Label>Вага, кг</Label>
                <Input type="number" step="0.1" min="0.1" value={postomatForm.weight}
                  onChange={(e) => setPostomatForm((p) => ({ ...p, weight: e.target.value }))} />
              </div>
              <div className="space-y-1.5">
                <Label>Довжина, см</Label>
                <Input type="number" step="1" min="1" value={postomatForm.length}
                  onChange={(e) => setPostomatForm((p) => ({ ...p, length: e.target.value }))} />
              </div>
              <div className="space-y-1.5">
                <Label>Ширина, см</Label>
                <Input type="number" step="1" min="1" value={postomatForm.width}
                  onChange={(e) => setPostomatForm((p) => ({ ...p, width: e.target.value }))} />
              </div>
              <div className="space-y-1.5">
                <Label>Висота, см</Label>
                <Input type="number" step="1" min="1" value={postomatForm.height}
                  onChange={(e) => setPostomatForm((p) => ({ ...p, height: e.target.value }))} />
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 4 }}>
              <button
                onClick={goToManualControl}
                style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)", fontSize: 12, padding: 0 }}
              >
                <SlidersHorizontal size={12} /> Ввести ТТН вручну
              </button>
              <div style={{ display: "flex", gap: 10 }}>
                <Button variant="outline" onClick={() => setShowPostomatDialog(false)}>Скасувати</Button>
                <Button
                  onClick={submitPostomat} disabled={postomatSubmitting}
                  style={{ background: NP_RED, border: "none", color: "#fff", gap: 8 }}
                >
                  {postomatSubmitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <PackageSearch size={15} />}
                  Створити ТТН
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>

        {/* ── MANUAL NOVA POSHTA CITY/WAREHOUSE PICKER ────────────────────
            Escape hatch for when the order's free-text delivery address
            can't be parsed (or the city/warehouse it names isn't found in
            NP) — search Nova Poshta's own city/warehouse API instead of
            fixing the address text, then create the TTN with those refs. */}
        <Dialog open={showNpManualDialog} onOpenChange={setShowNpManualDialog}>
          <DialogContent style={{ maxWidth: 460 }} className={SCROLLABLE_DIALOG_CLASS}>
            <DialogHeader>
              <DialogTitle style={{ display: "flex", alignItems: "center", gap: 8, color: "#e4032e" }}>
                <MapPin size={16} /> Обрати місто/відділення вручну
              </DialogTitle>
            </DialogHeader>
            <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "-4px 0 4px" }}>
              Пошук напряму в Новій Пошті — на випадок, коли адресу доставки не вдалося розпізнати автоматично.
            </p>

            <div className="space-y-1.5">
              <Label>Місто</Label>
              {npCitySelected ? (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "8px 12px", borderRadius: 8, background: "var(--bg)", fontSize: 13 }}>
                  <span>{npCitySelected.description}</span>
                  <button
                    onClick={() => { setNpCitySelected(null); setNpWhSelected(null); setNpCityQuery(""); }}
                    style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)" }}
                  >
                    <X size={14} />
                  </button>
                </div>
              ) : (
                <>
                  <Input
                    value={npCityQuery}
                    onChange={(e) => setNpCityQuery(e.target.value)}
                    placeholder="Почніть вводити назву міста..."
                  />
                  {npCitySearching && <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>Пошук...</div>}
                  {npCityQuery.trim().length >= 2 && npCityResults.length > 0 && (
                    <div style={{ marginTop: 4, maxHeight: 160, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 8 }}>
                      {npCityResults.map((c) => (
                        <button
                          key={c.ref}
                          onClick={() => { setNpCitySelected(c); setNpCityResults([]); }}
                          style={{ display: "block", width: "100%", textAlign: "left", padding: "8px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 13 }}
                          onMouseEnter={(e) => (e.currentTarget.style.background = "var(--bg-hover)")}
                          onMouseLeave={(e) => (e.currentTarget.style.background = "none")}
                        >
                          {c.description}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>

            {npCitySelected && (
              <div className="space-y-1.5">
                <Label>Відділення або поштомат</Label>
                {npWhSelected ? (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "8px 12px", borderRadius: 8, background: "var(--bg)", fontSize: 13 }}>
                    <span>{npWhSelected.description}</span>
                    <button
                      onClick={() => setNpWhSelected(null)}
                      style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)" }}
                    >
                      <X size={14} />
                    </button>
                  </div>
                ) : (
                  <>
                    <Input
                      value={npWhQuery}
                      onChange={(e) => setNpWhQuery(e.target.value)}
                      placeholder="Номер або назва (необов'язково)..."
                    />
                    {npWhSearching && <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>Пошук...</div>}
                    {npWhResults.length > 0 && (
                      <div style={{ marginTop: 4, maxHeight: 200, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 8 }}>
                        {npWhResults.map((w) => (
                          <button
                            key={w.ref}
                            onClick={() => setNpWhSelected(w)}
                            style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left", padding: "8px 12px", background: "none", border: "none", cursor: "pointer", fontSize: 12.5 }}
                            onMouseEnter={(e) => (e.currentTarget.style.background = "var(--bg-hover)")}
                            onMouseLeave={(e) => (e.currentTarget.style.background = "none")}
                          >
                            {w.isPostomat ? <PackageSearch size={13} style={{ flexShrink: 0 }} /> : <Package size={13} style={{ flexShrink: 0 }} />}
                            {w.description}
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {npWhSelected?.isPostomat && (
              <div className="space-y-1.5">
                <Label style={{ fontSize: 12.5 }}>Габарити посилки — Нова Пошта вимагає їх для поштоматів</Label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <div className="space-y-1.5">
                    <Label style={{ fontSize: 12 }}>Вага, кг</Label>
                    <Input type="number" step="0.1" min="0.1" value={npManualSeat.weight}
                      onChange={(e) => setNpManualSeat((p) => ({ ...p, weight: e.target.value }))} />
                  </div>
                  <div className="space-y-1.5">
                    <Label style={{ fontSize: 12 }}>Довжина, см</Label>
                    <Input type="number" step="1" min="1" value={npManualSeat.length}
                      onChange={(e) => setNpManualSeat((p) => ({ ...p, length: e.target.value }))} />
                  </div>
                  <div className="space-y-1.5">
                    <Label style={{ fontSize: 12 }}>Ширина, см</Label>
                    <Input type="number" step="1" min="1" value={npManualSeat.width}
                      onChange={(e) => setNpManualSeat((p) => ({ ...p, width: e.target.value }))} />
                  </div>
                  <div className="space-y-1.5">
                    <Label style={{ fontSize: 12 }}>Висота, см</Label>
                    <Input type="number" step="1" min="1" value={npManualSeat.height}
                      onChange={(e) => setNpManualSeat((p) => ({ ...p, height: e.target.value }))} />
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={npManualIsOrg}
                  onChange={(e) => setNpManualIsOrg(e.target.checked)}
                  style={{ width: 15, height: 15, cursor: "pointer" }}
                />
                Формувати для організації (юридичної особи)
              </label>
              {npManualIsOrg && (
                <Input
                  value={npManualEdrpou}
                  onChange={(e) => setNpManualEdrpou(e.target.value)}
                  placeholder="Код ЄДРПОУ"
                />
              )}
              {npManualIsOrg && (
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={npManualNonCash}
                    onChange={(e) => setNpManualNonCash(e.target.checked)}
                    style={{ width: 14, height: 14, cursor: "pointer" }}
                  />
                  Оплата за доставку безготівковим розрахунком
                </label>
              )}
              {npManualIsOrg && npManualOrgContactFailed && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "10px 12px", borderRadius: 8, background: "rgba(245,158,11,0.08)", border: "1px solid rgba(245,158,11,0.25)" }}>
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    Не вдалося створити накладну на організацію за цими даними — перевірте код ЄДРПОУ вище, або вкажіть іншу контактну особу для отримання:
                  </span>
                  <Input
                    value={npManualOrgContactName}
                    onChange={(e) => setNpManualOrgContactName(e.target.value)}
                    placeholder="Контактна особа (ПІБ)"
                  />
                  <Input
                    value={npManualOrgContactPhone}
                    onChange={(e) => setNpManualOrgContactPhone(e.target.value)}
                    placeholder="Телефон контактної особи"
                  />
                </div>
              )}
            </div>

            {npManualError && (
              <div style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "10px 14px", borderRadius: 10, background: "rgba(239,68,68,0.1)" }}>
                <XCircle size={16} color="#dc2626" style={{ flexShrink: 0, marginTop: 1 }} />
                <span style={{ fontSize: 13, color: "#dc2626" }}>{npManualError}</span>
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 4 }}>
              <Button variant="outline" onClick={() => setShowNpManualDialog(false)}>Скасувати</Button>
              <Button
                onClick={submitNpManual} disabled={npManualSubmitting || !npCitySelected || !npWhSelected}
                style={{ background: NP_RED, border: "none", color: "#fff", gap: 8 }}
              >
                {npManualSubmitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Truck size={15} />}
                Створити ТТН
              </Button>
            </div>
          </DialogContent>
        </Dialog>

        {/* ── CASH ON DELIVERY (НАКЛАДЕНИЙ ПЛАТІЖ) ───────────────────────── */}
        <Dialog open={showCodDialog} onOpenChange={setShowCodDialog}>
          <DialogContent style={{ maxWidth: 460 }} className={SCROLLABLE_DIALOG_CLASS}>
            <DialogHeader>
              <DialogTitle style={{ display: "flex", alignItems: "center", gap: 8, color: "#e4032e" }}>
                <Banknote size={16} /> Відправка накладеним платежем
              </DialogTitle>
            </DialogHeader>

            {codLoadingPreview ? (
              <div style={{ padding: 24, textAlign: "center" }}><Loader2 className="h-5 w-5 animate-spin" style={{ margin: "0 auto" }} /></div>
            ) : codPreviewError ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "10px 14px", borderRadius: 10, background: "rgba(239,68,68,0.1)" }}>
                  <XCircle size={16} color="#dc2626" style={{ flexShrink: 0, marginTop: 1 }} />
                  <span style={{ fontSize: 13, color: "#dc2626" }}>{codPreviewError}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
                  <Button variant="outline" onClick={() => setShowCodDialog(false)}>Закрити</Button>
                  <Button onClick={goToManualControl} style={{ background: "linear-gradient(135deg,#6366f1,#8b5cf6)", border: "none", color: "#fff", gap: 8 }}>
                    <SlidersHorizontal size={15} /> Перейти в ручний режим
                  </Button>
                </div>
              </div>
            ) : codPreview ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <p style={{ fontSize: 13, color: "var(--text-muted)", margin: 0 }}>
                  Ці параметри будуть надіслані в Нову Пошту для формування ТТН — перевірте перед підтвердженням.
                </p>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "12px 14px", borderRadius: 10, background: "var(--bg)", fontSize: 13 }}>
                  <div><span style={{ color: "var(--text-muted)" }}>Отримувач:</span> <strong>{String(codPreview.recipientName)}</strong> · {String(codPreview.recipientPhone)}</div>
                  <div><span style={{ color: "var(--text-muted)" }}>Місто / відділення:</span> {String(codPreview.city)} — {codPreview.warehouseNum != null ? `Відділення №${String(codPreview.warehouseNum)}` : String(codPreview.addressText ?? "—")}</div>
                  <div><span style={{ color: "var(--text-muted)" }}>Вага:</span> {String(codPreview.weight)} кг</div>
                  <div><span style={{ color: "var(--text-muted)" }}>Розміри (орієнтовно):</span> {String(codPreview.length)}×{String(codPreview.width)}×{String(codPreview.height)} см</div>
                  <div><span style={{ color: "var(--text-muted)" }}>Вартість оголошена:</span> {Number(codPreview.cost).toFixed(2)} грн</div>
                  <div><span style={{ color: "var(--text-muted)" }}>Сума замовлення:</span> {Number(codPreview.orderTotal).toFixed(2)} грн</div>
                  {Number(codPreview.prepayment) > 0 && (
                    <div><span style={{ color: "var(--text-muted)" }}>Передоплата:</span> −{Number(codPreview.prepayment).toFixed(2)} грн</div>
                  )}
                  <div style={{ paddingTop: 6, borderTop: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 8 }}>
                    <Label style={{ margin: 0 }}>Накладений платіж (сплатить отримувач):</Label>
                    <Input
                      type="number" step="0.01" min="0.01" value={codAmountInput}
                      onChange={(e) => setCodAmountInput(e.target.value)}
                      style={{ width: 110, height: 30, fontSize: 13, fontWeight: 700, color: "#059669" }}
                    />
                    <span style={{ color: "var(--text-muted)" }}>грн</span>
                  </div>
                  {!!codPreview.demo && (
                    <div style={{ fontSize: 12, color: "#d97706" }}>Увімкнено демо-режим — реального звернення до Нової Пошти не буде, ТТН буде згенеровано випадково.</div>
                  )}
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <button
                    onClick={goToManualControl}
                    style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)", fontSize: 12, padding: 0 }}
                  >
                    <SlidersHorizontal size={12} /> Ввести ТТН вручну
                  </button>
                  <div style={{ display: "flex", gap: 10 }}>
                    <Button variant="outline" onClick={() => setShowCodDialog(false)}>Скасувати</Button>
                    <Button
                      onClick={confirmCod} disabled={codSubmitting}
                      style={{ background: NP_RED, border: "none", color: "#fff", gap: 8 }}
                    >
                      {codSubmitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check size={15} />}
                      Підтвердити і сформувати ТТН
                    </Button>
                  </div>
                </div>
              </div>
            ) : null}
          </DialogContent>
        </Dialog>

        {/* ── CANCEL TTN ───────────────────────────────────────────────────── */}
        <Dialog open={showCancelTtnDialog} onOpenChange={setShowCancelTtnDialog}>
          <DialogContent style={{ maxWidth: 420 }} className={SCROLLABLE_DIALOG_CLASS}>
            <DialogHeader>
              <DialogTitle style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <XCircle size={16} color="#dc2626" /> Скасувати ТТН
              </DialogTitle>
            </DialogHeader>
            <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "-4px 0 4px" }}>
              ТТН <strong className="font-mono">{order.ttn}</strong> буде видалено в Новій Пошті. Це можливо лише поки посилку ще не прийняли на відправлення — якщо вона вже прийнята, Нова Пошта поверне помилку і скасувати можна буде лише вручну через їхню підтримку.
            </p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
              <Button variant="outline" onClick={() => setShowCancelTtnDialog(false)}>Ні, залишити</Button>
              <Button
                onClick={cancelTtnNow} disabled={cancellingTtn}
                style={{ background: "linear-gradient(135deg,#ef4444,#dc2626)", border: "none", color: "#fff", gap: 8 }}
              >
                {cancellingTtn ? <Loader2 className="h-4 w-4 animate-spin" /> : <XCircle size={15} />}
                Так, скасувати ТТН
              </Button>
            </div>
          </DialogContent>
        </Dialog>

        {/* ── MANUAL CONTROL PANEL ────────────────────────────────────────── */}
        <Dialog open={showManualPanel} onOpenChange={setShowManualPanel}>
          <DialogContent style={{ maxWidth: 540 }} className={SCROLLABLE_DIALOG_CLASS}>
            <DialogHeader>
              <DialogTitle style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <SlidersHorizontal size={16} /> Ручне керування
              </DialogTitle>
            </DialogHeader>
            <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "-4px 0 4px" }}>
              Ті самі кроки, що й автоматичне опрацювання — виконайте будь-який з них окремо.
            </p>

            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "10px 12px", borderRadius: 8, background: stockCheckResult ? STEP_BG[stockCheckResult.status] : "var(--bg)" }}>
                <span style={{ marginTop: 1, flexShrink: 0 }}>
                  {stockChecking ? <Loader2 className="h-4 w-4 animate-spin" /> : stockCheckResult ? STEP_ICON[stockCheckResult.status] : <Package size={15} color="var(--text-muted)" />}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>Наявність на складі</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{stockCheckResult ? stockCheckResult.msg : "Порівнює товари замовлення із залишками на складі"}</div>
                </div>
                <Button variant="outline" size="sm" onClick={runStockCheck} disabled={stockChecking}>Перевірити</Button>
              </div>

              <div style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "10px 12px", borderRadius: 8, background: order.doc_field_1 ? STEP_BG.ok : "var(--bg)" }}>
                <span style={{ marginTop: 1, flexShrink: 0 }}>
                  {generatingInvoice ? <Loader2 className="h-4 w-4 animate-spin" /> : order.doc_field_1 ? STEP_ICON.ok : <FileText size={15} color="var(--text-muted)" />}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>Формування рахунку</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{order.doc_field_1 ? `Рахунок №${order.doc_field_1} сформовано` : "Ще не сформовано"}</div>
                </div>
                <Button variant="outline" size="sm" onClick={generateInvoiceManually} disabled={generatingInvoice}>Згенерувати</Button>
              </div>

              <div style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "10px 12px", borderRadius: 8, background: order.ttn ? STEP_BG.ok : ttnGenError ? STEP_BG.error : "var(--bg)" }}>
                <span style={{ marginTop: 1, flexShrink: 0 }}>
                  {generatingTtn ? <Loader2 className="h-4 w-4 animate-spin" /> : order.ttn ? STEP_ICON.ok : ttnGenError ? STEP_ICON.error : <Truck size={15} color="var(--text-muted)" />}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>Формування ТТН</div>
                  <div style={{ fontSize: 12, color: ttnGenError && !order.ttn ? "#dc2626" : "var(--text-muted)" }}>
                    {order.ttn ? `ТТН ${order.ttn}` : ttnGenError || "Ще не сформовано"}
                  </div>
                </div>
                {order.ttn ? (
                  order.ttn_auto_created && (
                    <Button variant="outline" size="sm" onClick={() => { setShowManualPanel(false); setShowCancelTtnDialog(true); }}>Скасувати</Button>
                  )
                ) : isPostomat ? (
                  /* Поштомат — лише один шлях, той самий, що на кроці
                     "В роботі"/"Оплачено": звичайне "Згенерувати" тут
                     завжди відмовить (skipPostomat), тому не показуємо
                     його поруч. */
                  <Button
                    size="sm" onClick={() => { setShowManualPanel(false); setShowPostomatDialog(true); }}
                    style={{ background: NP_RED, border: "none", color: "#fff", gap: 6 }}
                  >
                    <PackageSearch size={13} /> На поштомат
                  </Button>
                ) : (
                  <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    <Button size="sm" onClick={() => generateTtnManually()} disabled={generatingTtn} style={{ background: NP_RED, border: "none", color: "#fff" }}>
                      {ttnGenError ? "Перегенерувати" : "Згенерувати"}
                    </Button>
                    {ttnGenError && (
                      <Button
                        size="sm" onClick={() => { setShowManualPanel(false); openNpManualDialog(); }}
                        style={{ background: NP_RED, border: "none", color: "#fff" }}
                      >
                        <MapPin size={13} /> Вручну
                      </Button>
                    )}
                  </div>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "10px 12px", borderRadius: 8, background: "var(--bg)" }}>
                <span style={{ marginTop: 1, flexShrink: 0 }}><Mail size={15} color="var(--text-muted)" /></span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>Email клієнту</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>Перегляд і редагування тексту перед відправкою</div>
                </div>
                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  <Button variant="outline" size="sm" onClick={() => { setShowManualPanel(false); openEmailPreview("invoice"); }}>Рахунок</Button>
                  {step >= 1 && (
                    <Button variant="outline" size="sm" onClick={() => { setShowManualPanel(false); openEmailPreview("confirmed"); }}>Лист-подяка</Button>
                  )}
                </div>
              </div>
            </div>

            <button
              onClick={() => { setShowManualPanel(false); goToManualControl(); }}
              style={{ alignSelf: "flex-start", display: "inline-flex", alignItems: "center", gap: 6, background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)", fontSize: 12, padding: 0 }}
            >
              <SlidersHorizontal size={12} /> Статус і ТТН вручну →
            </button>
          </DialogContent>
        </Dialog>

        {/* ── EMAIL PREVIEW / EDIT / SEND ─────────────────────────────────── */}
        <Dialog open={showEmailPreview} onOpenChange={setShowEmailPreview}>
          {/* Same fix as the stock-check popup above (see its own comment):
              this dialog's content (Кому + Тема + note textarea + a 380px
              email-preview iframe + footer buttons) can be taller than the
              viewport, and the base DialogContent centers vertically with
              no height cap or scroll — content got cut off top and bottom
              with no way to reach "Надіслати". Capped + scrollable at every
              breakpoint now (dvh, not vh — vh is sized against the LARGEST
              mobile-browser viewport even while the address bar is actually
              showing), with a bigger margin at sm+ since desktop has more
              room to spare. */}
          <DialogContent
            style={{ maxWidth: 640 }}
            className={SCROLLABLE_DIALOG_CLASS}
          >
            <DialogHeader>
              <DialogTitle style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Mail size={16} /> {emailPreviewKind === "confirmed" ? "Лист-подяка" : emailPreviewKind === "welcome" ? "Вітальне повідомлення" : "Рахунок клієнту"} — перегляд перед надсиланням
              </DialogTitle>
            </DialogHeader>

            {emailPreviewLoading && !emailPreviewHtml ? (
              <div style={{ padding: 24, textAlign: "center" }}><Loader2 className="h-5 w-5 animate-spin" style={{ margin: "0 auto" }} /></div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div className="space-y-1.5">
                  <Label>Кому</Label>
                  <Input value={resendEmail} onChange={(e) => setResendEmail(e.target.value)} placeholder="client@example.com" />
                </div>
                <div className="space-y-1.5">
                  <Label>Тема листа</Label>
                  <Input value={emailPreviewSubject} onChange={(e) => setEmailPreviewSubject(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label>Персональне повідомлення (необов&apos;язково, з&apos;явиться жовтим блоком у листі)</Label>
                  <Textarea
                    rows={3} value={emailPreviewNote}
                    onChange={(e) => setEmailPreviewNote(e.target.value)}
                    placeholder="напр. Вибачте за затримку, ваше замовлення вже в дорозі..."
                  />
                  <button
                    onClick={refreshEmailPreview} disabled={emailPreviewLoading}
                    style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "none", border: "none", cursor: "pointer", color: "var(--accent)", fontSize: 12, padding: 0 }}
                  >
                    {emailPreviewLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Pencil size={12} />} Оновити перегляд листа
                  </button>
                </div>
                <div className="space-y-1.5">
                  <Label>Перегляд листа</Label>
                  <iframe
                    srcDoc={emailPreviewHtml}
                    sandbox=""
                    className="h-[260px] sm:h-[380px]"
                    style={{ width: "100%", border: "1px solid var(--border)", borderRadius: 8, background: "#fff" }}
                  />
                </div>
                <div className="flex flex-col sm:flex-row sm:justify-end gap-2.5">
                  <Button variant="outline" onClick={() => setShowEmailPreview(false)} className="w-full sm:w-auto">Закрити</Button>
                  <Button
                    onClick={sendPreviewedEmail} disabled={emailSending}
                    className="w-full sm:w-auto"
                    style={{ background: "linear-gradient(135deg,#6366f1,#8b5cf6)", border: "none", color: "#fff", gap: 8 }}
                  >
                    {emailSending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail size={15} />}
                    Надіслати
                  </Button>
                </div>
              </div>
            )}
          </DialogContent>
        </Dialog>

        {/* ── RESEND EMAIL ──────────────────────────────────────────────── */}
        {!isCancelled && step >= -1 && (
          <Card>
            <CardHeader>
              <CardTitle className="text-sm flex items-center gap-2">
                <Mail size={14} color="var(--accent)" />
                Email клієнту
              </CardTitle>
            </CardHeader>
            <CardContent style={{ paddingTop: 0, display: "flex", flexDirection: "column", gap: 12 }}>
              {editingResendEmail ? (
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <Input
                    value={resendEmail}
                    onChange={(e) => setResendEmail(e.target.value)}
                    placeholder="client@example.com"
                    style={{ maxWidth: 320 }}
                  />
                  <Button variant="outline" size="sm" onClick={() => setEditingResendEmail(false)}>Готово</Button>
                </div>
              ) : (
                <div className="flex-col sm:flex-row" style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 13 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                    <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>Адреса:</span>
                    <strong style={{ overflowWrap: "break-word", minWidth: 0 }}>{resendEmail || "не вказано"}</strong>
                  </div>
                  <button
                    onClick={() => setEditingResendEmail(true)}
                    style={{ background: "none", border: "none", cursor: "pointer", color: "var(--accent)", display: "flex", alignItems: "center", gap: 4, fontSize: 12, padding: 0, flexShrink: 0 }}
                  >
                    <Pencil size={12} /> Змінити
                  </button>
                </div>
              )}

              {(() => {
                const emailCheck = checkEmailForMistakes(resendEmail);
                if (!emailCheck.hasError) return null;
                return (
                  <div style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12, color: "#dc2626" }}>
                    <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <span>Ймовірно, в адресі є помилка: {emailCheck.reason}.</span>
                      {emailCheck.suggestion && (
                        <button
                          onClick={() => fixEmailTypo(emailCheck.suggestion!)}
                          disabled={fixingEmailTypo}
                          style={{
                            alignSelf: "flex-start", background: "none", border: "1px solid #dc2626",
                            borderRadius: 6, cursor: fixingEmailTypo ? "default" : "pointer", color: "#dc2626",
                            padding: "4px 10px", fontSize: 12, opacity: fixingEmailTypo ? 0.6 : 1,
                            display: "flex", alignItems: "center", gap: 6,
                          }}
                        >
                          {fixingEmailTypo && <Loader2 size={12} className="animate-spin" />}
                          Виправити допущену помилку в емейлі ({emailCheck.suggestion})
                        </button>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* whitespace-normal/text-left/h-auto override the shared
                  Button's default whitespace-nowrap+fixed height — these
                  labels are long sentences, not short button text, and
                  nowrap forced each one wider than a phone screen (818px
                  overflow measured live on 375px iPhone SE before this). */}
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <Button
                  variant="outline" size="sm" onClick={() => openEmailPreview("welcome")}
                  className="whitespace-normal text-left h-auto py-2"
                  style={{ flex: "1 1 220px" }}
                >
                  <Mail size={14} color={order.welcome_email_sent_at ? "#059669" : undefined} style={{ flexShrink: 0 }} />
                  {order.welcome_email_sent_at ? "Вітальне повідомлення — переглянути / надіслати повторно" : "Вітальне повідомлення — переглянути й надіслати"}
                </Button>
                <Button
                  variant="outline" size="sm" onClick={() => openEmailPreview("invoice")}
                  className="whitespace-normal text-left h-auto py-2"
                  style={{ flex: "1 1 220px" }}
                >
                  <Mail size={14} style={{ flexShrink: 0 }} />
                  {step === -1 ? "Рахунок — переглянути й надіслати" : "Рахунок — переглянути й надіслати повторно"}
                </Button>
                {step >= 1 && (
                  <Button
                    variant="outline" size="sm" onClick={() => openEmailPreview("confirmed")}
                    className="whitespace-normal text-left h-auto py-2"
                    style={{ flex: "1 1 220px" }}
                  >
                    <Mail size={14} style={{ flexShrink: 0 }} />
                    Лист-подяка — переглянути й надіслати повторно
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        )}

        {/* ── PROCESS / CONFIRM LOG ─────────────────────────────────────── */}
        {(processLog || confirmLog) && (
          <Card>
            <CardHeader>
              <CardTitle className="text-sm flex items-center gap-2">
                <Zap size={14} color="#d97706" />
                Результат опрацювання
              </CardTitle>
            </CardHeader>
            <CardContent style={{ padding: "0 16px 16px" }}>
              <div className="space-y-2">
                {(processLog ?? confirmLog)!.map((entry, i) => (
                  <div key={i} style={{
                    display: "flex", alignItems: "flex-start", gap: 10,
                    padding: "8px 12px", borderRadius: 8,
                    background: STEP_BG[entry.status], fontSize: 13,
                  }}>
                    <span style={{ marginTop: 1, flexShrink: 0 }}>{STEP_ICON[entry.status]}</span>
                    <div>
                      <div style={{ fontWeight: 600, marginBottom: 1 }}>{entry.step}</div>
                      <div style={{ color: "var(--text-muted)", fontSize: 12 }}>{entry.msg}</div>
                    </div>
                  </div>
                ))}
              </div>
              {processLog && order.doc_field_1 && (
                <div className="grid grid-cols-1 sm:flex" style={{ marginTop: 12, justifyContent: "flex-end", gap: 8 }}>
                  <button
                    onClick={() => window.open(`/api/orders/${params.id}/receipt`, "_blank")}
                    className="w-full sm:w-auto"
                    style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "8px 18px", borderRadius: 8, fontSize: 13, fontWeight: 600, background: "linear-gradient(135deg,#f59e0b,#d97706)", color: "#fff", border: "none", cursor: "pointer" }}
                  >
                    <FileText size={14} /> Накладна зі знижкою
                  </button>
                  <button
                    onClick={() => window.open(`/api/orders/${params.id}/invoice`, "_blank")}
                    className="w-full sm:w-auto"
                    style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "8px 18px", borderRadius: 8, fontSize: 13, fontWeight: 600, background: "linear-gradient(135deg,#6366f1,#8b5cf6)", color: "#fff", border: "none", cursor: "pointer" }}
                  >
                    <FileText size={14} /> Рахунок-фактура
                  </button>
                  <button
                    onClick={() => window.open(`/api/orders/${params.id}/waybill`, "_blank")}
                    className="w-full sm:w-auto"
                    style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "8px 18px", borderRadius: 8, fontSize: 13, fontWeight: 600, background: "linear-gradient(135deg,#10b981,#059669)", color: "#fff", border: "none", cursor: "pointer" }}
                  >
                    <ClipboardList size={14} /> Видаткова
                  </button>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* ── GRID ──────────────────────────────────────────────────────── */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Замовник — order.person/phone/addr_delivery is the ЗАМОВНИК
              (whoever placed the order), NOT a separate recipient's data —
              these are the exact three columns every invoice/waybill/NP
              shipment is built from (buildOrdererLines in
              lib/order-documents.ts, read the same way by
              finishTtnCreation in lib/order-ttn.ts), so they're mandatory
              at checkout and effectively always populated. "Отримувач"
              below mirrors these same values read-only: there is no
              "інший отримувач" concept in the schema yet, so until one
              exists the two cards show the same data by design. login/
              original_client_name are this card's own fields (which
              account owns the order, and an optional this-order-only
              display name); order.customer (that account's own stored
              profile) is shown further down as supplementary info only. */}
          <Card>
            <CardHeader style={{ display: "flex", flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <CardTitle className="text-sm">Замовник</CardTitle>
              {!editingOrderer ? (
                <button
                  onClick={startEditOrderer}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 10px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: "rgba(99,102,241,0.1)", color: "#6366f1", border: "none", cursor: "pointer" }}
                >
                  <Pencil size={12} /> Редагувати
                </button>
              ) : (
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    onClick={() => setEditingOrderer(false)}
                    style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 10px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: "rgba(148,163,184,0.15)", color: "#64748b", border: "none", cursor: "pointer" }}
                  >
                    <X size={12} /> Скасувати
                  </button>
                  <button
                    onClick={saveOrderer} disabled={savingOrderer}
                    style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 10px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: "#6366f1", color: "#fff", border: "none", cursor: "pointer" }}
                  >
                    {savingOrderer ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check size={12} />} Зберегти
                  </button>
                </div>
              )}
            </CardHeader>
            <CardContent className="space-y-1 text-sm">
              {editingOrderer ? (
                <div className="space-y-2.5">
                  <div className="space-y-1">
                    <Label style={{ fontSize: 12 }}>Ім&apos;я</Label>
                    <Input value={ordererDraft.person} onChange={(e) => setOrdererDraft((d) => ({ ...d, person: e.target.value }))} />
                  </div>
                  <div className="space-y-1">
                    <Label style={{ fontSize: 12 }}>Телефон</Label>
                    <Input value={ordererDraft.phone} onChange={(e) => setOrdererDraft((d) => ({ ...d, phone: e.target.value }))} />
                  </div>
                  <div className="space-y-1">
                    <Label style={{ fontSize: 12 }}>Адреса</Label>
                    {/* Same picker/format as the old Отримувач edit form —
                        picking a suggestion writes the exact "{City} —
                        {Тип} №{N}...: {адреса}" format parseNpAddress()
                        (and TTN creation downstream of it) requires; typing
                        without picking one still works as plain free text. */}
                    <NpAddressPicker
                      value={ordererDraft.addr_delivery}
                      onChange={(v) => setOrdererDraft((d) => ({ ...d, addr_delivery: v }))}
                      placeholder="напр. Рівне — Відділення №5…"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label style={{ fontSize: 12 }}>Спосіб оплати</Label>
                    <Input value={ordererDraft.pay_method} onChange={(e) => setOrdererDraft((d) => ({ ...d, pay_method: e.target.value }))} />
                  </div>
                  <div className="space-y-1" style={{ paddingTop: 6, borderTop: "1px solid var(--border)" }}>
                    <Label style={{ fontSize: 12 }}>Логін</Label>
                    <Input value={ordererDraft.login} onChange={(e) => setOrdererDraft((d) => ({ ...d, login: e.target.value }))} />
                  </div>
                  <div className="space-y-1">
                    <Label style={{ fontSize: 12 }}>Ім&apos;я замовника (для звернень)</Label>
                    <Input
                      value={ordererDraft.original_client_name}
                      onChange={(e) => setOrdererDraft((d) => ({ ...d, original_client_name: e.target.value }))}
                      placeholder="якщо звертатись треба інакше, ніж на ім'я вище"
                    />
                  </div>
                </div>
              ) : (
                <>
                  <div><span className="text-gray-500">Ім&apos;я:</span> {order.person ?? "—"}</div>
                  <div><span className="text-gray-500">Телефон:</span> {order.phone ?? "—"}</div>
                  <div><span className="text-gray-500">Адреса:</span> {order.addr_delivery ?? "—"}</div>
                  <div><span className="text-gray-500">Логін:</span> {order.login ?? "—"}</div>
                  {order.original_client_name && (
                    <div><span className="text-gray-500">Ім&apos;я замовника:</span> {order.original_client_name}</div>
                  )}
                  {/* order.customer — the account's OWN stored profile
                      (app/api/orders/[id]/route.ts), null for a guest
                      checkout or a login that never became a real account.
                      Shown here only as supplementary reference (e.g. to
                      compare a rank/discount or catch a stale default
                      address) — the fields above are what's actually used
                      for this order, and editing account data here would
                      silently change it for every other order that login
                      has ever placed. */}
                  {order.customer ? (
                    <div style={{ marginTop: 6, paddingTop: 8, borderTop: "1px solid var(--border)" }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                        Дані акаунта (довідково)
                      </div>
                      {order.customer.person && <div><span className="text-gray-500">Ім&apos;я:</span> {order.customer.person}</div>}
                      {order.customer.phone && <div><span className="text-gray-500">Телефон:</span> {order.customer.phone}</div>}
                      {order.customer.addrDelivery && <div><span className="text-gray-500">Адреса за замовчуванням:</span> {order.customer.addrDelivery}</div>}
                      {order.customer.rankLabel && (
                        <div>
                          <span className="text-gray-500">Ранг:</span> {order.customer.rankLabel}
                          {order.customer.rankDiscount != null && ` (${order.customer.rankDiscount}%)`}
                        </div>
                      )}
                      {order.customer.isOrganization && (
                        <div><span className="text-gray-500">Організація:</span> ЄДРПОУ {order.customer.edrpou ?? "—"}</div>
                      )}
                    </div>
                  ) : (
                    order.login && !isGuestCheckoutEmail(order.login) && (
                      <div style={{ color: "var(--text-muted)", fontSize: 12.5, marginTop: 4 }}>
                        Акаунта з таким логіном не знайдено
                      </div>
                    )
                  )}
                </>
              )}
            </CardContent>
          </Card>

          {/* Отримувач — read-only mirror of the Замовник card's
              person/phone/addr_delivery. There's no "інший отримувач"
              flag anywhere in the schema yet — when one exists and is set,
              this card should show that separate data instead; until
              then, editing belongs solely to the Замовник card above so
              there's exactly one place these three columns get written
              from. */}
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">Отримувач</CardTitle>
            </CardHeader>
            <CardContent className="space-y-1 text-sm">
              <div><span className="text-gray-500">Ім&apos;я:</span> {order.person ?? "—"}</div>
              <div><span className="text-gray-500">Телефон:</span> {order.phone ?? "—"}</div>
              <div><span className="text-gray-500">Адреса:</span> {order.addr_delivery ?? "—"}</div>
              {order.ttn && (
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="text-gray-500">ТТН:</span>
                  <span className="font-mono font-semibold">{order.ttn}</span>
                  <a
                    href={`https://novaposhta.ua/tracking/${order.ttn}`}
                    target="_blank" rel="noreferrer"
                    style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 10px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: "#e4032e18", color: "#e4032e", border: "1px solid #e4032e40", textDecoration: "none" }}
                  >
                    <Truck size={11} /> Відстежити
                  </a>
                </div>
              )}
              {order.is_organization && order.np_org_details && (
                <div style={{ marginTop: 4, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted)", marginBottom: 6, display: "flex", alignItems: "center", gap: 6 }}>
                    <Building2 size={13} /> Дані організації (Нова Пошта, за ЄДРПОУ {order.edrpou})
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 12.5 }}>
                    {Object.entries(order.np_org_details as Record<string, unknown>)
                      // Ref/Counterparty/OwnershipForm are internal NP UUIDs
                      // (opaque, not human-readable) — kept in the DB row
                      // as-is, just not worth showing a manager.
                      .filter(([k, v]) => v !== null && v !== "" && typeof v !== "object" && !["Ref", "Counterparty", "OwnershipForm"].includes(k))
                      .map(([key, value]) => (
                        <div key={key}><span className="text-gray-500">{key}:</span> {String(value)}</div>
                      ))}
                  </div>
                </div>
              )}
              {order.pay_method && <div><span className="text-gray-500">Оплата:</span> {order.pay_method}</div>}
              <div><span className="text-gray-500">Дата:</span> {formatDate(order.date)}</div>
              {order.doc_field_1 && (
                <div style={{ marginTop: 4, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
                  <div style={{ marginBottom: 8 }}>
                    <span className="text-gray-500">рахунок</span>{" "}
                    <span className="font-mono font-semibold">{order.doc_field_1}</span>
                  </div>
                  <div className="grid grid-cols-1 sm:flex" style={{ justifyContent: "flex-end", gap: 8 }}>
                    <button
                      onClick={() => window.open(`/api/orders/${params.id}/receipt`, "_blank")}
                      className="w-full sm:w-auto"
                      style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "8px 18px", borderRadius: 8, fontSize: 13, fontWeight: 600, background: "linear-gradient(135deg,#f59e0b,#d97706)", color: "#fff", border: "none", cursor: "pointer" }}
                    >
                      <FileText size={14} /> Накладна зі знижкою
                    </button>
                    <button
                      onClick={() => window.open(`/api/orders/${params.id}/invoice`, "_blank")}
                      className="w-full sm:w-auto"
                      style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "8px 18px", borderRadius: 8, fontSize: 13, fontWeight: 600, background: "linear-gradient(135deg,#6366f1,#8b5cf6)", color: "#fff", border: "none", cursor: "pointer" }}
                    >
                      <FileText size={14} /> Рахунок-фактура
                    </button>
                    <button
                      onClick={() => window.open(`/api/orders/${params.id}/waybill`, "_blank")}
                      className="w-full sm:w-auto"
                      style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "8px 18px", borderRadius: 8, fontSize: 13, fontWeight: 600, background: "linear-gradient(135deg,#10b981,#059669)", color: "#fff", border: "none", cursor: "pointer" }}
                    >
                      <ClipboardList size={14} /> Видаткова
                    </button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Manual control — spans both columns now that Замовник/
              Отримувач fill the row above it instead of just one "Клієнт"
              card, so it isn't left stranded alone next to empty space. */}
          <Card
            ref={manualCardRef}
            className="md:col-span-2"
            style={manualHighlight ? { borderColor: "#6366f1", boxShadow: "0 0 0 3px rgba(99,102,241,0.25)", transition: "box-shadow 0.3s ease" } : { transition: "box-shadow 0.3s ease" }}
          >
            <CardHeader><CardTitle className="text-sm">Ручне управління</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1.5">
                <Label>Статус</Label>
                {/* The status dot already lives inside SelectValue's own
                    rendering (one per SelectItem, so it also updates when
                    open) — a second standalone dot out here just duplicated
                    it right next to the same select. */}
                <Select value={statusDraft || "__empty__"} onValueChange={(v) => setStatusDraft(v === "__empty__" ? "" : v)}>
                  <SelectTrigger style={{ fontWeight: 600 }}>
                    <SelectValue placeholder="Оберіть статус" />
                  </SelectTrigger>
                  <SelectContent>
                    {ALL_STATUSES.map((s) => (
                      <SelectItem key={s.label} value={s.label}>
                        <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <span style={{ width: 8, height: 8, borderRadius: "50%", background: s.color, flexShrink: 0 }} />
                          {s.label}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <Label>ТТН Нова Пошта</Label>
                  {ttn.trim() && (
                    <a
                      href={`https://novaposhta.ua/tracking/${ttn.trim()}`}
                      target="_blank" rel="noreferrer"
                      style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, fontWeight: 600, color: "#7c3aed", textDecoration: "none" }}
                    >
                      <Truck size={11} /> Відстежити
                    </a>
                  )}
                </div>
                <Input
                  value={ttn}
                  onChange={(e) => setTtn(e.target.value)}
                  placeholder="напр. 59000000000000"
                  className="font-mono"
                />
                {order.ttn_auto_created && order.ttn && ttn.trim() === order.ttn && (
                  <button
                    onClick={() => setShowCancelTtnDialog(true)}
                    style={{ display: "inline-flex", alignItems: "center", gap: 4, marginTop: 2, background: "none", border: "none", cursor: "pointer", color: "#dc2626", fontSize: 12, padding: 0 }}
                  >
                    <XCircle size={12} /> Скасувати ТТН (створений у CRM)
                  </button>
                )}
              </div>
              <div className="space-y-1.5">
                <Label>Примітка</Label>
                <Textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
              </div>
              <Button onClick={save} disabled={saving} className="w-full">
                {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                Зберегти
              </Button>
            </CardContent>
          </Card>
        </div>

        {/* ── ITEMS TABLE ───────────────────────────────────────────────── */}
        <Card>
          <CardHeader style={{ display: "flex", flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <CardTitle className="text-sm">Товари замовлення</CardTitle>
            <button
              onClick={() => (editingItems ? finishEditingItems() : setEditingItems(true))}
              disabled={finishingEdit}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 10px", borderRadius: 6, fontSize: 12, fontWeight: 600, background: editingItems ? "rgba(148,163,184,0.15)" : "rgba(99,102,241,0.1)", color: editingItems ? "#64748b" : "#6366f1", border: "none", cursor: finishingEdit ? "default" : "pointer", opacity: finishingEdit ? 0.7 : 1 }}
            >
              {finishingEdit ? (
                <><Loader2 size={12} className="animate-spin" /> Зберігаємо...</>
              ) : editingItems ? (
                <><X size={12} /> Завершити редагування</>
              ) : (
                <><Pencil size={12} /> Редагувати</>
              )}
            </button>
          </CardHeader>
          <CardContent style={{ padding: editingItems ? "0 16px 16px" : 0 }}>
            {/* step 0="В роботі", 1="Оплачено" are still pre-shipment — the
                inventory webhook DOES adjust warehouse stock for a
                quantity edit there (correct: the goods are still
                physically on the shelf). Only once it's actually shipped
                (step>=2, Відправлено/Завершено) does the webhook skip the
                adjustment (fixed 2026-09-05 — it previously adjusted
                unconditionally at every step, which this same warning
                incorrectly claimed never happened even at step 1). */}
            {editingItems && step >= 2 && (
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", marginBottom: 12, borderRadius: 8, background: "rgba(245,158,11,0.1)", fontSize: 12.5, color: "#92400e" }}>
                <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                Замовлення вже відправлено — зміна кількості тут не перерахує автоматично залишки на складі (товар уже фізично покинув склад; списання/повернення діють лише до відправки).
              </div>
            )}
            {/* ── Mobile cards (< md) — replaces the table entirely rather
                than just scrolling it, so every column (name, price, qty,
                sum) is fully visible without a sideways swipe. ──────── */}
            {/* display:flex lives on the inner div, not here — an inline
                style="display:..." on the same element as md:hidden always
                wins over that class's @media rule (inline styles beat any
                stylesheet rule regardless of media query), which silently
                showed these cards on desktop too alongside the table. */}
            <div className="md:hidden">
            <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: editingItems ? 0 : "0 16px 16px" }}>
              {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
              {order.items?.map((item: any) => {
                const isRemoved = item.active === false;
                return (
                  <div
                    key={item.id}
                    style={{
                      display: "flex", flexDirection: "column", gap: 8, padding: 12,
                      borderRadius: 10, border: "1px solid var(--border)",
                      opacity: isRemoved ? 0.55 : 1,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      {item.productImg ? (
                        <img
                          src={item.productImg}
                          alt=""
                          style={{ width: 40, height: 40, objectFit: "cover", borderRadius: 6, flexShrink: 0, background: "var(--bg)", filter: isRemoved ? "grayscale(1)" : undefined }}
                        />
                      ) : (
                        <div style={{ width: 40, height: 40, borderRadius: 6, flexShrink: 0, background: "var(--bg)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                          <Package size={18} color="var(--text-muted)" />
                        </div>
                      )}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        {item.productUrl ? (
                          <a
                            href={item.productUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ fontWeight: 500, fontSize: 13.5, color: "inherit", textDecoration: isRemoved ? "line-through" : "none" }}
                          >
                            {item.productTitle ?? `Товар #${item.product}`}
                          </a>
                        ) : (
                          <div style={{ fontWeight: 500, fontSize: 13.5, textDecoration: isRemoved ? "line-through" : "none" }}>
                            {item.productTitle ?? `Товар #${item.product}`}
                          </div>
                        )}
                        <div className="font-mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {item.productPcode ? `${item.productPcode} · ` : ""}#{item.product}{item.type ? ` · ${item.type}` : ""}
                          {isRemoved && <span style={{ marginLeft: 6, color: "#dc2626", fontWeight: 600 }}>прибрано</span>}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                        {editingItems && !isRemoved && (
                          <button
                            onClick={() => saveItem(item.id)} disabled={savingItemId === item.id}
                            style={{ padding: 6, borderRadius: 6, background: "rgba(16,185,129,0.12)", color: "#059669", border: "none", cursor: "pointer", display: "flex" }}
                            title="Зберегти"
                          >
                            {savingItemId === item.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check size={14} />}
                          </button>
                        )}
                        {isRemoved ? (
                          <button
                            onClick={() => toggleItemActive(item.id, true)} disabled={savingItemId === item.id}
                            style={{ padding: 6, borderRadius: 6, background: "rgba(16,185,129,0.12)", color: "#059669", border: "none", cursor: "pointer", display: "flex" }}
                            title="Відновити товар"
                          >
                            {savingItemId === item.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw size={14} />}
                          </button>
                        ) : (
                          <button
                            onClick={() => setRemoveItemConfirm({ id: item.id, title: item.productTitle ?? `Товар #${item.product}` })}
                            disabled={savingItemId === item.id}
                            style={{ padding: 6, borderRadius: 6, background: "rgba(220,38,38,0.1)", color: "#dc2626", border: "none", cursor: "pointer", display: "flex" }}
                            title="Прибрати з замовлення"
                          >
                            <X size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                    {editingItems && !isRemoved ? (
                      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <div style={{ flex: 1 }}>
                          <div style={{ fontSize: 10.5, color: "var(--text-muted)", marginBottom: 3, display: "flex", alignItems: "center", gap: 5 }}>
                            Ціна, грн
                            {item.price_manual && (
                              <span title="Ціну змінено вручну — не перераховується автоматично при обробці/зміні знижки" style={{ fontSize: 9.5, padding: "1px 5px", borderRadius: 4, background: "rgba(217,119,6,0.12)", color: "#b45309" }}>
                                вручну
                              </span>
                            )}
                          </div>
                          <Input
                            type="number" step="0.01" value={item.price}
                            onChange={(e) => updateItemField(item.id, "price", e.target.value)}
                            onBlur={() => autoSaveItemOnBlur(item.id)}
                            style={{ width: "100%" }}
                          />
                        </div>
                        <div style={{ flex: 1 }}>
                          <div style={{ fontSize: 10.5, color: "var(--text-muted)", marginBottom: 3 }}>К-сть</div>
                          <Input
                            type="number" step="1" value={item.quantity}
                            onChange={(e) => updateItemField(item.id, "quantity", e.target.value)}
                            onBlur={() => autoSaveItemOnBlur(item.id)}
                            style={{ width: "100%" }}
                          />
                        </div>
                        <div style={{ textAlign: "right", flexShrink: 0 }}>
                          <div style={{ fontSize: 10.5, color: "var(--text-muted)", marginBottom: 3 }}>Сума</div>
                          <div className="font-medium">{(Number(item.price) * Number(item.quantity)).toFixed(2)} грн</div>
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, textDecoration: isRemoved ? "line-through" : "none" }}>
                        <span style={{ color: "var(--text-muted)" }}>{Number(item.price).toFixed(2)} грн × {item.quantity}</span>
                        <span className="font-medium">{isRemoved ? "0.00 грн" : `${(Number(item.price) * Number(item.quantity)).toFixed(2)} грн`}</span>
                      </div>
                    )}
                  </div>
                );
              })}
              <div style={{ display: "flex", justifyContent: "space-between", paddingTop: 8, borderTop: "1px solid var(--border)" }}>
                <span className="font-semibold">Разом:</span>
                <span className="font-bold text-lg">{orderTotal.toFixed(2)} грн</span>
              </div>
            </div>
            </div>

            {/* ── Desktop table (>= md) ───────────────────────────────── */}
            <div className="hidden md:block" style={{ overflowX: "auto" }}>
            <table className="crm-table">
              <thead>
                <tr>
                  <th>Товар</th>
                  <th style={{ textAlign: "right" }}>Ціна</th>
                  <th style={{ textAlign: "right" }}>К-сть</th>
                  <th style={{ textAlign: "right" }}>Сума</th>
                  <th style={{ textAlign: "right" }}></th>
                </tr>
              </thead>
              <tbody>
                {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
                {order.items?.map((item: any) => {
                  // Soft-removed (see scripts/add-orders-item-active-column.sql) —
                  // still shown, just struck through with a 0 sum, per the
                  // explicit ask that removed lines stay visible in history
                  // rather than disappearing.
                  const isRemoved = item.active === false;
                  return (
                  <tr key={item.id} style={isRemoved ? { opacity: 0.55 } : undefined}>
                    <td>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        {item.productImg ? (
                          <img
                            src={item.productImg}
                            alt=""
                            style={{ width: 36, height: 36, objectFit: "cover", borderRadius: 6, flexShrink: 0, background: "var(--bg)", filter: isRemoved ? "grayscale(1)" : undefined }}
                          />
                        ) : (
                          <div style={{ width: 36, height: 36, borderRadius: 6, flexShrink: 0, background: "var(--bg)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                            <Package size={16} color="var(--text-muted)" />
                          </div>
                        )}
                        <div style={{ minWidth: 0 }}>
                          {item.productUrl ? (
                            <a
                              href={item.productUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{ fontWeight: 500, color: "inherit", textDecoration: isRemoved ? "line-through" : "none" }}
                              onMouseEnter={(e) => (e.currentTarget.style.textDecoration = "underline")}
                              onMouseLeave={(e) => (e.currentTarget.style.textDecoration = isRemoved ? "line-through" : "none")}
                            >
                              {item.productTitle ?? `Товар #${item.product}`}
                            </a>
                          ) : (
                            <div style={{ fontWeight: 500, textDecoration: isRemoved ? "line-through" : "none" }}>
                              {item.productTitle ?? `Товар #${item.product}`}
                            </div>
                          )}
                          <div className="font-mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {item.productPcode ? `${item.productPcode} · ` : ""}#{item.product}{item.type ? ` · ${item.type}` : ""}
                            {isRemoved && <span style={{ marginLeft: 6, color: "#dc2626", fontWeight: 600 }}>прибрано</span>}
                          </div>
                        </div>
                      </div>
                    </td>
                    {editingItems && !isRemoved ? (
                      <>
                        <td style={{ textAlign: "right" }}>
                          {item.price_manual && (
                            <div title="Ціну змінено вручну — не перераховується автоматично при обробці/зміні знижки" style={{ fontSize: 9.5, marginBottom: 2, padding: "1px 5px", borderRadius: 4, background: "rgba(217,119,6,0.12)", color: "#b45309", display: "inline-block" }}>
                              вручну
                            </div>
                          )}
                          <Input
                            type="number" step="0.01" value={item.price}
                            onChange={(e) => updateItemField(item.id, "price", e.target.value)}
                            onBlur={() => autoSaveItemOnBlur(item.id)}
                            style={{ width: 90, textAlign: "right", marginLeft: "auto" }}
                          />
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <Input
                            type="number" step="1" value={item.quantity}
                            onChange={(e) => updateItemField(item.id, "quantity", e.target.value)}
                            onBlur={() => autoSaveItemOnBlur(item.id)}
                            style={{ width: 110, textAlign: "right", marginLeft: "auto" }}
                          />
                        </td>
                      </>
                    ) : (
                      <>
                        <td style={{ textAlign: "right", textDecoration: isRemoved ? "line-through" : "none" }}>{Number(item.price).toFixed(2)} грн</td>
                        <td style={{ textAlign: "right", textDecoration: isRemoved ? "line-through" : "none" }}>{item.quantity}</td>
                      </>
                    )}
                    <td className="font-medium" style={{ textAlign: "right" }}>
                      {isRemoved ? "0.00 грн" : `${(Number(item.price) * Number(item.quantity)).toFixed(2)} грн`}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                        {editingItems && !isRemoved && (
                          <button
                            onClick={() => saveItem(item.id)} disabled={savingItemId === item.id}
                            style={{ padding: 5, borderRadius: 6, background: "rgba(16,185,129,0.12)", color: "#059669", border: "none", cursor: "pointer", display: "flex" }}
                            title="Зберегти"
                          >
                            {savingItemId === item.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check size={14} />}
                          </button>
                        )}
                        {isRemoved ? (
                          <button
                            onClick={() => toggleItemActive(item.id, true)} disabled={savingItemId === item.id}
                            style={{ padding: 5, borderRadius: 6, background: "rgba(16,185,129,0.12)", color: "#059669", border: "none", cursor: "pointer", display: "flex" }}
                            title="Відновити товар"
                          >
                            {savingItemId === item.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw size={14} />}
                          </button>
                        ) : (
                          <button
                            onClick={() => setRemoveItemConfirm({ id: item.id, title: item.productTitle ?? `Товар #${item.product}` })}
                            disabled={savingItemId === item.id}
                            style={{ padding: 5, borderRadius: 6, background: "rgba(220,38,38,0.1)", color: "#dc2626", border: "none", cursor: "pointer", display: "flex" }}
                            title="Прибрати з замовлення"
                          >
                            <X size={14} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={4} className="font-semibold" style={{ textAlign: "right", borderBottom: "none" }}>Разом:</td>
                  <td className="font-bold text-lg" style={{ textAlign: "right", borderBottom: "none" }}>{orderTotal.toFixed(2)} грн</td>
                </tr>
              </tfoot>
            </table>
            </div>

            {/* Also flips editingItems on — a new line always starts at
                quantity 1, and without edit mode already active there was
                no way to correct that right after adding without a second,
                unrelated click on "Редагувати" first.
                Own horizontal padding here regardless of editingItems —
                CardContent's own padding is 0 while not editing (the
                table/cards above compensate for that themselves), which
                otherwise left this button flush against the card's edges. */}
            <div style={{ padding: editingItems ? 0 : "0 16px 16px" }}>
            {/* Adding new items is only offered while an order hasn't been
                paid yet (step -1 "Новий" or 0 "В роботі") — once step >= 1
                (Оплачено/Відправлено/Завершено), the customer already paid
                for a specific set of items, so appending more here without
                a corresponding payment/invoice adjustment would silently
                under-charge them. */}
            {step >= 1 ? (
              <p style={{ marginTop: 14, fontSize: 12.5, color: "var(--text-muted)", textAlign: "center" }}>
                Додавання товарів доступне лише до оплати замовлення.
              </p>
            ) : !showAddItem ? (
              <button
                onClick={() => { setShowAddItem(true); setEditingItems(true); }}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
                  width: "100%", marginTop: 14, padding: "14px", borderRadius: 10,
                  border: "2px dashed var(--border)", background: "transparent",
                  color: "var(--text-muted)", cursor: "pointer", fontSize: 13, fontWeight: 600,
                }}
              >
                <Plus size={16} /> Додати товар до замовлення
              </button>
            ) : (
              <div style={{ marginTop: 14, position: "relative" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Search size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                  <Input
                    autoFocus
                    value={itemSearch}
                    onChange={(e) => searchProducts(e.target.value)}
                    placeholder="Пошук товару за назвою або артикулом, щоб додати рядок…"
                  />
                  {itemSearching && <Loader2 className="h-4 w-4 animate-spin" style={{ flexShrink: 0 }} />}
                  <button
                    onClick={() => { setShowAddItem(false); setItemSearch(""); setItemSearchResults([]); }}
                    style={{ flexShrink: 0, background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", display: "flex", padding: 4 }}
                    title="Закрити"
                  >
                    <X size={16} />
                  </button>
                </div>
                {itemSearchResults.length > 0 && (
                  <div style={{ marginTop: 6, border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden" }}>
                    {itemSearchResults.map((p) => (
                      <button
                        key={p.id}
                        onClick={() => addItem(p)}
                        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", padding: "8px 12px", background: "var(--bg)", border: "none", borderBottom: "1px solid var(--border)", cursor: "pointer", textAlign: "left", fontSize: 13 }}
                      >
                        <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                          {p.img ? (
                            <img src={p.img} alt="" style={{ width: 28, height: 28, objectFit: "cover", borderRadius: 5, flexShrink: 0, background: "var(--bg-secondary)" }} />
                          ) : (
                            <div style={{ width: 28, height: 28, borderRadius: 5, flexShrink: 0, background: "var(--bg-secondary)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                              <Package size={12} color="var(--text-muted)" />
                            </div>
                          )}
                          <span>
                            {p.pcode && <span className="font-mono text-xs" style={{ color: "var(--text-muted)", marginRight: 8 }}>{p.pcode}</span>}
                            {p.title}
                          </span>
                        </span>
                        {/* products.price is a raw USD value (see addItem's
                            own comment — the server recomputes the real
                            грн price from this × the currency rate), but
                            this was rendering it bare with a "грн" suffix,
                            e.g. an $0.09 product shown as "0.09 грн" —
                            wildly wrong. Simplest correct fix: don't show
                            a price here at all. */}
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "#6366f1", fontWeight: 600, flexShrink: 0, marginLeft: 10 }}>
                          <Plus size={13} />
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-sm text-red-600">Повернення</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {order.returns?.length > 0 ? (
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              order.returns.map((ret: any) => (
                <div key={ret.id} className="border-b last:border-0 py-2 text-sm" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                  <div>
                    <span className="text-gray-500">#{ret.id}</span>{" "}
                    {ret.product ? (
                      <>
                        {ret.productUrl ? (
                          <a
                            href={ret.productUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ color: "inherit", textDecoration: "underline" }}
                          >
                            {ret.productTitle ?? `Товар #${ret.product}`}
                          </a>
                        ) : (
                          ret.productTitle ?? `Товар #${ret.product}`
                        )}
                        {ret.productPcode && <span className="font-mono text-xs text-gray-500"> ({ret.productPcode})</span>}
                        {" "}× {ret.qty}
                        {ret.refundAmount != null && (
                          <span style={{ fontWeight: 600, marginLeft: 6 }}>— до повернення {ret.refundAmount.toFixed(2)} грн</span>
                        )}
                      </>
                    ) : (ret.title ?? "")}
                    {ret.reason ? <> — {ret.reason}</> : null}
                    {" "}({formatDate(ret.date)})
                    <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 600, color: RETURN_STATUS_COLOR[ret.status ?? RETURN_STATUS.NEW] ?? "#6b7280" }}>
                      [{ret.status ?? RETURN_STATUS.NEW}]
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
                    {ret.restocked ? (
                      <span style={{ fontSize: 11, fontWeight: 600, color: "#059669", background: "rgba(16,185,129,0.1)", padding: "2px 8px", borderRadius: 6 }}>
                        Повернено на склад
                      </span>
                    ) : ret.status !== RETURN_STATUS.REJECTED && ret.status !== RETURN_STATUS.CANCELLED ? (
                      <button
                        onClick={() => setReturnStatus(ret.id, RETURN_STATUS.RECEIVED)}
                        style={{ fontSize: 11, fontWeight: 600, color: "#059669", background: "rgba(16,185,129,0.1)", padding: "2px 8px", borderRadius: 6, border: "none", cursor: "pointer" }}
                      >
                        Отримано на складі
                      </button>
                    ) : null}
                  </div>
                </div>
              ))
            ) : (
              <p style={{ fontSize: 13, color: "var(--text-muted)", margin: 0 }}>Повернень по цьому замовленню ще не було.</p>
            )}

            <div
              className="flex-col sm:flex-row sm:items-end"
              style={{ display: "flex", gap: 8, flexWrap: "wrap", paddingTop: 8, borderTop: "1px solid var(--border)" }}
            >
              {/* flex-basis/grow/shrink are Tailwind classes (sm: only),
                  not inline — the parent switches to flex-direction:column
                  on phone (flex-col above), where the main axis is
                  vertical, so an inline flex:"1 1 200px" here meant *200px
                  of height*, not width, leaving a huge empty gap below a
                  36px-tall closed select (confirmed live: 293×200 measured
                  for this wrapper with nothing in it but a one-line label
                  + select). Below `sm` this now just sizes to its content,
                  which is exactly what a stacked mobile layout needs. */}
              <div className="space-y-1 sm:flex-1 sm:basis-[200px] sm:min-w-0">
                <Label style={{ fontSize: 12 }}>Товар</Label>
                {/* A native <select>'s open dropdown is sized by the OS/
                    browser itself to fit its widest <option> text,
                    ignoring the select's own CSS width entirely — no
                    amount of styling the closed element fixes that
                    (confirmed live: the popup rendered ~2x the screen
                    width on a phone even after this select itself was
                    constrained to 100%). Radix's own Select doesn't have
                    that native-popup problem — its content is a normal,
                    CSS-styled div pinned to the trigger's own width (see
                    SelectContent's w-full min-w-[var(--radix-select-trigger-width)]
                    in components/ui/select.tsx), same component already
                    used for "Статус" above. */}
                <Select
                  value={returnProduct || "__empty__"}
                  onValueChange={(v) => setReturnProduct(v === "__empty__" ? "" : v)}
                >
                  <SelectTrigger style={{ height: 36 }}>
                    <SelectValue placeholder="Оберіть товар…" />
                  </SelectTrigger>
                  <SelectContent>
                    {/* Removed lines are excluded — a return only makes
                        sense for something that was actually shipped. */}
                    {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
                    {activeItems.map((item: any) => (
                      <SelectItem key={item.id} value={String(item.product)}>
                        {item.productTitle ?? `Товар #${item.product}`} (замовлено {item.quantity})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1 w-full sm:w-auto">
                <Label style={{ fontSize: 12 }}>К-сть</Label>
                <Input type="number" min={1} value={returnQty} onChange={(e) => setReturnQty(e.target.value)} className="w-full sm:w-20" />
              </div>
              <div className="space-y-1" style={{ flex: 1, minWidth: 160 }}>
                <Label style={{ fontSize: 12 }}>Причина</Label>
                <Input value={returnReason} onChange={(e) => setReturnReason(e.target.value)} placeholder="напр. брак" />
              </div>
              <Button onClick={submitReturn} disabled={submittingReturn} variant="outline" className="w-full sm:w-auto">
                {submittingReturn ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Plus className="h-4 w-4 mr-1" />}
                Оформити повернення
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>

      {removeItemConfirm && (
        <ConfirmDialog
          message={`Прибрати «${removeItemConfirm.title}» із замовлення?`}
          subMessage="Товар лишиться в історії замовлення (закреслений, сума 0) і звільнить зарезервовану кількість на складі. Це можна скасувати кнопкою відновлення."
          destructive
          confirmLabel="Прибрати"
          onConfirm={() => toggleItemActive(removeItemConfirm.id, false)}
          onCancel={() => setRemoveItemConfirm(null)}
        />
      )}

      {showGuestCheckoutWarning && (
        <ConfirmDialog
          message="Замовлення без реєстрації — email клієнта відсутній"
          subMessage={`Це замовлення оформлене без реєстрації: адреса ${GUEST_CHECKOUT_EMAIL} — спільна технічна адреса сайту, а не адреса клієнта, тож автоматичний лист із рахунком надіслано НЕ буде. Перевірте ім'я/телефон клієнта нижче і зателефонуйте, перш ніж опрацьовувати замовлення.`}
          confirmLabel="Все одно опрацювати"
          onConfirm={openStockConfirm}
          onCancel={() => setShowGuestCheckoutWarning(false)}
        />
      )}

      {showForceDiscountConfirm && (
        <ConfirmDialog
          message={`Примусово застосувати знижку ${discountInput}% до КОЖНОГО товару?`}
          subMessage="Це перезапише ціну кожної позиції цією %%, навіть якщо товар має власну категорійну/оптову знижку (наприклад -20% від 1000 шт.) — та знижка буде проігнорована для всього замовлення. Рахунок і накладна одразу надішлються повторно з новими цінами. Товари зі вже вручну зміненою ціною не торкаються."
          destructive
          confirmLabel="Застосувати примусово"
          onConfirm={forceApplyDiscount}
          onCancel={() => setShowForceDiscountConfirm(false)}
        />
      )}
    </>
  );
}

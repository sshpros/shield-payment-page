import { createClient } from "@supabase/supabase-js";

export default async function handler(req, res) {
const url = new URL(req.url, `https://${req.headers.host}`);
const invoiceId = url.searchParams.get("invoice_id");

if (!invoiceId) {
  return res.status(400).send("Missing invoice_id");
}
// Invoice ids are UUIDs. Anything else never reaches the lookup, where "%"
// or "_" would make the case-insensitive match a pattern match.
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(invoiceId)) {
  res.setHeader("Content-Type", "text/html");
  return res.status(404).send(notFoundHtml());
}

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const nmiPublicKey = process.env.NMI_PUBLIC_KEY || "checkout_public_Ahqyu2pp5FfRv892dFjB7Yy6JS53CD4A";
// Canonical brand mark = the 3D shield WITH the SHIELD wordmark.
const companyLogoUrl = process.env.COMPANY_LOGO_URL || "https://fzzpdojbuwgmylmadupm.supabase.co/storage/v1/object/public/public-assets/brand/shield-mark-v2.png"; // shield only — the page prints "Shield Low Voltage" right under it
const supabase = createClient(supabaseUrl, supabaseKey);

if (!nmiPublicKey) {
  res.setHeader("Content-Type", "text/html");
  return res.status(500).send("<h1>Payment configuration error: NMI_PUBLIC_KEY not set</h1>");
}

const { data: invoice, error } = await supabase
  .from("invoices")
  .select("*")
  .ilike("id", invoiceId)
  .single();

if (error || !invoice) {
  res.setHeader("Content-Type", "text/html");
  return res.status(404).send(notFoundHtml());
}

// --- Amount calculations ---
const isDepositInvoice = invoice.is_deposit_invoice || false;
const depositRequired = Number(invoice.deposit_required_amount || 0);
const fullInvoiceTotal = Number(invoice.total_amount || 0);
const paymentsMade = Number(invoice.payments_made || invoice.total_paid || 0);
const subtotal = Number(invoice.subtotal || 0);
const taxAmount = Number(invoice.tax_amount || 0);
const depositAmount = Number(invoice.deposit_amount || 0);
const depositPaid = invoice.deposit_paid || false;

// Phase 2 single invoices are deposit-flagged with the FULL job total: once the
// deposit is in, the REMAINING BALANCE is due (the old rule treated any deposit
// invoice as deposit-only, so a paid deposit rendered "Paid in Full" while half
// the job was still owed). Legacy deposit-only slices (total == deposit) keep
// the old behavior.
const isLegacyDepositOnly =
  isDepositInvoice && fullInvoiceTotal <= depositRequired + 0.01;
// Multi-Pay (in-house financing): the "deposit" is the first of N monthly
// installments — relabel accordingly. Remaining installments auto-charge.
const multiPayMonths = Number(invoice.multi_pay_months || 0);
const financingCharge = Number(invoice.financing_charge_amount || 0);
const financingPct = Number(invoice.financing_charge_percent || 0);
// Deposit + balance Multi-Pay: the deposit is a normal deposit (not
// installment #1) and the plan finances the balance over all N months.
const mpAfterDeposit = multiPayMonths > 0 && invoice.multi_pay_after_deposit === true;
const mpBalanceInstallment = mpAfterDeposit
  ? Math.round((Math.max(0, fullInvoiceTotal - depositRequired) / multiPayMonths) * 100) / 100
  : 0;
const depositStillOwed = Math.max(0, depositRequired - paymentsMade);
const fullAmountDue = isDepositInvoice && depositRequired > 0
  ? (isLegacyDepositOnly || depositStillOwed > 0.01
      ? depositStillOwed
      : Math.max(0, fullInvoiceTotal - paymentsMade))
  : Number(invoice.balance_due || 0);
// Partial request (2026-11-07): the office can ask for part of the balance
// now (e.g. half in November, half in December) on the same invoice. Only
// once any deposit is in; process-payment clears it after a charge.
const requestedNow = Number(invoice.requested_payment_amount || 0);
const isPartialRequest = requestedNow > 0.005
  && requestedNow < fullAmountDue - 0.005
  && !(isDepositInvoice && depositStillOwed > 0.01);
const amountDue = isPartialRequest ? Math.round(requestedNow * 100) / 100 : fullAmountDue;
const remainingAfter = Math.max(0, fullAmountDue - amountDue);
const money = (n) => Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const balanceDue = money(amountDue);
// Machine-facing amount for CollectJS wallet config — Apple/Google Pay reject
// comma-formatted prices ("1,609.60"); display strings must never reach it.
const balanceDueRaw = amountDue.toFixed(2);

// Paid invoices render the full invoice (items, totals, payments) with a Paid
// badge and a save-as-PDF button in place of the pay form. They used to show
// only "Paid in Full", so customers opening past invoices from their account
// page saw no detail at all (Kyle, 2026-10-02).
const isPaidInFull = amountDue <= 0.005;

const processUrl = `${supabaseUrl}/functions/v1/process-payment`;
// HTML-attribute and script-literal forms of the customer fields. Names and
// addresses are typed by staff and customers, so they're escaped for the
// context they land in, never pasted raw.
const customerNameAttr = escapeHtml(invoice.customer_name || "");
const customerAddressAttr = escapeHtml(invoice.customer_address || "");
const jsStr = (s) => JSON.stringify(String(s || "")).replace(/</g, "\\u003c");

// --- Line items ---
let lineItems = [];
try {
  if (Array.isArray(invoice.line_items)) {
    lineItems = invoice.line_items;
  } else if (typeof invoice.line_items === "string" && invoice.line_items.length > 0) {
    lineItems = JSON.parse(invoice.line_items);
  }
} catch (e) {
  lineItems = [];
}

const sortedItems = [...lineItems].sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));

// Dispatch is stored on the invoice (not as a line item) and is already in `subtotal`.
// Surface it in the breakdown so the items visibly sum to the subtotal: as its own
// "Dispatch" row when itemized, or folded into the labor line when bundled.
const dispatchFee = Number(invoice.dispatch_fee || 0);
// Direct dispatch discount (2026-09-14): render like any discounted line —
// gross struck through, net charged. Stored totals are already net.
const dispatchDiscount = Math.min(Number(invoice.dispatch_discount_amount || 0), dispatchFee);
const netDispatch = Math.max(0, dispatchFee - dispatchDiscount);
const dispatchItemized = invoice.dispatch_itemized !== false; // default true
const displayItems = [...sortedItems];
if (dispatchFee > 0) {
  if (dispatchItemized) {
    displayItems.push({ description: "Dispatch", quantity: 1, unit_price: dispatchFee, discount_amount: dispatchDiscount });
  } else {
    const laborIdx = displayItems.findIndex(it => String(it.category || "").toLowerCase() === "labor");
    if (laborIdx >= 0) {
      const it = displayItems[laborIdx];
      const base = Number(it.quantity || 1) * Number(it.unit_price || it.unitPrice || 0);
      displayItems[laborIdx] = {
        ...it,
        __bundledAmount: base + netDispatch,
        __bundledLabel: (it.description || it.name || "Labor") + " + dispatch",
      };
    } else {
      displayItems.push({ description: "Labor & Dispatch", quantity: 1, unit_price: netDispatch });
    }
  }
}

// Invoice notes (e.g. "Covers September and October 2026"): the office writes
// them for the customer, so they belong on the page, not just the PDF
// (Kyle, 2026-10-07: Destination Homes' two-month note was nowhere to be seen).
const invoiceNotes = String(invoice.notes || "").trim();
const notesHtml = invoiceNotes
  ? `<div class="invoice-notes"><div class="invoice-notes-title">Notes</div><div class="invoice-notes-body">${escapeHtml(invoiceNotes).replace(/\n/g, "<br>")}</div></div>`
  : "";

const lineItemsHtml = displayItems.length > 0
  ? `<div class="line-items-section">
       <div class="line-items-title">${isPaidInFull ? "Invoice items" : "What you're paying for"}</div>
       <div class="line-items-header">
         <span>Description</span>
         <span>Amount</span>
       </div>
       ${displayItems.map(item => {
         const desc = escapeHtml(item.__bundledLabel || item.description || item.name || "Item");
         const qty = Number(item.quantity || 1);
         const unitPrice = Number(item.unit_price || item.unitPrice || 0);
         const isBundled = item.__bundledAmount != null;
         const isRecurring = item.is_recurring === true;
         // Per-line discounts were ignored here, so a fully-discounted $450
         // labor line still displayed $450 and the items didn't sum to the
         // subtotal — customers read the gap as being overcharged (Price
         // Jenkins, 2026-08-12). Match the estimate page: net amount, with the
         // original struck through and the saving called out.
         const gross = qty * unitPrice;
         const discount = Math.max(0, Math.min(Number(item.discount_amount || 0), gross));
         const net = isBundled ? item.__bundledAmount : Math.max(0, gross - discount);
         const amount = money(net);
         const qtyLabel = (qty !== 1 && !isBundled) ? `<div class="line-item-qty">Qty ${qty} &times; $${money(unitPrice)}${isRecurring ? '/mo' : ''}</div>` : '';
         const recurringTag = isRecurring
           ? `<div class="line-item-qty" style="color:var(--accent);font-weight:600;">Monthly service &mdash; billed separately</div>`
           : '';
         const struck = discount > 0.005
           ? `<div class="line-item-qty" style="text-decoration:line-through;">$${money(gross)}</div>`
           : '';
         const saved = discount > 0.005
           ? `<div class="line-item-qty" style="color:var(--green);font-weight:600;">You save $${money(discount)}</div>`
           : '';
         return `<div class="line-item-row">
           <div class="line-item-desc">
             <div class="line-item-name">${desc}</div>
             ${qtyLabel}
             ${recurringTag}
             ${saved}
           </div>
           <div class="line-item-amount">${struck}$${amount}${isRecurring ? '<span style="font-size:11px;color:var(--text-3);">/mo</span>' : ''}</div>
         </div>`;
       }).join('')}
     </div>`
  : '';

// --- Payments made (itemized from the payments table — source of truth) ---
let invoicePayments = [];
try {
  const { data: pmts } = await supabase
    .from("payments")
    .select("amount, payment_type, label, payment_date")
    // ilike, and against the CANONICAL invoice.id — not the raw URL param.
    // The invoice lookup above is already case-insensitive, so a link whose
    // uuid case differed from the stored rows fetched the invoice fine but
    // silently returned zero payments, collapsing the itemized history into
    // the aggregate fallback (Kyle, 2026-08-17).
    .ilike("invoice_id", invoice.id)
    .order("payment_date", { ascending: true });
  invoicePayments = pmts || [];
} catch (e) { invoicePayments = []; }

function fmtPayDate(s) {
  if (!s) return "";
  try { return new Date(s).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }); }
  catch { return ""; }
}

// Per-invoice opt-in (invoices.itemize_payment_history): progress-billed jobs
// list every payment with its date; everything else keeps the compact summary.
const itemizePayments = invoice.itemize_payment_history === true;
const showItemizedPayments = itemizePayments && invoicePayments.length > 0;

// Itemized list of each payment (label or type + date). Falls back to the aggregate
// "Payments Made" line when not itemizing or when the table has no rows yet.
const paymentsListHtml = showItemizedPayments
  ? invoicePayments.map(p => {
      const amt = Number(p.amount || 0);
      const isRefund = (p.payment_type || "") === "Refund";
      const name = (p.label && p.label.trim()) ? p.label : (p.payment_type || "Payment");
      const d = fmtPayDate(p.payment_date);
      return `<div class="amount-row"><span class="label">${escapeHtml(name)}${d ? ` &middot; ${d}` : ""}</span><span class="value" style="color:var(--green)">${isRefund ? "+" : "&#8722;"}$${money(Math.abs(amt))}</span></div>`;
    }).join("")
  : (paymentsMade > 0 ? `<div class="amount-row"><span class="label">Payments Made</span><span class="value" style="color:var(--green)">&#8722;$${money(paymentsMade)}</span></div>` : "");

// --- Summary rows ---
// Global discount: invoice.subtotal is ALREADY net of it. Show the customer the
// PRE-discount subtotal and an explicit green discount row so the line items,
// subtotal, and total visibly reconcile (hidden discounts read as errors).
const discountPct = Number(invoice.global_discount_percent || 0);
let effDiscount = Number(invoice.global_discount_amount || 0);
if (effDiscount <= 0.005 && discountPct > 0) {
  // Percent-based discounts may not carry a resolved dollar amount — derive it
  // from the non-recurring line items (the same base the app applies it to).
  const lineSum = sortedItems
    .filter((li) => li.is_recurring !== true)
    .reduce((s, li) => s + (Number(li.total) || (Number(li.quantity) || 0) * (Number(li.unit_price) || 0) - (Number(li.discount_amount) || 0)), 0);
  effDiscount = Math.round(lineSum * discountPct) / 100;
}
const discountReason = String(invoice.discount_reason || "").trim();
const discountRowsHtml = effDiscount > 0.005
  ? `<div class="amount-row"><span class="label" style="color:var(--green)">Discount${discountReason ? ` (${escapeHtml(discountReason)})` : ""}</span><span class="value" style="color:var(--green)">&#8722;$${money(effDiscount)}</span></div>`
  : "";
const preDiscountSubtotal = subtotal + effDiscount;
// Financing: a real charge renders as its own untaxed row; a Multi-Pay plan at
// 0% renders a green value-add row instead (Kyle: make 0% a clear Value Add).
const financingRowHtml = financingCharge > 0.005
  ? `<div class="amount-row"><span class="label">Financing Charge (${financingPct}%)</span><span class="value">$${money(financingCharge)}</span></div>`
  : (multiPayMonths > 0
      ? `<div class="amount-row"><span class="label" style="color:var(--green);font-weight:700">0% Financing &#10003;</span><span class="value" style="color:var(--green)">$0.00</span></div>`
      : '');
const partialBeforeHtml = isPartialRequest ? `
    <div class="amount-row">
      <span class="label">Total Balance</span>
      <span class="value">$${money(fullAmountDue)}</span>
    </div>` : '';
const partialAfterHtml = isPartialRequest ? `
    <div class="amount-row" style="font-size:13px;opacity:0.8">
      <span class="label">Remaining after this payment</span>
      <span class="value">$${money(remainingAfter)}</span>
    </div>` : '';
let summaryRowsHtml = '';
if (isDepositInvoice) {
  summaryRowsHtml = `
    ${preDiscountSubtotal > 0 ? `<div class="amount-row"><span class="label">Subtotal</span><span class="value">$${money(preDiscountSubtotal)}</span></div>` : ''}
    ${discountRowsHtml}
    ${taxAmount > 0 ? `<div class="amount-row"><span class="label">Tax</span><span class="value">$${money(taxAmount)}</span></div>` : ''}
    ${financingRowHtml}
    <div class="amount-row">
      <span class="label">Invoice Total (full scope)</span>
      <span class="value">$${money(fullInvoiceTotal)}</span>
    </div>
    <div class="amount-row deposit-note">
      <span class="label">${multiPayMonths > 0 && !mpAfterDeposit
        ? (depositStillOwed > 0.01 ? `First Installment (1 of ${multiPayMonths})` : 'First Installment Received &#10003;')
        : (depositStillOwed > 0.01 ? 'Deposit Required' : 'Deposit Received &#10003;')}</span>
      <span class="value">$${money(depositRequired)}</span>
    </div>
    ${mpAfterDeposit ? `<div class="amount-row" style="font-size:12px;opacity:0.75"><span class="label">Multi-Pay plan</span><span class="value">Balance in ${multiPayMonths} monthly payments of $${money(mpBalanceInstallment)} &#8212; auto-charged to your card starting next month</span></div>` : ''}
    ${multiPayMonths > 0 && !mpAfterDeposit ? `<div class="amount-row" style="font-size:12px;opacity:0.75"><span class="label">Multi-Pay plan</span><span class="value">${multiPayMonths} monthly payments &#8212; remaining installments auto-charge to your card</span></div>` : ''}
    ${paymentsListHtml}
    ${partialBeforeHtml}
    <div class="amount-row total">
      <span class="label">${isPaidInFull ? 'Balance' : isPartialRequest ? 'Payment Requested Now' : 'Balance Due Now'}</span>
      <span class="value">${isPaidInFull ? 'Paid in Full &#10003;' : '$' + balanceDue}</span>
    </div>
    ${partialAfterHtml}
  `;
} else {
  summaryRowsHtml = `
    ${preDiscountSubtotal > 0 ? `<div class="amount-row"><span class="label">Subtotal</span><span class="value">$${money(preDiscountSubtotal)}</span></div>` : ''}
    ${discountRowsHtml}
    ${taxAmount > 0 ? `<div class="amount-row"><span class="label">Tax</span><span class="value">$${money(taxAmount)}</span></div>` : ''}
    ${financingRowHtml}
    <div class="amount-row">
      <span class="label">Invoice Total</span>
      <span class="value">$${money(fullInvoiceTotal)}</span>
    </div>
    ${depositAmount > 0 && !showItemizedPayments ? `<div class="amount-row"><span class="label">Deposit</span><span class="value" style="color: ${depositPaid ? 'var(--green)' : 'var(--amber)'}">${depositPaid ? '&#8722;' : ''}$${money(depositAmount)}${depositPaid ? ' &#10003;' : ' (unpaid)'}</span></div>` : ''}
    ${paymentsListHtml}
    ${partialBeforeHtml}
    <div class="amount-row total">
      <span class="label">${isPaidInFull ? 'Balance' : isPartialRequest ? 'Payment Requested Now' : 'Amount Due'}</span>
      <span class="value">${isPaidInFull ? 'Paid in Full &#10003;' : '$' + balanceDue}</span>
    </div>
    ${partialAfterHtml}
  `;
}

const depositSatisfied = isDepositInvoice && depositStillOwed <= 0.01;
const statusLabel = isPaidInFull ? 'Paid' : isDepositInvoice
  ? (multiPayMonths > 0
      ? (depositSatisfied ? 'Multi-Pay Active' : mpAfterDeposit ? 'Deposit Due' : 'First Installment Due')
      : (depositSatisfied ? 'Balance Due' : 'Deposit Due'))
  : (depositPaid ? 'Deposit Paid' : 'Payment Due');
const statusClass = isPaidInFull ? 'status-paid' : isDepositInvoice ? (depositSatisfied ? 'status-partial' : 'status-deposit') : (depositPaid ? 'status-partial' : 'status-pending');

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#121217">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">
<title>Shield Low Voltage — Payment</title>
<link rel="icon" href="/favicon.ico" sizes="any"><link rel="icon" type="image/png" href="/favicon.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>
/* ---- Theme tokens — same block as the estimate page (mirrors the app's ShieldTheme).
   Dark first; light variants under prefers-color-scheme. The page follows the device. */
:root {
  color-scheme: dark;
  --bg: #121217; --card: #1c1c24; --surface-1: rgba(255,255,255,.03); --surface-2: rgba(255,255,255,.05);
  --input-bg: rgba(255,255,255,.06); --border: rgba(255,255,255,.08); --border-soft: rgba(255,255,255,.05); --border-strong: rgba(255,255,255,.16);
  --text: #f4f5f7; --text-2: #c7cddb; --text-3: #a6abb3; --text-dim: var(--text-3);
  --accent: #1a59c4; --on-accent: #ffffff; --link: #6badff; --blue: #6badff; --violet: #b48cf0;
  --green: #3fd39a; --amber: #f2bf3a; --orange: #f29933; --red: #f07070;
  --shadow: 0 20px 60px rgba(0,0,0,.5);
}
@media (prefers-color-scheme: light) {
  :root {
    color-scheme: light;
    --bg: #ffffff; --card: #f2f2f7; --surface-1: rgba(0,0,0,.03); --surface-2: rgba(0,0,0,.05);
    --input-bg: rgba(118,118,128,.12); --border: rgba(0,0,0,.1); --border-soft: rgba(0,0,0,.07); --border-strong: rgba(0,0,0,.18);
    --text: #1a294d; --text-2: #2f3646; --text-3: #666b73; --text-dim: #8a8f98;
    --accent: #1a59c4; --on-accent: #ffffff; --link: #2e7af2; --blue: #1a59c4; --violet: #6d3fc7;
    --green: #1f8f5f; --amber: #b06e00; --orange: #c2600f; --red: #c43c3c;
    --shadow: 0 12px 40px rgba(26,41,77,.12);
  }
}
* { margin: 0; padding: 0; box-sizing: border-box; }
body {
font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif;
background: var(--bg);
color: var(--text);
min-height: 100vh;
display: flex;
flex-direction: column;
align-items: center;
padding: 20px;
}
.header { text-align: center; margin: 40px 0 32px; }
.company-logo { width: 80px; height: 80px; object-fit: contain; margin: 0 auto 12px; display: block; filter: drop-shadow(0 8px 24px rgba(59,130,246,0.35)); }
.logo-fallback { width: 56px; height: 56px; background: linear-gradient(135deg, #1a5fc7, #3b82f6); border-radius: 14px; display: flex; align-items: center; justify-content: center; margin: 0 auto 16px; box-shadow: 0 8px 32px rgba(59,130,246,0.3); }
.logo-fallback svg { width: 28px; height: 28px; fill: var(--text); }
.header h1 { font-size: 24px; font-weight: 700; letter-spacing: -0.3px; }
.header p { font-size: 14px; color: var(--text-3); margin-top: 4px; }
.container { background: var(--card); border-radius: 20px; border: 1px solid var(--border); padding: 0; max-width: 460px; width: 100%; overflow: visible; box-shadow: var(--shadow); }
.invoice-section { padding: 24px 24px 20px; border-bottom: 1px solid var(--border); }
.invoice-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; }
.invoice-number { font-size: 13px; color: var(--text-3); font-weight: 500; letter-spacing: 0.5px; text-transform: uppercase; }
.invoice-status { font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 20px; }
.status-pending { background: rgba(234,179,8,0.15); color: var(--amber); }
.status-partial { background: rgba(59,130,246,0.15); color: var(--blue); }
.status-deposit { background: rgba(249,115,22,0.15); color: var(--orange); }
.customer-name { font-size: 18px; font-weight: 600; margin-bottom: 16px; letter-spacing: -0.2px; }

.invoice-notes { margin-bottom: 16px; padding: 12px 14px; background: var(--surface-1); border: 1px solid var(--border-soft); border-radius: 12px; }
.invoice-notes-title { font-size: 11px; font-weight: 600; color: var(--text-3); letter-spacing: 0.5px; text-transform: uppercase; margin-bottom: 6px; }
.invoice-notes-body { font-size: 14px; line-height: 1.5; color: var(--text); }
.line-items-section { margin-bottom: 16px; background: var(--surface-1); border: 1px solid var(--border-soft); border-radius: 12px; overflow: hidden; }
.line-items-title { padding: 12px 14px 6px; font-size: 13px; font-weight: 600; color: var(--text); }
.line-items-header { display: flex; justify-content: space-between; padding: 8px 14px; background: var(--surface-1); font-size: 11px; font-weight: 600; color: var(--text-3); letter-spacing: 0.5px; text-transform: uppercase; border-bottom: 1px solid var(--border-soft); border-top: 1px solid var(--border-soft); }
.line-item-row { display: flex; justify-content: space-between; align-items: flex-start; padding: 12px 14px; gap: 12px; border-bottom: 1px solid var(--border-soft); }
.line-item-row:last-child { border-bottom: none; }
.line-item-desc { flex: 1; min-width: 0; }
.line-item-name { font-size: 14px; color: var(--text); line-height: 1.3; }
.line-item-qty { font-size: 12px; color: var(--text-3); margin-top: 2px; }
.line-item-amount { font-size: 14px; font-weight: 600; color: var(--text); white-space: nowrap; }

.amount-grid { display: grid; gap: 10px; }
.amount-row { display: flex; justify-content: space-between; align-items: center; padding: 10px 14px; background: var(--surface-1); border-radius: 10px; }
.amount-row .label { font-size: 14px; color: var(--text-3); }
.amount-row .value { font-size: 14px; font-weight: 600; }
.amount-row.total { background: linear-gradient(135deg, rgba(59,130,246,0.12), rgba(59,130,246,0.06)); border: 1px solid rgba(59,130,246,0.2); }
.amount-row.total .value { color: var(--blue); font-size: 22px; font-weight: 700; }
.amount-row.deposit-note { background: linear-gradient(135deg, rgba(249,115,22,0.1), rgba(249,115,22,0.04)); border: 1px solid rgba(249,115,22,0.18); }
.amount-row.deposit-note .label { color: var(--orange); font-weight: 600; }
.amount-row.deposit-note .value { color: var(--orange); }

.payment-section { padding: 24px; }
.status-paid { background: color-mix(in srgb, var(--green) 15%, transparent); color: var(--green); }
.paid-note { text-align: center; color: var(--green); font-weight: 600; font-size: 15px; margin-bottom: 14px; }
.print-btn { width: 100%; padding: 14px; background: transparent; color: var(--link); border: 1.5px solid var(--link); border-radius: 14px; font-size: 16px; font-weight: 600; cursor: pointer; }
@media print {
  :root { color-scheme: light; --bg: #fff; --card: #fff; --text: #111; --text-2: #333; --text-3: #555; --surface-1: #fff; --border: #ddd; --border-soft: #e5e5e5; --blue: #1a59c4; --green: #1f8f5f; }
  .payment-section, .footer { display: none !important; }
  body { background: #fff !important; }
}
.wallet-buttons { display: flex; flex-direction: column; gap: 10px; margin-bottom: 20px; }
.apple-pay-button { width: 100%; min-height: 40px; }
/* Google locks the Google Pay button's width/height (only border-radius is
   overridable via CSS), so it can't be stretched to full width like Apple Pay.
   Stacked layout + centering keeps it tidy; 12px radius matches Apple Pay. */
#google-pay-container { display: flex; justify-content: center; }
#google-pay-container button, #google-pay-container .gpay-button { border-radius: 12px !important; transform: scale(1.3); transform-origin: center; font-size: 16px !important; }
.wallet-divider { display: flex; align-items: center; gap: 12px; margin: 16px 0; color: var(--text-3); font-size: 13px; }
.wallet-divider::before, .wallet-divider::after { content: ''; flex: 1; height: 1px; background: var(--border); }
.method-toggle { display: flex; gap: 8px; margin-bottom: 24px; background: var(--surface-2); border-radius: 12px; padding: 4px; }
.method-btn { flex: 1; padding: 10px; border: none; border-radius: 10px; font-size: 14px; font-weight: 600; cursor: pointer; transition: all 0.25s ease; background: transparent; color: var(--text-3); display: flex; align-items: center; justify-content: center; gap: 6px; }
.method-btn.active { background: linear-gradient(135deg, #1a5fc7, #3b82f6); color: var(--text); box-shadow: 0 4px 12px rgba(59,130,246,0.3); }
.method-btn svg { width: 18px; height: 18px; fill: currentColor; }
.fields-group { display: none; }
.fields-group.active { display: block; }
.field-label { font-size: 12px; color: var(--text-3); margin-bottom: 6px; display: block; font-weight: 500; letter-spacing: 0.3px; text-transform: uppercase; }
.collect-field { background: var(--surface-2); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; margin-bottom: 16px; min-height: 48px; transition: border-color 0.2s ease; }
.collect-field:focus-within { border-color: rgba(59,130,246,0.5); box-shadow: 0 0 0 3px rgba(59,130,246,0.1); }
.collect-field iframe { width: 100% !important; min-height: 24px !important; }
.row-2 { display: flex; gap: 12px; }
.row-2 > div { flex: 1; }
.vault-info { display: flex; align-items: center; gap: 10px; margin-bottom: 20px; padding: 12px 14px; background: rgba(59,130,246,0.06); border: 1px solid rgba(59,130,246,0.12); border-radius: 10px; }
.vault-info svg { width: 16px; height: 16px; fill: var(--blue); flex-shrink: 0; }
.vault-info span { font-size: 13px; color: var(--text-3); }
#pay-btn { width: 100%; padding: 16px; background: linear-gradient(135deg, #1a5fc7, #3b82f6); color: var(--text); border: none; border-radius: 14px; font-size: 17px; font-weight: 600; cursor: pointer; transition: all 0.2s ease; box-shadow: 0 8px 24px rgba(59,130,246,0.3); letter-spacing: -0.2px; }
#pay-btn:hover { transform: translateY(-1px); box-shadow: 0 12px 32px rgba(59,130,246,0.4); }
#pay-btn:active { transform: translateY(0); }
#pay-btn:disabled { opacity: 0.5; cursor: not-allowed; transform: none; box-shadow: none; }
/* Rotating glow ring — the ONE showpiece on this page. @property lets the
   conic angle animate (Safari 16.4+); older browsers just show the plain
   button. Wrapper radius 16 = button 14 + 2px ring (concentric-corner rule). */
@property --glow-angle { syntax: '<angle>'; initial-value: 0deg; inherits: false; }
#pay-btn-wrap { position: relative; border-radius: 16px; isolation: isolate; }
#pay-btn-wrap::before, #pay-btn-wrap::after {
  content: ""; position: absolute; inset: -2px; z-index: -1; border-radius: 16px;
  background: conic-gradient(from var(--glow-angle), #1a5fc7, #7db8ff, #3b82f6, #b7d7ff, #1a5fc7);
  animation: glow-rotate 3.5s linear infinite;
}
#pay-btn-wrap::after { filter: blur(16px); opacity: 0.5; }
#pay-btn-wrap:has(#pay-btn:disabled)::before, #pay-btn-wrap:has(#pay-btn:disabled)::after { animation: none; opacity: 0; }
@keyframes glow-rotate { to { --glow-angle: 360deg; } }
@media (prefers-reduced-motion: reduce) {
  #pay-btn-wrap::before, #pay-btn-wrap::after { animation: none; }
}
#status { text-align: center; margin-top: 16px; font-size: 14px; min-height: 20px; }
.success { color: var(--green); }
.error { color: var(--red); }
.processing { color: var(--amber); }
.footer { text-align: center; margin-top: 24px; font-size: 12px; color: var(--text-dim); }
.footer svg { width: 14px; height: 14px; fill: var(--text-dim); vertical-align: -2px; margin-right: 4px; }
.success-container { padding: 48px 24px; text-align: center; }
.success-icon { width: 64px; height: 64px; background: rgba(34,197,94,0.12); border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 20px; }
.success-icon svg { width: 32px; height: 32px; fill: var(--green); }
</style>
</head>
<body>

<div class="header">
${companyLogoUrl
? '<img src="' + companyLogoUrl + '" alt="Shield Low Voltage" class="company-logo" />'
: '<div class="logo-fallback"><svg viewBox="0 0 24 24"><path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm-1 6h2v2h-2V7zm0 4h2v6h-2v-6z"/></svg></div>'
}
<h1>Shield Low Voltage</h1>
<p>Secure Payment Portal</p>
</div>

<div class="container">
<div class="invoice-section">
<div class="invoice-header">
<span class="invoice-number">Invoice ${invoice.invoice_number || invoiceId.slice(0, 8).toUpperCase()}</span>
<span class="invoice-status ${statusClass}">${statusLabel}</span>
</div>
<div class="customer-name">${escapeHtml(invoice.customer_name || 'Customer')}</div>
${lineItemsHtml}
${notesHtml}
<div class="amount-grid">
${summaryRowsHtml}
</div>
</div>

<!--PAY-START-->
<div class="payment-section">
<div class="wallet-buttons">
<div id="apple-pay-container" class="apple-pay-button"></div>
<div id="google-pay-container" class="apple-pay-button"></div>
</div>
<div class="wallet-divider" id="wallet-divider" style="display:none;">or pay with</div>

<div class="method-toggle">
<button class="method-btn active" id="card-tab" onclick="switchMethod('card')">
  <svg viewBox="0 0 24 24"><path d="M20 4H4c-1.11 0-2 .89-2 2v12c0 1.11.89 2 2 2h16c1.11 0 2-.89 2-2V6c0-1.11-.89-2-2-2zm0 14H4v-6h16v6zm0-10H4V6h16v2z"/></svg>
  Credit Card
</button>
<button class="method-btn" id="ach-tab" onclick="switchMethod('ach')">
  <svg viewBox="0 0 24 24"><path d="M4 10h3v7H4zm6.5 0h3v7h-3zM2 19h20v3H2zm15-9h3v7h-3zm-5-9L2 6v2h20V6z"/></svg>
  Bank Account
</button>
</div>

<div id="card-fields" class="fields-group active">
<label class="field-label">Card Number</label>
<div id="ccnumber" class="collect-field"></div>
<div class="row-2">
  <div>
    <label class="field-label">Expiration</label>
    <div id="ccexp" class="collect-field"></div>
  </div>
  <div>
    <label class="field-label">CVV</label>
    <div id="cvv" class="collect-field"></div>
  </div>
</div>
</div>

<div id="ach-fields" class="fields-group">
<label class="field-label">Account Holder Name</label>
<div id="checkname" class="collect-field"></div>
<label class="field-label">Routing Number</label>
<div id="checkaba" class="collect-field"></div>
<label class="field-label">Account Number</label>
<div id="checkaccount" class="collect-field"></div>
</div>

<div style="margin-top:16px;">
<label style="display:flex;align-items:center;gap:8px;font-size:14px;color:var(--text);cursor:pointer;">
<input type="checkbox" id="billing-same" checked onchange="toggleBilling()" style="width:18px;height:18px;accent-color:var(--accent);">
Billing name &amp; address same as service
</label>
<div id="billing-fields" style="display:none;margin-top:12px;">
<label class="field-label">Billing Name (as on card)</label>
<input type="text" id="billing-name" value="${customerNameAttr}" style="width:100%;background:var(--input-bg);border:1px solid var(--border-strong);border-radius:10px;padding:12px;color:var(--text);font-size:15px;margin-bottom:10px;">
<label class="field-label">Billing Address</label>
<input type="text" id="billing-address" value="${customerAddressAttr}" style="width:100%;background:var(--input-bg);border:1px solid var(--border-strong);border-radius:10px;padding:12px;color:var(--text);font-size:15px;margin-bottom:10px;">
<div style="display:flex;gap:8px;">
<input type="text" id="billing-city" placeholder="City" style="flex:2;min-width:0;background:var(--input-bg);border:1px solid var(--border-strong);border-radius:10px;padding:12px;color:var(--text);font-size:15px;">
<input type="text" id="billing-state" placeholder="State" style="flex:1;min-width:0;background:var(--input-bg);border:1px solid var(--border-strong);border-radius:10px;padding:12px;color:var(--text);font-size:15px;">
<input type="text" id="billing-zip" placeholder="ZIP" style="flex:1;min-width:0;background:var(--input-bg);border:1px solid var(--border-strong);border-radius:10px;padding:12px;color:var(--text);font-size:15px;">
</div>
</div>
</div>

<div class="vault-info">
<svg viewBox="0 0 24 24"><path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.89 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1s3.1 1.39 3.1 3.1v2z"/></svg>
<span>Your payment method will be securely saved for future billing.</span>
</div>

<div id="pay-btn-wrap">
<button id="pay-btn" onclick="submitPayment()" disabled>
Pay $${balanceDue}
</button>
</div>
<div id="status"></div>
</div>
<!--PAY-END-->
</div>

<div class="footer">
<svg viewBox="0 0 24 24"><path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.89 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1s3.1 1.39 3.1 3.1v2z"/></svg>
Secured by NMI &bull; PCI-DSS Compliant
</div>

<!--SCRIPT-START-->
<script src="https://secure.nmi.com/token/Collect.js"
data-tokenization-key="${nmiPublicKey}"
data-field-apple-pay-selector="#apple-pay-container"
data-field-apple-pay-type="buy"
data-field-apple-pay-style-button-style="white-outline"
data-field-apple-pay-style-height="40px"
data-field-apple-pay-style-border-radius="4px"
data-field-google-pay-selector="#google-pay-container"
data-field-google-pay-button-type="buy"
data-field-google-pay-button-color="white"></script>

<script>
var paymentToken = null;
// One idempotency key per payment attempt (2026-12-07). process-payment used
// to skip a second same-amount charge on an invoice within 10 minutes as a
// "retry"; it now dedupes on this key instead. Kept while the outcome is
// unknown (connection error, server error, still processing) so retrying
// can't charge twice; cleared on any definite answer so a new payment gets a
// new key.
var attemptKey = null;
function newAttemptKey() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  var b = new Uint8Array(16);
  window.crypto.getRandomValues(b);
  return Array.prototype.map.call(b, function(x) { return ('0' + x.toString(16)).slice(-2); }).join('');
}
var currentMethod = 'card';
var collectReady = false;
var fieldErrors = {};
var fieldLabels = { ccnumber: 'card number', ccexp: 'expiration date', cvv: 'CVV', checkname: 'account holder name', checkaba: 'routing number', checkaccount: 'account number' };

function showFieldErrors() {
var prefix = currentMethod === 'ach' ? 'check' : 'c';
var bad = Object.keys(fieldErrors).filter(function(f) { return f.indexOf(prefix) === 0; })
  .map(function(f) { return fieldLabels[f] || f; });
var status = document.getElementById('status');
status.className = 'error';
status.textContent = bad.length
  ? 'Please check the ' + bad.join(', ') + ' and try again.'
  : 'We couldn\\'t verify those details. Please check them and try again.';
document.getElementById('pay-btn').disabled = false;
}

var prefersDark = !(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
var fieldTextColor = prefersDark ? '#f4f5f7' : '#1a294d';
var fieldPlaceholderColor = prefersDark ? '#6b7280' : '#8a8f98';

function initCollect() {
if (typeof CollectJS === 'undefined') return false;
try {
CollectJS.configure({
variant: 'inline',
styleSniffer: false,
fields: {
  ccnumber: { selector: '#ccnumber', title: 'Card Number', placeholder: '0000 0000 0000 0000' },
  ccexp: { selector: '#ccexp', title: 'Expiration', placeholder: 'MM / YY' },
  cvv: { selector: '#cvv', title: 'CVV', placeholder: '***' },
  checkname: { selector: '#checkname', title: 'Account Holder Name', placeholder: 'John Doe' },
  checkaba: { selector: '#checkaba', title: 'Routing Number', placeholder: '000000000' },
  checkaccount: { selector: '#checkaccount', title: 'Account Number', placeholder: '0000000000' }
},
// Hosted fields render inside NMI iframes, out of reach of the page's CSS tokens —
// resolve the scheme here so card text isn't white-on-white in light mode.
customCss: { 'color': fieldTextColor, 'font-size': '16px', 'font-family': '-apple-system, BlinkMacSystemFont, sans-serif', 'background-color': 'transparent', 'border': 'none', 'outline': 'none' },
focusCss: { 'color': fieldTextColor },
placeholderCss: { 'color': fieldPlaceholderColor },
invalidCss: { 'color': 'var(--red)' },
price: '${balanceDueRaw}',
currency: 'USD',
country: 'US',
fieldsAvailableCallback: function() {
  collectReady = true;
  document.getElementById('pay-btn').disabled = false;
},
callback: function(response) {
  paymentToken = response.token;
  submitToServer();
},
validationCallback: function(field, status, message) {
  console.log('Validation:', field, status, message);
  if (status) { delete fieldErrors[field]; } else { fieldErrors[field] = message; }
},
// Collect.js never calls back when a field is incomplete or invalid — without
// this the page sat on "Processing..." forever and the customer gave up.
timeoutDuration: 10000,
timeoutCallback: function() {
  showFieldErrors();
}
});
} catch (e) {
console.error('Collect.js configure error:', e);
return false;
}
return true;
}

function waitForCollect() {
if (initCollect()) return;
var attempts = 0;
var interval = setInterval(function() {
attempts++;
if (initCollect() || attempts > 50) {
clearInterval(interval);
if (attempts > 50 && !collectReady) {
  document.getElementById('status').className = 'error';
  document.getElementById('status').textContent = 'Payment form failed to load. Please refresh the page.';
}
}
}, 200);
}

document.addEventListener('DOMContentLoaded', waitForCollect);

// Reveal the "or pay with" divider only once a wallet button (Apple/Google Pay)
// has actually rendered — Collect.js only renders these on capable devices and
// when the merchant + domain are registered, so on other devices nothing shows.
setTimeout(function() {
var anyShown = false;
['apple-pay-container', 'google-pay-container'].forEach(function(id) {
  var el = document.getElementById(id);
  if (!el) return;
  if (el.children.length) { anyShown = true; }
  else { el.style.display = 'none'; } // collapse the empty slot so the other fills the row
});
if (anyShown) document.getElementById('wallet-divider').style.display = '';
}, 1500);

function switchMethod(method) {
currentMethod = method;
document.getElementById('card-fields').classList.toggle('active', method === 'card');
document.getElementById('ach-fields').classList.toggle('active', method === 'ach');
document.getElementById('card-tab').classList.toggle('active', method === 'card');
document.getElementById('ach-tab').classList.toggle('active', method === 'ach');
}

function submitPayment() {
if (!collectReady) return;
var btn = document.getElementById('pay-btn');
var status = document.getElementById('status');
btn.disabled = true;
status.className = 'processing';
status.textContent = 'Processing...';
CollectJS.startPaymentRequest();
}

function toggleBilling() {
var same = document.getElementById('billing-same').checked;
document.getElementById('billing-fields').style.display = same ? 'none' : 'block';
}

// Billing fields feed AVS: when "same as service" is checked, the invoice's
// service name/address go through; otherwise the entered values do.
function billingValue(id, fallback) {
var same = document.getElementById('billing-same').checked;
if (same) return fallback;
var el = document.getElementById(id);
return el ? el.value.trim() : fallback;
}

async function submitToServer() {
var btn = document.getElementById('pay-btn');
var status = document.getElementById('status');
if (!attemptKey) attemptKey = newAttemptKey();
try {
var res = await fetch('${processUrl}', {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({
  payment_token: paymentToken,
  invoice_id: '${invoice.id}',
  amount: ${amountDue},
  payment_method: currentMethod,
  save_to_vault: true,
  customer_name: ${jsStr(invoice.customer_name)},
  customer_email: ${jsStr(invoice.customer_email)},
  billing_name: billingValue('billing-name', ${jsStr(invoice.customer_name)}),
  billing_address1: billingValue('billing-address', ${jsStr(invoice.customer_address)}),
  billing_city: billingValue('billing-city', ''),
  billing_state: billingValue('billing-state', ''),
  billing_zip: billingValue('billing-zip', ''),
  idempotency_key: attemptKey
})
});
var data = await res.json();
// Unknown outcome → keep the key so a retry replays this attempt.
if (!(res.status >= 500 || data.code === 'payment_in_progress')) attemptKey = null;
if (data.success) {
document.querySelector('.payment-section').innerHTML =
  '<div class="success-container">' +
    '<div class="success-icon">' +
      '<svg viewBox="0 0 24 24"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>' +
    '</div>' +
    '<h2 style="font-size: 22px; font-weight: 700; margin-bottom: 8px;">Payment Successful</h2>' +
    '<p style="color: var(--text-3); font-size: 15px;">Thank you for your payment of <strong style="color: var(--text);">$${balanceDue}</strong></p>' +
    '<p style="color: var(--text-3); font-size: 13px; margin-top: 12px;">A confirmation will be sent to your email.</p>' +
  '</div>';
} else {
status.className = 'error';
status.textContent = data.error || 'Payment failed. Please try again.';
btn.disabled = false;
}
} catch (e) {
status.className = 'error';
status.textContent = 'Connection error. Please try again.';
btn.disabled = false;
}
}
</script>
<!--SCRIPT-END-->
</body>
</html>`;

// Paid: swap the pay form + payment scripts for a thank-you note and a
// print/save-as-PDF button (the browser's print dialog saves a PDF).
let page = html;
if (isPaidInFull) {
  const cut = (str, a, b, repl) => {
    const i = str.indexOf(a), j = str.indexOf(b);
    return i >= 0 && j > i ? str.slice(0, i) + repl + str.slice(j + b.length) : str;
  };
  page = cut(page, "<!--PAY-START-->", "<!--PAY-END-->", `<div class="payment-section paid-section">
<p class="paid-note">Paid in full &mdash; thank you!</p>
<button class="print-btn" onclick="window.print()">Save as PDF / Print</button>
</div>`);
  page = cut(page, "<!--SCRIPT-START-->", "<!--SCRIPT-END-->", "");
}

res.setHeader("Content-Type", "text/html");
return res.status(200).send(page);
}

function escapeHtml(str) {
return String(str)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#39;");
}

function notFoundHtml() {
return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="color-scheme" content="dark light">
<title>Not Found</title><link rel="icon" href="/favicon.ico" sizes="any"><link rel="icon" type="image/png" href="/favicon.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>
:root { color-scheme: dark; --bg: #121217; --text: #f4f5f7; --text-3: #a6abb3; --green: #3fd39a; --red: #f07070; }
@media (prefers-color-scheme: light) { :root { color-scheme: light; --bg: #ffffff; --text: #1a294d; --text-3: #666b73; --green: #1f8f5f; --red: #c43c3c; } }
body { font-family: -apple-system, sans-serif; background: var(--bg); color: var(--text);
display: flex; justify-content: center; align-items: center; min-height: 100vh; }
.container { text-align: center; padding: 32px; }
h2 { color: var(--red); margin-bottom: 8px; }
p { color: var(--text-3); }
</style></head><body><div class="container">
<h2>Invoice Not Found</h2>
<p>This invoice could not be located. Please check the link and try again.</p>
</div></body></html>`;
}

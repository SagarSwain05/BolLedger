// Agentic Business Rules & Guardrail Engine.
// Every number Gemini speaks comes from here — the model never invents stock, prices or balances —
// and every risky action is gated by checks the server can verify, not by the model's say-so.
import { randomUUID } from 'node:crypto';
import { getStore } from './store.js';
import { resolve, toStockUnits } from './fuzzy.js';
import { buildInvoice, upiLink, nudgeText, waLink, inr, round2 } from './format.js';
import { config } from '../lib/env.js';
import { istDate, addDays, startOfTodayIST, fiscalYear } from '../lib/time.js';

const store = () => getStore();
const LANGS = new Set(['hi', 'or', 'en']);
const MODES = new Set(['credit', 'cash', 'upi']);
const isVoice = (sessionId) => String(sessionId || '').startsWith('SES-');

// ---------------- conversation evidence (for the deterministic override check) ----------------
// For a voice session we record when the model started speaking after each warning and when the merchant
// last spoke. An override is only honoured if the merchant spoke AFTER the warning started being voiced.
const sessionInputAt = new Map(); // sessionId -> ms of last merchant input (speech transcription or typed turn)
export function noteUserInput(sessionId) { sessionInputAt.set(sessionId, Date.now()); }
export function noteModelOutput(sessionId) {
  for (const d of drafts.values()) {
    if (d.sessionId === sessionId && !d.warnedAt && (d.risk_flag !== 'SAFE' || d.price_flag)) d.warnedAt = Date.now();
  }
}
export function forgetSession(sessionId) {
  sessionInputAt.delete(sessionId);
  for (const [id, d] of drafts) if (d.sessionId === sessionId && d.status === 'PENDING') drafts.delete(id);
}

// ---------------- draft orders (shown in UI; evidence for confirmations) ----------------
const drafts = new Map(); // draftId -> draft
export const listDrafts = () => [...drafts.values()].slice(-8).reverse().map(({ warnedAt, ...d }) => d);
function setDraft(d) {
  drafts.set(d.draftId, d);
  while (drafts.size > 50) drafts.delete(drafts.keys().next().value);
  store().changed('draft', d);
}
export function discardDrafts(sessionId, reason = 'DISCARDED') {
  for (const d of drafts.values()) {
    if (d.status === 'PENDING' && (!sessionId || d.sessionId === sessionId)) setDraft({ ...d, status: reason });
  }
}
/** Warnings issued for this buyer in this session (newest first). */
function warningDrafts({ sessionId, buyerId }) {
  return [...drafts.values()].reverse().filter((d) => d.sessionId === sessionId && d.buyer_id === buyerId && d.status !== 'COMMITTED' && (d.risk_flag !== 'SAFE' || d.price_flag));
}

// ---------------- helpers ----------------
class ToolError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

function findBuyer({ buyer_id, buyer_name }) {
  const s = store();
  if (buyer_id) {
    const b = s.buyer(String(buyer_id).toUpperCase());
    if (b) return b;
  }
  const q = buyer_name || buyer_id;
  if (!q) throw new ToolError('BUYER_REQUIRED', 'Buyer name is required.');
  const r = resolve(q, s.buyers(), (b) => [b.name, ...b.aliases]);
  if (r.ambiguous) throw new ToolError('AMBIGUOUS_BUYER', `"${q}" matches multiple buyers. Ask which one.`, { candidates: r.candidates.map((c) => c.item.name) });
  if (!r.match) throw new ToolError('BUYER_NOT_FOUND', `No buyer matches "${q}".`, { known_buyers: s.buyers().map((b) => b.name) });
  return r.match;
}

function findSku({ sku_id, sku_query }) {
  const s = store();
  if (sku_id) {
    const k = s.sku(String(sku_id).toUpperCase());
    if (k) return k;
  }
  const q = sku_query || sku_id;
  if (!q) throw new ToolError('SKU_REQUIRED', 'Product name is required.');
  const r = resolve(q, s.inventory(), (k) => [k.name, ...k.aliases]);
  if (r.ambiguous) throw new ToolError('AMBIGUOUS_SKU', `"${q}" matches multiple products. Ask which one.`, { candidates: r.candidates.map((c) => c.item.name) });
  if (!r.match) throw new ToolError('SKU_NOT_FOUND', `No product matches "${q}".`, { catalogue: s.inventory().map((k) => k.name) });
  return r.match;
}

function quantityFor(sku, quantity, unit) {
  const r = toStockUnits(sku, quantity, unit);
  if (r.error) throw new ToolError(r.error, r.detail || 'Quantity must be a positive number.');
  if (!Number.isInteger(r.qty)) throw new ToolError('FRACTIONAL_QUANTITY', `${r.qty} ${sku.unit} is not a whole ${sku.unit}. Ask the merchant to round.`, { converted_qty: r.qty });
  return r;
}

/** Quoted counter rate vs list and floor (minimum allowed) rate. */
function priceCheck(sku, rate) {
  const quoted = rate != null && rate !== '' && Number(rate) > 0 ? round2(Number(rate)) : null;
  const used = quoted ?? sku.unitPrice;
  const floor = sku.floorPrice ?? null;
  const below = floor != null && used < floor;
  return {
    used, check: {
      quoted_rate: quoted, list_rate: sku.unitPrice, floor_rate: floor, below_floor: below,
      discount_pct: quoted ? round2(((sku.unitPrice - quoted) / sku.unitPrice) * 100) : 0,
      margin_per_unit: sku.costPrice != null ? round2(used - sku.costPrice) : null,
    },
  };
}

/** If a credit order exceeds the remaining limit, propose: part on credit, the rest paid now. */
function splitOption(buyer, unitPrice, qty, mode) {
  if (mode !== 'credit') return null;
  const headroom = Math.max(0, buyer.creditLimit - buyer.currentDue + buyer.advanceBalance);
  const creditQty = Math.min(qty, Math.floor(headroom / unitPrice));
  if (creditQty >= qty || creditQty <= 0) return creditQty <= 0 && headroom < unitPrice ? { credit_headroom: round2(headroom), credit_qty: 0, pay_now_qty: qty, pay_now_value: round2(qty * unitPrice) } : null;
  return {
    credit_headroom: round2(headroom), credit_qty: creditQty, credit_value: round2(creditQty * unitPrice),
    pay_now_qty: qty - creditQty, pay_now_value: round2((qty - creditQty) * unitPrice),
  };
}

function riskAssessment(buyer, orderValue, paymentMode) {
  const { overdueDaysWarning, overdueDaysBlocked, utilizationWarning } = config.risk;
  const newCredit = paymentMode === 'credit' ? Math.max(0, orderValue - buyer.advanceBalance) : 0;
  const projectedDue = round2(buyer.currentDue + newCredit);
  const projectedUtil = buyer.creditLimit ? projectedDue / buyer.creditLimit : 1;
  const reasons = [];
  let flag = 'SAFE';
  if (paymentMode === 'credit' && newCredit > 0) {
    if (buyer.overdueDays > overdueDaysBlocked) reasons.push(`OVERDUE_${buyer.overdueDays}_DAYS_EXCEEDS_${overdueDaysBlocked}`);
    else if (buyer.overdueDays > overdueDaysWarning) reasons.push(`OVERDUE_${buyer.overdueDays}_DAYS_EXCEEDS_${overdueDaysWarning}`);
    if (buyer.currentDue >= buyer.creditLimit) reasons.push('CREDIT_LIMIT_ALREADY_EXHAUSTED');
    if (projectedUtil > 1) reasons.push(`PROJECTED_DUE_EXCEEDS_LIMIT_${Math.round(projectedUtil * 100)}PCT`);
    else if (projectedUtil > utilizationWarning) reasons.push(`PROJECTED_UTILIZATION_${Math.round(projectedUtil * 100)}PCT_ABOVE_${utilizationWarning * 100}PCT`);
    if (buyer.overdueDays > overdueDaysBlocked || buyer.currentDue >= buyer.creditLimit) flag = 'BLOCKED';
    else if (reasons.length) flag = 'RISK_WARNING';
  }
  const excess = projectedDue - utilizationWarning * buyer.creditLimit;
  const floor = buyer.overdueDays > overdueDaysWarning ? buyer.overdueAmount : 0;
  // Rounded UP to the next ₹1,000 so it is easy to say at the counter.
  const suggested = flag === 'SAFE' ? 0 : Math.min(Math.ceil(Math.max(excess, floor) / 1000) * 1000, Math.ceil(projectedDue));
  return { flag, reasons, newCredit, projectedDue, projectedUtilizationPct: round2(projectedUtil * 100), suggestedUpiCollection: suggested };
}

/** Apply `amount` to the buyer's open invoices, oldest due first; leftover becomes advance. */
function allocatePayment(buyer, amount) {
  const s = store();
  let left = round2(amount);
  const allocations = [];
  for (const inv of s.openInvoices(buyer.id)) {
    if (left <= 0) break;
    const take = round2(Math.min(left, inv.open_amount));
    s.setOpen(inv.tx_id, inv.open_amount - take);
    allocations.push({ tx_id: inv.tx_id, invoice_no: inv.invoice_no || inv.tx_id, due_date: inv.due_date, applied: take });
    left = round2(left - take);
  }
  if (left > 0) s.setAdvance(buyer.id, buyer.advanceBalance + left);
  return { allocations, toAdvance: left };
}

const nextId = (prefix) => `${prefix}-${Date.now().toString(36).toUpperCase()}${randomUUID().slice(0, 4).toUpperCase()}`;

// ---------------- tools ----------------
/** Low-stock SKUs -> suggested purchase quantity (refill to 2x the reorder level, rounded up to 5). */
function restockSuggestions() {
  return store().inventory().filter((k) => k.lowStock).map((k) => {
    const qty = Math.max(5, Math.ceil((k.reorderThreshold * 2 - k.stockQty) / 5) * 5);
    return { sku_id: k.skuId, sku_name: k.name, stock_qty: k.stockQty, reorder_threshold: k.reorderThreshold, suggested_qty: qty, unit: k.unit, est_cost: round2(qty * (k.costPrice ?? k.unitPrice)) };
  });
}

const TOOLS = {
  evaluate_credit_and_stock(args, ctx) {
    const mode = MODES.has(args.payment_mode) ? args.payment_mode : 'credit';
    const buyer = findBuyer(args);
    const sku = findSku(args);
    const q = quantityFor(sku, args.quantity, args.unit);
    const price = priceCheck(sku, args.rate);
    const orderValue = round2(q.qty * price.used);
    const stockOk = sku.stockQty >= q.qty;
    const risk = riskAssessment(buyer, orderValue, mode);
    const status = !stockOk ? 'INSUFFICIENT_STOCK' : risk.flag !== 'SAFE' ? risk.flag : price.check.below_floor ? 'PRICE_BELOW_FLOOR' : 'OK';
    const split = risk.flag !== 'SAFE' ? splitOption(buyer, price.used, q.qty, mode) : null;
    let recommended = 'PROCEED_WITH_DISPATCH';
    if (!stockOk) recommended = `REDUCE_QUANTITY_TO_MAX_${sku.stockQty}`;
    else if (risk.flag === 'BLOCKED') recommended = 'CREDIT_BLOCKED_ASK_FOR_CASH_OR_UPI_PAYMENT_FIRST';
    else if (risk.flag === 'RISK_WARNING') recommended = split?.credit_qty ? 'WARN_AND_OFFER_SPLIT_OR_UPI_LINK' : 'WARN_MERCHANT_ASK_OVERRIDE_OR_SEND_UPI_LINK';
    if (stockOk && price.check.below_floor) recommended += '__AND_CONFIRM_RATE_BELOW_FLOOR';

    const result = {
      status, buyer_id: buyer.id, buyer_name: buyer.name, buyer_language: buyer.preferredLanguage,
      sku_id: sku.skuId, sku_name: sku.name, quantity: q.qty, unit: sku.unit,
      ...(q.convertedFrom ? { converted_from: q.convertedFrom } : {}),
      unit_price: price.used, price_check: price.check, price_flag: price.check.below_floor ? 'BELOW_FLOOR' : null,
      order_value: orderValue, payment_mode: mode,
      available_stock: sku.stockQty, stock_after_dispatch: stockOk ? sku.stockQty - q.qty : null,
      current_due: buyer.currentDue, overdue_amount: buyer.overdueAmount, overdue_days: buyer.overdueDays,
      advance_balance: buyer.advanceBalance, credit_limit: buyer.creditLimit, credit_days: buyer.creditDays,
      current_utilization_pct: buyer.utilizationPct, projected_due: risk.projectedDue,
      projected_utilization_pct: risk.projectedUtilizationPct, risk_flag: risk.flag, risk_reasons: risk.reasons,
      suggested_upi_collection: risk.suggestedUpiCollection, split_option: split, recommended_action: recommended,
      spoken_figures: {
        order_value: inr(orderValue), current_due: inr(buyer.currentDue), overdue_amount: inr(buyer.overdueAmount),
        credit_limit: inr(buyer.creditLimit), suggested_upi_collection: inr(risk.suggestedUpiCollection),
        ...(split?.credit_qty ? { split: `${split.credit_qty} ${sku.unit} on credit (${inr(split.credit_value)}), ${split.pay_now_qty} ${sku.unit} paid now (${inr(split.pay_now_value)})` } : {}),
        ...(price.check.below_floor ? { rate: `${inr(price.used)} is below the minimum ${inr(price.check.floor_rate)}` } : {}),
      },
    };
    // Draft diff: what did this order look like before the merchant changed it?
    const prev = [...drafts.values()].reverse().find((d) => d.sessionId === ctx.sessionId && d.buyer_id === buyer.id && d.sku_id === sku.skuId && d.status !== 'COMMITTED');
    if (prev) result.previous = { quantity: prev.quantity, unit: prev.unit, payment_mode: prev.payment_mode, unit_price: prev.unit_price, order_value: prev.order_value };
    discardDrafts(ctx.sessionId, 'SUPERSEDED');
    const draftId = nextId('DRAFT');
    // Draft lifecycle status must not be overwritten by the evaluation's own status (kept as eval_status).
    setDraft({ ...result, eval_status: result.status, draftId, sessionId: ctx.sessionId, status: 'PENDING', ts: new Date().toISOString() });
    result.draft_id = draftId;
    const guardrail = !stockOk ? `Insufficient stock: ${sku.stockQty} ${sku.unit} available`
      : [risk.flag !== 'SAFE' ? `Credit risk ${risk.flag}: ${risk.reasons.join(', ')}` : null,
        price.check.below_floor ? `Rate ${inr(price.used)} below floor ${inr(price.check.floor_rate)}` : null].filter(Boolean).join(' · ') || null;
    return { result, guardrail };
  },

  commit_khata_dispatch(args, ctx) {
    const s = store();
    // Idempotency: Gemini may resend the same call after a reconnect — never post it twice.
    const dup = s.txByCall('DISPATCH', ctx.callId);
    if (dup) return { result: { status: 'COMMITTED', duplicate: true, tx_id: dup.tx_id, invoice_no: dup.invoice_no, order_value: dup.amount, note: 'Already posted for this tool call; not posted again.' } };

    const mode = MODES.has(args.payment_mode) ? args.payment_mode : 'credit';
    const override = args.override_risk === true || args.override_risk === 'true';
    const overridePrice = args.override_price === true || args.override_price === 'true';
    const heardAfterWarning = (buyerId, kind) => {
      const candidates = warningDrafts({ sessionId: ctx.sessionId, buyerId }).filter((d) => (kind === 'price' ? d.price_flag : d.risk_flag !== 'SAFE'));
      if (!candidates.length) throw new ToolError('EVALUATE_FIRST', 'Call evaluate_credit_and_stock and tell the merchant the risk before committing.');
      const heard = sessionInputAt.get(ctx.sessionId) || 0;
      const ok = candidates.find((d) => d.warnedAt && heard > d.warnedAt);
      if (!ok) throw new ToolError('CONFIRMATION_NOT_HEARD', 'The merchant has not responded since the warning. Say it and wait for an explicit confirmation.', { draft_id: candidates[0].draftId });
      return ok;
    };
    let draftUsed = null;
    const result = s.transaction(() => {
      // Re-read inside the transaction so concurrent counters can't oversell.
      const buyer = findBuyer(args);
      const sku = findSku(args);
      const q = quantityFor(sku, args.quantity, args.unit);
      if (sku.stockQty < q.qty) throw new ToolError('INSUFFICIENT_STOCK', `Only ${sku.stockQty} ${sku.unit} of ${sku.name} in stock.`, { available_stock: sku.stockQty });
      const price = priceCheck(sku, args.rate);
      if (price.check.below_floor) {
        if (!overridePrice) throw new ToolError('PRICE_BELOW_FLOOR', `${inr(price.used)} per ${sku.unit} is below the minimum ${inr(price.check.floor_rate)}. Tell the merchant and only commit with override_price=true after they confirm.`, { price_check: price.check });
        if (isVoice(ctx.sessionId)) heardAfterWarning(buyer.id, 'price');
      }
      const orderValue = round2(q.qty * price.used);
      const risk = riskAssessment(buyer, orderValue, mode);
      if (risk.flag === 'BLOCKED') {
        throw new ToolError('CREDIT_BLOCKED', `${buyer.name} is blocked for credit (${risk.reasons.join(', ')}). Only cash/UPI dispatch allowed.`, { current_due: buyer.currentDue, overdue_days: buyer.overdueDays });
      }
      if (risk.flag === 'RISK_WARNING') {
        if (!override) {
          throw new ToolError('REQUIRES_CONFIRMATION', `Credit risk for ${buyer.name}: ${risk.reasons.join(', ')}. Warn the merchant, and only after they confirm retry with override_risk=true and the draft_id.`, { risk_reasons: risk.reasons, current_due: buyer.currentDue, overdue_days: buyer.overdueDays });
        }
        // Deterministic check (voice): a warning for this buyer was produced AND voiced, and the merchant spoke afterwards.
        if (isVoice(ctx.sessionId)) draftUsed = heardAfterWarning(buyer.id, 'credit');
      }
      const txId = nextId('TX');
      const invoiceNo = s.nextInvoiceNo(fiscalYear());
      const dueDate = mode === 'credit' ? addDays(istDate(), Number(args.credit_days) > 0 ? Math.min(180, Math.round(Number(args.credit_days))) : buyer.creditDays) : null;
      const invoice = buildInvoice({ invoiceNo, buyer, sku: { ...sku, unitPrice: price.used }, quantity: q.qty, paymentMode: mode, dueDate });
      const remaining = sku.stockQty - q.qty;
      s.setStock(sku.skuId, remaining);
      // Credit: existing advance is consumed first; the rest becomes an open invoice with a due date.
      let open = 0, advanceUsed = 0;
      if (mode === 'credit') {
        advanceUsed = round2(Math.min(buyer.advanceBalance, orderValue));
        open = round2(orderValue - advanceUsed);
        if (advanceUsed) s.setAdvance(buyer.id, buyer.advanceBalance - advanceUsed);
      }
      s.insertTx({
        tx_id: txId, buyer_id: buyer.id, kind: 'DISPATCH', sku_id: sku.skuId, quantity: q.qty, unit_price: price.used,
        amount: orderValue, payment_mode: mode, override_risk: override && risk.flag !== 'SAFE', risk_at_commit: risk.flag,
        invoice, invoice_no: invoiceNo, due_date: dueDate, open_amount: open, tool_call_id: ctx.callId, session_id: ctx.sessionId,
        note: [draftUsed ? `credit override confirmed after warning ${draftUsed.draftId}` : null,
          price.check.below_floor ? `rate ${price.used} below floor ${price.check.floor_rate} (confirmed)` : price.check.quoted_rate ? `quoted rate ${price.used}` : null].filter(Boolean).join('; ') || null,
      });
      const updatedDue = s.recomputeDue(buyer.id);
      return {
        status: 'COMMITTED', tx_id: txId, invoice_no: invoiceNo, buyer_id: buyer.id, buyer_name: buyer.name,
        sku_id: sku.skuId, sku_name: sku.name, quantity: q.qty, unit: sku.unit, unit_price: price.used, order_value: orderValue, payment_mode: mode,
        below_floor_rate: price.check.below_floor,
        previous_stock: sku.stockQty, remaining_stock: remaining, low_stock_alert: remaining < sku.reorderThreshold,
        previous_due: buyer.currentDue, updated_due: updatedDue, advance_used: advanceUsed, due_date: dueDate,
        risk_overridden: override && risk.flag !== 'SAFE',
        invoice_summary: { supply: invoice.supplyType, taxable_value: invoice.taxableValue, cgst: invoice.cgst, sgst: invoice.sgst, igst: invoice.igst, total: invoice.total },
        spoken_figures: { order_value: inr(orderValue), updated_due: inr(updatedDue) },
      };
    });
    // Mark only the latest draft for this buyer+product as committed (earlier ones were replaced, not dispatched).
    const latest = [...drafts.values()].reverse().find((d) => d.sessionId === ctx.sessionId && d.buyer_id === result.buyer_id && d.sku_id === result.sku_id && d.status !== 'COMMITTED');
    if (latest) setDraft({ ...latest, status: 'COMMITTED', committed_qty: result.quantity, tx_id: result.tx_id });
    s.changed('dispatch', result);
    return { result, guardrail: result.risk_overridden ? `Override verified: merchant confirmed after the spoken warning${draftUsed ? ` (${draftUsed.draftId})` : ' (console)'}` : null };
  },

  async send_whatsapp_upi_nudge(args, ctx) {
    const s = store();
    const dup = s.nudgeByCall(ctx.callId);
    if (dup) return { result: { status: 'SENT', duplicate: true, message_id: dup.message_id, amount: dup.amount, note: 'Already sent for this tool call.' } };
    const buyer = findBuyer(args);
    const amount = round2(Number(args.amount ?? buyer.currentDue));
    if (!(amount > 0)) throw new ToolError('INVALID_AMOUNT', 'Amount must be greater than zero.');
    const language = LANGS.has(args.language) ? args.language : buyer.preferredLanguage;
    const messageId = nextId('WA');
    const link = upiLink({ amount, buyer, ref: messageId });
    const text = nudgeText(language, { buyer, amount, due: buyer.currentDue, link });
    const wa = waLink(buyer.phone, text);
    const nudge = { message_id: messageId, buyer_id: buyer.id, amount, language, upi_link: link, wa_link: wa, text, delivery_status: 'PREVIEW_READY', tool_call_id: ctx.callId };
    if (config.whatsappWebhook) {
      try {
        const res = await fetch(config.whatsappWebhook, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'send', to: buyer.phone, text, upi_link: link, amount, message_id: messageId }),
          signal: AbortSignal.timeout(2500),
        });
        nudge.delivery_status = res.ok ? 'SENT_VIA_WEBHOOK' : `WEBHOOK_HTTP_${res.status}`;
      } catch { nudge.delivery_status = 'WEBHOOK_FAILED'; }
    }
    s.insertNudge(nudge);
    s.changed('nudge', nudge);
    return {
      result: {
        status: 'SENT', message_id: messageId, buyer_id: buyer.id, buyer_name: buyer.name, amount, language,
        upi_link: link, whatsapp_link: wa, localized_text: text, delivery_status: nudge.delivery_status,
        spoken_figures: { amount: inr(amount) },
      },
    };
  },

  record_payment(args, ctx) {
    const s = store();
    const dup = s.txByCall('PAYMENT', ctx.callId);
    if (dup) return { result: { status: 'RECORDED', duplicate: true, tx_id: dup.tx_id, amount: dup.amount } };
    const out = s.transaction(() => {
      const buyer = findBuyer(args);
      const amount = round2(Number(args.amount));
      if (!(amount > 0)) throw new ToolError('INVALID_AMOUNT', 'Payment amount must be greater than zero.');
      const mode = ['cash', 'upi', 'cheque'].includes(args.mode) ? args.mode : 'upi';
      const { allocations, toAdvance } = allocatePayment(buyer, amount);
      const txId = nextId('PAY');
      s.insertTx({ tx_id: txId, buyer_id: buyer.id, kind: 'PAYMENT', amount, payment_mode: mode, allocations, tool_call_id: ctx.callId, session_id: ctx.sessionId, note: args.note || (toAdvance ? `₹${toAdvance} kept as advance` : null) });
      let nudgeId = args.message_id || null;
      if (!nudgeId) nudgeId = s.db.prepare('SELECT message_id FROM whatsapp_nudges WHERE buyer_id=? AND paid=0 AND amount=? ORDER BY ts DESC LIMIT 1').get(buyer.id, amount)?.message_id || null;
      if (nudgeId) s.setNudgeStatus(nudgeId, 'PAID', true);
      const updatedDue = s.recomputeDue(buyer.id);
      const after = s.buyer(buyer.id);
      return {
        status: 'RECORDED', tx_id: txId, buyer_id: buyer.id, buyer_name: buyer.name, amount, mode,
        previous_due: buyer.currentDue, updated_due: updatedDue, allocated_to: allocations, kept_as_advance: toAdvance,
        advance_balance: after.advanceBalance, overdue_days: after.overdueDays, risk_status: after.riskStatus, linked_nudge: nudgeId,
        spoken_figures: { amount: inr(amount), updated_due: inr(updatedDue), advance: inr(after.advanceBalance) },
      };
    });
    s.changed('payment', out);
    return { result: out };
  },

  reverse_dispatch(args, ctx) {
    const s = store();
    const out = s.transaction(() => {
      let tx = args.tx_id ? s.tx(String(args.tx_id)) : null;
      if (!tx) {
        const buyerId = args.buyer_name || args.buyer_id ? findBuyer(args).id : null;
        // "Cancel the last entry" only ever means THIS counter's last entry.
        tx = s.lastPostedDispatch(buyerId, ctx.sessionId);
      }
      if (!tx || tx.kind !== 'DISPATCH') throw new ToolError('TX_NOT_FOUND', 'No matching dispatch from this counter to reverse.');
      if (tx.status === 'REVERSED') throw new ToolError('ALREADY_REVERSED', `${tx.tx_id} is already reversed.`);
      return reverseTx(tx, args.reason || 'MERCHANT_CORRECTION', ctx);
    });
    s.changed('reversal', out);
    return { result: out, guardrail: 'Compensating entry posted; original entry preserved (immutable ledger)' };
  },

  get_buyer_khata(args) {
    const s = store();
    const b = findBuyer(args);
    const recent = s.db.prepare("SELECT tx_id, ts, kind, sku_id, quantity, amount, payment_mode, status, due_date, open_amount FROM ledger_transactions WHERE buyer_id=? ORDER BY ts DESC LIMIT 5").all(b.id);
    return {
      result: {
        status: 'OK', buyer_id: b.id, buyer_name: b.name, preferred_language: b.preferredLanguage,
        credit_limit: b.creditLimit, current_due: b.currentDue, overdue_amount: b.overdueAmount, overdue_days: b.overdueDays,
        advance_balance: b.advanceBalance, utilization_pct: b.utilizationPct, risk_status: b.riskStatus,
        available_credit: round2(Math.max(0, b.creditLimit - b.currentDue)),
        open_invoices: s.openInvoices(b.id).map((i) => ({ invoice: i.invoice_no || i.tx_id, due_date: i.due_date, open_amount: i.open_amount })),
        recent_transactions: recent,
        spoken_figures: { current_due: inr(b.currentDue), overdue_amount: inr(b.overdueAmount), credit_limit: inr(b.creditLimit) },
      },
    };
  },

  get_stock(args) {
    const s = store();
    const items = args.sku_query || args.sku_id ? [findSku(args)] : s.inventory();
    return {
      result: {
        status: 'OK',
        items: items.map((k) => ({ sku_id: k.skuId, name: k.name, stock_qty: k.stockQty, unit: k.unit, unit_price: k.unitPrice, reorder_threshold: k.reorderThreshold, low_stock: k.lowStock })),
        low_stock_skus: s.inventory().filter((k) => k.lowStock).map((k) => `${k.name}: ${k.stockQty} ${k.unit}`),
      },
    };
  },

  place_restock_order(args, ctx) {
    const s = store();
    const dup = s.poByCall(ctx.callId);
    if (dup) return { result: { status: 'PLACED', duplicate: true, po_id: dup.po_id, total: dup.total } };
    let items;
    if (Array.isArray(args.items) && args.items.length) {
      items = args.items.map((it) => {
        const k = findSku(it);
        const qty = Math.round(Number(it.quantity));
        if (!(qty > 0)) throw new ToolError('INVALID_QUANTITY', `Quantity for ${k.name} must be positive.`);
        return { sku_id: k.skuId, sku_name: k.name, qty, unit: k.unit, est_cost: round2(qty * (k.costPrice ?? k.unitPrice)) };
      });
    } else {
      items = restockSuggestions().map((r) => ({ sku_id: r.sku_id, sku_name: r.sku_name, qty: r.suggested_qty, unit: r.unit, est_cost: r.est_cost }));
    }
    if (!items.length) throw new ToolError('NOTHING_TO_ORDER', 'No product is below its reorder level.');
    const total = round2(items.reduce((a, i) => a + i.est_cost, 0));
    const poId = nextId('PO');
    const message = `नमस्ते, ${config.merchant.name} की तरफ़ से ऑर्डर (${poId}):\n` + items.map((i) => `• ${i.sku_name}: ${i.qty} ${i.unit}`).join('\n') + `\nअनुमानित राशि: ${inr(total)}। कृपया डिलीवरी की तारीख बताएं।`;
    const po = { po_id: poId, status: 'PLACED', items, total, supplier: 'Primary distributor', message, tool_call_id: ctx.callId, session_id: ctx.sessionId };
    s.insertPo(po);
    s.changed('restock', po);
    return { result: { status: 'PLACED', po_id: poId, items, total, supplier_message: message, spoken_figures: { total: inr(total) } } };
  },

  get_daily_executive_brief() {
    const s = store();
    const since = startOfTodayIST();
    const txs = s.transactionsSince(since);
    const dispatches = txs.filter((t) => t.kind === 'DISPATCH' && t.status === 'POSTED');
    const sum = (arr) => round2(arr.reduce((a, t) => a + t.amount, 0));
    const payments = txs.filter((t) => t.kind === 'PAYMENT');
    const nudges = s.nudgesSince(since);
    const buyers = s.buyers();
    const inventory = s.inventory();
    const overdue = buyers.filter((b) => b.overdueAmount > 0).sort((a, b) => b.overdueDays - a.overdueDays || b.overdueAmount - a.overdueAmount);
    const top = overdue[0];
    const bySku = {};
    for (const t of dispatches) bySku[t.sku_id] = (bySku[t.sku_id] || 0) + t.quantity;
    const result = {
      status: 'OK', date: istDate(), timezone: 'Asia/Kolkata',
      total_revenue: sum(dispatches), dispatch_count: dispatches.length,
      credit_extended: sum(dispatches.filter((t) => t.payment_mode === 'credit')),
      cash_and_upi_sales: sum(dispatches.filter((t) => t.payment_mode !== 'credit')),
      payments_collected: sum(payments),
      upi_nudges_sent: nudges.length, upi_nudge_amount: round2(nudges.reduce((a, n) => a + n.amount, 0)),
      reversals: txs.filter((t) => t.kind === 'REVERSAL').length,
      risk_overrides: dispatches.filter((t) => t.override_risk).length,
      credit_exposure: round2(buyers.reduce((a, b) => a + b.currentDue, 0)),
      overdue_receivables: round2(buyers.reduce((a, b) => a + b.overdueAmount, 0)),
      advances_held: round2(buyers.reduce((a, b) => a + b.advanceBalance, 0)),
      blocked_buyers: buyers.filter((b) => b.riskStatus === 'BLOCKED').map((b) => b.name),
      warning_buyers: buyers.filter((b) => b.riskStatus === 'WARNING').map((b) => b.name),
      top_overdue_buyer: top ? { name: top.name, overdue_amount: top.overdueAmount, overdue_days: top.overdueDays } : null,
      low_stock_skus: inventory.filter((k) => k.lowStock).map((k) => ({ name: k.name, stock_qty: k.stockQty, unit: k.unit, reorder_threshold: k.reorderThreshold })),
      units_dispatched_by_sku: Object.entries(bySku).map(([id, qty]) => ({ sku: s.sku(id)?.name, qty })),
      restock_suggestions: restockSuggestions(),
    };
    result.spoken_figures = {
      total_revenue: inr(result.total_revenue), credit_extended: inr(result.credit_extended),
      payments_collected: inr(result.payments_collected), credit_exposure: inr(result.credit_exposure),
      overdue_receivables: inr(result.overdue_receivables),
    };
    s.changed('brief', result);
    return { result };
  },
};

function reverseTx(tx, reason, ctx) {
  const s = store();
  const sku = s.sku(tx.sku_id);
  const buyer = s.buyer(tx.buyer_id);
  s.setStock(sku.skuId, sku.stockQty + tx.quantity);
  let refundedToAdvance = 0;
  if (tx.payment_mode === 'credit') {
    // Whatever of this invoice was already settled (payments or advance) goes back to the buyer as advance.
    refundedToAdvance = round2(tx.amount - (tx.open_amount || 0));
    s.setOpen(tx.tx_id, 0);
    if (refundedToAdvance > 0) s.setAdvance(buyer.id, buyer.advanceBalance + refundedToAdvance);
  }
  const revId = nextId('REV');
  s.insertTx({ tx_id: revId, buyer_id: buyer.id, kind: 'REVERSAL', sku_id: sku.skuId, quantity: -tx.quantity, unit_price: tx.unit_price, amount: -tx.amount, payment_mode: tx.payment_mode, reverses_tx: tx.tx_id, tool_call_id: ctx?.callId, session_id: ctx?.sessionId, note: reason });
  s.markReversed(tx.tx_id, revId);
  const updatedDue = s.recomputeDue(buyer.id);
  return {
    status: 'REVERSED', reversal_tx_id: revId, original_tx_id: tx.tx_id, invoice_no: tx.invoice_no, buyer_name: buyer.name, sku_name: sku.name,
    quantity_restored: tx.quantity, restored_stock: sku.stockQty + tx.quantity, updated_due: updatedDue, refunded_to_advance: refundedToAdvance, reason,
  };
}

/**
 * Gemini sent toolCallCancellation (user barged in before the call was acknowledged).
 * Roll back any mutation that call produced via a compensating transaction.
 */
export function rollbackToolCall(callId, sessionId) {
  const s = store();
  const out = [];
  const tx = s.db.prepare("SELECT * FROM ledger_transactions WHERE tool_call_id=? AND kind='DISPATCH' AND status='POSTED'").get(callId);
  if (tx) out.push(s.transaction(() => reverseTx({ ...tx }, 'BARGE_IN_TOOL_CALL_CANCELLED', { callId: `cancel:${callId}`, sessionId })));
  const nudge = s.db.prepare('SELECT message_id, delivery_status FROM whatsapp_nudges WHERE tool_call_id=? AND paid=0').get(callId);
  if (nudge) {
    // A message already handed to WhatsApp can't be unsent — flag it so the merchant can follow up.
    const delivered = nudge.delivery_status === 'SENT_VIA_WEBHOOK';
    s.setNudgeStatus(nudge.message_id, delivered ? 'RECALL_NEEDED' : 'CANCELLED');
    out.push({ status: delivered ? 'NUDGE_ALREADY_DELIVERED' : 'NUDGE_CANCELLED', message_id: nudge.message_id });
    if (delivered && config.whatsappWebhook) {
      fetch(config.whatsappWebhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'recall', message_id: nudge.message_id }), signal: AbortSignal.timeout(2500) }).catch(() => {});
    }
  }
  s.updateToolStatus(callId, 'CANCELLED');
  discardDrafts(sessionId);
  s.changed('cancellation', { callId, rolledBack: out });
  return out;
}

export const TOOL_NAMES = Object.keys(TOOLS);

/** Execute a tool deterministically, audit-log it, and return a Gemini-ready response. */
export async function executeTool(name, args = {}, ctx = {}) {
  const s = store();
  const t0 = performance.now();
  let response, guardrail = null, status = 'OK';
  try {
    const fn = TOOLS[name];
    if (!fn) throw new ToolError('UNKNOWN_TOOL', `Tool ${name} does not exist.`);
    const out = await fn(args || {}, ctx);
    response = out.result;
    guardrail = out.guardrail || null;
    status = response.status || 'OK';
  } catch (err) {
    if (!(err instanceof ToolError)) console.error(`[tool:${name}]`, err);
    status = err.status || 'ERROR';
    response = { status, error: err instanceof ToolError ? err.message : 'Internal error while executing the tool.', ...(err.extra || {}) };
    guardrail = err instanceof ToolError ? `${status}: ${err.message}` : null;
  }
  const executionMs = Math.round((performance.now() - t0) * 100) / 100;
  const event = { sessionId: ctx.sessionId, callId: ctx.callId, toolName: name, args, result: response, executionMs, guardrail, status };
  event.id = s.logTool(event);
  s.changed('tool', event);
  return { response, event };
}

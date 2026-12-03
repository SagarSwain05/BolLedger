// Agentic Business Rules & Guardrail Engine.
// Every number Gemini speaks comes from here — the model never invents stock, prices or balances.
import { randomUUID } from 'node:crypto';
import { getStore } from './store.js';
import { resolve, toStockUnits } from './fuzzy.js';
import { buildInvoice, upiLink, nudgeText, waLink, inr, round2 } from './format.js';
import { config } from '../lib/env.js';

const store = () => getStore();
const LANGS = new Set(['hi', 'or', 'en']);
const MODES = new Set(['credit', 'cash', 'upi']);

// ---------------- in-memory draft orders (shown in UI, discarded on barge-in) ----------------
const drafts = new Map(); // draftId -> draft
export const listDrafts = () => [...drafts.values()].slice(-8).reverse();
function setDraft(d) {
  drafts.set(d.draftId, d);
  if (drafts.size > 30) drafts.delete(drafts.keys().next().value);
  store().changed('draft', d);
}
export function discardDrafts(sessionId, reason = 'DISCARDED') {
  for (const d of drafts.values()) {
    if (d.status === 'PENDING' && (!sessionId || d.sessionId === sessionId)) setDraft({ ...d, status: reason });
  }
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

function riskAssessment(buyer, orderValue, paymentMode) {
  const { overdueDaysWarning, overdueDaysBlocked, utilizationWarning } = config.risk;
  const projectedDue = paymentMode === 'credit' ? round2(buyer.currentDue + orderValue) : buyer.currentDue;
  const projectedUtil = buyer.creditLimit ? projectedDue / buyer.creditLimit : 1;
  const reasons = [];
  let flag = 'SAFE';
  if (paymentMode === 'credit') {
    if (buyer.overdueDays > overdueDaysBlocked) reasons.push(`OVERDUE_${buyer.overdueDays}_DAYS_EXCEEDS_${overdueDaysBlocked}`);
    else if (buyer.overdueDays > overdueDaysWarning && buyer.currentDue > 0) reasons.push(`OVERDUE_${buyer.overdueDays}_DAYS_EXCEEDS_${overdueDaysWarning}`);
    if (buyer.currentDue >= buyer.creditLimit) reasons.push('CREDIT_LIMIT_ALREADY_EXHAUSTED');
    if (projectedUtil > 1) reasons.push(`PROJECTED_DUE_EXCEEDS_LIMIT_${Math.round(projectedUtil * 100)}PCT`);
    else if (projectedUtil > utilizationWarning) reasons.push(`PROJECTED_UTILIZATION_${Math.round(projectedUtil * 100)}PCT_ABOVE_${utilizationWarning * 100}PCT`);
    if (buyer.overdueDays > overdueDaysBlocked || buyer.currentDue >= buyer.creditLimit) flag = 'BLOCKED';
    else if (reasons.length) flag = 'RISK_WARNING';
  }
  const excess = projectedDue - utilizationWarning * buyer.creditLimit;
  const suggested = flag === 'SAFE' ? 0 : Math.min(Math.ceil(Math.max(excess, buyer.overdueDays > overdueDaysWarning ? buyer.currentDue * 0.4 : 0) / 1000) * 1000, Math.ceil(projectedDue));
  return { flag, reasons, projectedDue, projectedUtilizationPct: round2(projectedUtil * 100), suggestedUpiCollection: suggested };
}

const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString(); };
const nextId = (prefix) => `${prefix}-${Date.now().toString(36).toUpperCase()}${randomUUID().slice(0, 4).toUpperCase()}`;

// ---------------- tools ----------------
const TOOLS = {
  evaluate_credit_and_stock(args, ctx) {
    const mode = MODES.has(args.payment_mode) ? args.payment_mode : 'credit';
    const buyer = findBuyer(args);
    const sku = findSku(args);
    const q = quantityFor(sku, args.quantity, args.unit);
    const orderValue = round2(q.qty * sku.unitPrice);
    const stockOk = sku.stockQty >= q.qty;
    const risk = riskAssessment(buyer, orderValue, mode);
    let status = stockOk ? (risk.flag === 'SAFE' ? 'OK' : risk.flag) : 'INSUFFICIENT_STOCK';
    let recommended = 'PROCEED_WITH_DISPATCH';
    if (!stockOk) recommended = `REDUCE_QUANTITY_TO_MAX_${sku.stockQty}`;
    else if (risk.flag === 'BLOCKED') recommended = 'CREDIT_BLOCKED_ASK_FOR_CASH_OR_UPI_PAYMENT_FIRST';
    else if (risk.flag === 'RISK_WARNING') recommended = 'WARN_MERCHANT_ASK_OVERRIDE_OR_SEND_UPI_LINK';

    const result = {
      status, buyer_id: buyer.id, buyer_name: buyer.name, buyer_language: buyer.preferredLanguage,
      sku_id: sku.skuId, sku_name: sku.name, quantity: q.qty, unit: sku.unit,
      ...(q.convertedFrom ? { converted_from: q.convertedFrom } : {}),
      unit_price: sku.unitPrice, order_value: orderValue, payment_mode: mode,
      available_stock: sku.stockQty, stock_after_dispatch: stockOk ? sku.stockQty - q.qty : null,
      current_due: buyer.currentDue, overdue_days: buyer.overdueDays, credit_limit: buyer.creditLimit,
      current_utilization_pct: buyer.utilizationPct, projected_due: risk.projectedDue,
      projected_utilization_pct: risk.projectedUtilizationPct, risk_flag: risk.flag, risk_reasons: risk.reasons,
      suggested_upi_collection: risk.suggestedUpiCollection, recommended_action: recommended,
      spoken_figures: {
        order_value: inr(orderValue), current_due: inr(buyer.currentDue), credit_limit: inr(buyer.creditLimit),
        suggested_upi_collection: inr(risk.suggestedUpiCollection),
      },
    };
    discardDrafts(ctx.sessionId, 'SUPERSEDED');
    const draftId = nextId('DRAFT');
    setDraft({ draftId, sessionId: ctx.sessionId, status: 'PENDING', ts: new Date().toISOString(), ...result });
    result.draft_id = draftId;
    const guardrail = !stockOk ? `Insufficient stock: ${sku.stockQty} ${sku.unit} available`
      : risk.flag !== 'SAFE' ? `Credit risk ${risk.flag}: ${risk.reasons.join(', ')}` : null;
    return { result, guardrail };
  },

  commit_khata_dispatch(args, ctx) {
    const s = store();
    const mode = MODES.has(args.payment_mode) ? args.payment_mode : 'credit';
    const override = args.override_risk === true || args.override_risk === 'true';
    const result = s.transaction(() => {
      // Re-read inside the transaction so concurrent counters can't oversell.
      const buyer = findBuyer(args);
      const sku = findSku(args);
      const q = quantityFor(sku, args.quantity, args.unit);
      if (sku.stockQty < q.qty) throw new ToolError('INSUFFICIENT_STOCK', `Only ${sku.stockQty} ${sku.unit} of ${sku.name} in stock.`, { available_stock: sku.stockQty });
      const orderValue = round2(q.qty * sku.unitPrice);
      const risk = riskAssessment(buyer, orderValue, mode);
      if (risk.flag === 'BLOCKED') {
        throw new ToolError('CREDIT_BLOCKED', `${buyer.name} is blocked for credit (${risk.reasons.join(', ')}). Only cash/UPI dispatch allowed.`, { current_due: buyer.currentDue, overdue_days: buyer.overdueDays });
      }
      if (risk.flag === 'RISK_WARNING' && !override) {
        throw new ToolError('REQUIRES_CONFIRMATION', `Credit risk for ${buyer.name}: ${risk.reasons.join(', ')}. Ask the merchant to confirm before setting override_risk=true.`, { risk_reasons: risk.reasons, current_due: buyer.currentDue, overdue_days: buyer.overdueDays });
      }
      const txId = nextId('TX');
      const count = s.db.prepare("SELECT COUNT(*) AS c FROM ledger_transactions WHERE kind='DISPATCH'").get().c + 1;
      const fy = (() => { const d = new Date(); const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1; return `${y}-${String((y + 1) % 100).padStart(2, '0')}`; })();
      const invoice = buildInvoice({ invoiceNo: `BL/${fy}/${String(count).padStart(5, '0')}`, buyer, sku, quantity: q.qty, paymentMode: mode });
      const remaining = sku.stockQty - q.qty;
      s.setStock(sku.skuId, remaining);
      const updatedDue = mode === 'credit' ? round2(buyer.currentDue + orderValue) : buyer.currentDue;
      if (mode === 'credit') s.setDue(buyer.id, updatedDue, buyer.overdueDays);
      s.insertTx({
        tx_id: txId, buyer_id: buyer.id, kind: 'DISPATCH', sku_id: sku.skuId, quantity: q.qty, unit_price: sku.unitPrice,
        amount: orderValue, payment_mode: mode, override_risk: override && risk.flag !== 'SAFE', risk_at_commit: risk.flag,
        invoice, tool_call_id: ctx.callId, session_id: ctx.sessionId,
      });
      return {
        status: 'COMMITTED', tx_id: txId, invoice_no: invoice.invoiceNo, buyer_id: buyer.id, buyer_name: buyer.name,
        sku_id: sku.skuId, sku_name: sku.name, quantity: q.qty, unit: sku.unit, order_value: orderValue, payment_mode: mode,
        previous_stock: sku.stockQty, remaining_stock: remaining, low_stock_alert: remaining < sku.reorderThreshold,
        previous_due: buyer.currentDue, updated_due: updatedDue, risk_overridden: override && risk.flag !== 'SAFE',
        invoice_summary: { taxable_value: invoice.taxableValue, cgst: invoice.cgst, sgst: invoice.sgst, total: invoice.total },
        spoken_figures: { order_value: inr(orderValue), updated_due: inr(updatedDue) },
      };
    });
    for (const d of drafts.values()) {
      if (d.status === 'PENDING' && d.buyer_id === result.buyer_id && d.sku_id === result.sku_id) setDraft({ ...d, status: 'COMMITTED', committed_qty: result.quantity, tx_id: result.tx_id });
    }
    s.changed('dispatch', result);
    return { result, guardrail: result.risk_overridden ? 'Merchant override of credit-risk warning recorded in audit trail' : null };
  },

  async send_whatsapp_upi_nudge(args, ctx) {
    const s = store();
    const buyer = findBuyer(args);
    const amount = round2(Number(args.amount ?? buyer.currentDue));
    if (!(amount > 0)) throw new ToolError('INVALID_AMOUNT', 'Amount must be greater than zero.');
    const language = LANGS.has(args.language) ? args.language : buyer.preferredLanguage;
    const messageId = nextId('WA');
    const link = upiLink({ amount, buyer, ref: messageId });
    const text = nudgeText(language, { buyer, amount, due: buyer.currentDue, link });
    const wa = waLink(buyer.phone, text);
    let delivery = 'PREVIEW_READY';
    const nudge = { message_id: messageId, buyer_id: buyer.id, amount, language, upi_link: link, wa_link: wa, text, delivery_status: delivery, tool_call_id: ctx.callId };
    if (config.whatsappWebhook) {
      try {
        const res = await fetch(config.whatsappWebhook, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ to: buyer.phone, text, upi_link: link, amount, message_id: messageId }),
          signal: AbortSignal.timeout(2500),
        });
        delivery = res.ok ? 'SENT_VIA_WEBHOOK' : `WEBHOOK_HTTP_${res.status}`;
      } catch (e) { delivery = 'WEBHOOK_FAILED'; }
      nudge.delivery_status = delivery;
    }
    s.insertNudge(nudge);
    s.changed('nudge', nudge);
    return {
      result: {
        status: 'SENT', message_id: messageId, buyer_id: buyer.id, buyer_name: buyer.name, amount, language,
        upi_link: link, whatsapp_link: wa, localized_text: text, delivery_status: delivery,
        spoken_figures: { amount: inr(amount) },
      },
    };
  },

  record_payment(args, ctx) {
    const s = store();
    const out = s.transaction(() => {
      const buyer = findBuyer(args);
      const amount = round2(Number(args.amount));
      if (!(amount > 0)) throw new ToolError('INVALID_AMOUNT', 'Payment amount must be greater than zero.');
      const mode = ['cash', 'upi', 'cheque'].includes(args.mode) ? args.mode : 'upi';
      const newDue = round2(Math.max(0, buyer.currentDue - amount));
      const newOverdue = newDue === 0 ? 0 : buyer.overdueDays;
      s.setDue(buyer.id, newDue, newOverdue);
      const txId = nextId('PAY');
      s.insertTx({ tx_id: txId, buyer_id: buyer.id, kind: 'PAYMENT', amount, payment_mode: mode, tool_call_id: ctx.callId, session_id: ctx.sessionId, note: args.note || null });
      let nudgeId = args.message_id || null;
      if (!nudgeId) {
        const open = s.db.prepare('SELECT message_id FROM whatsapp_nudges WHERE buyer_id=? AND paid=0 AND amount=? ORDER BY ts DESC LIMIT 1').get(buyer.id, amount);
        nudgeId = open?.message_id || null;
      }
      if (nudgeId) s.setNudgeStatus(nudgeId, 'PAID', true);
      const after = s.buyer(buyer.id);
      return {
        status: 'RECORDED', tx_id: txId, buyer_id: buyer.id, buyer_name: buyer.name, amount, mode,
        previous_due: buyer.currentDue, updated_due: newDue, overdue_days: newOverdue, risk_status: after.riskStatus,
        linked_nudge: nudgeId, spoken_figures: { amount: inr(amount), updated_due: inr(newDue) },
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
        tx = s.lastPostedDispatch(buyerId);
      }
      if (!tx || tx.kind !== 'DISPATCH') throw new ToolError('TX_NOT_FOUND', 'No matching dispatch to reverse.');
      if (tx.status === 'REVERSED') throw new ToolError('ALREADY_REVERSED', `${tx.tx_id} is already reversed.`);
      return reverseTx(tx, args.reason || 'MERCHANT_CORRECTION', ctx);
    });
    s.changed('reversal', out);
    return { result: out, guardrail: 'Compensating entry posted; original entry preserved (immutable ledger)' };
  },

  get_buyer_khata(args) {
    const s = store();
    const b = findBuyer(args);
    const recent = s.db.prepare('SELECT tx_id, ts, kind, sku_id, quantity, amount, payment_mode, status FROM ledger_transactions WHERE buyer_id=? ORDER BY ts DESC LIMIT 5').all(b.id);
    return {
      result: {
        status: 'OK', buyer_id: b.id, buyer_name: b.name, preferred_language: b.preferredLanguage,
        credit_limit: b.creditLimit, current_due: b.currentDue, overdue_days: b.overdueDays,
        utilization_pct: b.utilizationPct, risk_status: b.riskStatus, available_credit: round2(Math.max(0, b.creditLimit - b.currentDue)),
        recent_transactions: recent,
        spoken_figures: { current_due: inr(b.currentDue), credit_limit: inr(b.creditLimit) },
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

  get_daily_executive_brief(args) {
    const s = store();
    const since = startOfToday();
    const txs = s.transactionsSince(since);
    const dispatches = txs.filter((t) => t.kind === 'DISPATCH' && t.status === 'POSTED');
    const sum = (arr) => round2(arr.reduce((a, t) => a + t.amount, 0));
    const payments = txs.filter((t) => t.kind === 'PAYMENT');
    const nudges = s.nudgesSince(since);
    const buyers = s.buyers();
    const inventory = s.inventory();
    const overdue = buyers.filter((b) => b.currentDue > 0).sort((a, b) => b.overdueDays - a.overdueDays || b.currentDue - a.currentDue);
    const top = overdue[0];
    const bySku = {};
    for (const t of dispatches) bySku[t.sku_id] = (bySku[t.sku_id] || 0) + t.quantity;
    const result = {
      status: 'OK', date: new Date().toLocaleDateString('en-CA'),
      total_revenue: sum(dispatches), dispatch_count: dispatches.length,
      credit_extended: sum(dispatches.filter((t) => t.payment_mode === 'credit')),
      cash_and_upi_sales: sum(dispatches.filter((t) => t.payment_mode !== 'credit')),
      payments_collected: sum(payments),
      upi_nudges_sent: nudges.length, upi_nudge_amount: round2(nudges.reduce((a, n) => a + n.amount, 0)),
      reversals: txs.filter((t) => t.kind === 'REVERSAL').length,
      risk_overrides: dispatches.filter((t) => t.override_risk).length,
      credit_exposure: round2(buyers.reduce((a, b) => a + b.currentDue, 0)),
      blocked_buyers: buyers.filter((b) => b.riskStatus === 'BLOCKED').map((b) => b.name),
      warning_buyers: buyers.filter((b) => b.riskStatus === 'WARNING').map((b) => b.name),
      top_overdue_buyer: top ? { name: top.name, due: top.currentDue, overdue_days: top.overdueDays } : null,
      low_stock_skus: inventory.filter((k) => k.lowStock).map((k) => ({ name: k.name, stock_qty: k.stockQty, unit: k.unit, reorder_threshold: k.reorderThreshold })),
      units_dispatched_by_sku: Object.entries(bySku).map(([id, qty]) => ({ sku: s.sku(id)?.name, qty })),
    };
    result.spoken_figures = {
      total_revenue: inr(result.total_revenue), credit_extended: inr(result.credit_extended),
      payments_collected: inr(result.payments_collected), credit_exposure: inr(result.credit_exposure),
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
  let updatedDue = buyer.currentDue;
  if (tx.payment_mode === 'credit') {
    updatedDue = round2(Math.max(0, buyer.currentDue - tx.amount));
    s.setDue(buyer.id, updatedDue, updatedDue === 0 ? 0 : buyer.overdueDays);
  }
  const revId = nextId('REV');
  s.insertTx({ tx_id: revId, buyer_id: buyer.id, kind: 'REVERSAL', sku_id: sku.skuId, quantity: -tx.quantity, unit_price: tx.unit_price, amount: -tx.amount, payment_mode: tx.payment_mode, reverses_tx: tx.tx_id, tool_call_id: ctx?.callId, session_id: ctx?.sessionId, note: reason });
  s.markReversed(tx.tx_id, revId);
  return {
    status: 'REVERSED', reversal_tx_id: revId, original_tx_id: tx.tx_id, buyer_name: buyer.name, sku_name: sku.name,
    quantity_restored: tx.quantity, restored_stock: sku.stockQty + tx.quantity, updated_due: updatedDue, reason,
  };
}

/**
 * Gemini sent toolCallCancellation (user barged in before the call was acknowledged).
 * Roll back any mutation that call produced via a compensating transaction.
 */
export function rollbackToolCall(callId, sessionId) {
  const s = store();
  const tx = s.db.prepare("SELECT * FROM ledger_transactions WHERE tool_call_id=? AND kind='DISPATCH' AND status='POSTED'").get(callId);
  const out = [];
  if (tx) {
    out.push(s.transaction(() => reverseTx({ ...tx }, 'BARGE_IN_TOOL_CALL_CANCELLED', { callId: `cancel:${callId}`, sessionId })));
  }
  const nudge = s.db.prepare("SELECT message_id FROM whatsapp_nudges WHERE tool_call_id=? AND paid=0").get(callId);
  if (nudge) { s.setNudgeStatus(nudge.message_id, 'CANCELLED'); out.push({ status: 'NUDGE_CANCELLED', message_id: nudge.message_id }); }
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
    response = { status, error: err.message, ...(err.extra || {}) };
    guardrail = err instanceof ToolError ? `${status}: ${err.message}` : null;
  }
  const executionMs = Math.round((performance.now() - t0) * 100) / 100;
  const event = { sessionId: ctx.sessionId, callId: ctx.callId, toolName: name, args, result: response, executionMs, guardrail, status };
  event.id = s.logTool(event);
  s.changed('tool', event);
  return { response, event };
}

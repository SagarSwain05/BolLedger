import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.BOLLEDGER_TEST = '1'; // never load .env (production secrets)
process.env.MONGODB_URI = '';
process.env.BOLLEDGER_DB = ':memory:';
const { executeTool, rollbackToolCall } = await import('../server/erp/rulesEngine.js');
const { getStore } = await import('../server/erp/store.js');
const { resolve, toStockUnits, scoreAlias } = await import('../server/erp/fuzzy.js');
const { inr, buildInvoice } = await import('../server/erp/format.js');

const store = getStore();
const run = (name, args, callId = `t-${Math.random()}`) => executeTool(name, args, { sessionId: 'TEST', callId }).then((r) => r.response);
const fresh = () => store.seed();

test('fuzzy: vernacular buyer + product aliases resolve', () => {
  fresh();
  const buyers = store.buyers(), inv = store.inventory();
  const b = (q) => resolve(q, buyers, (x) => [x.name, ...x.aliases]).match?.id;
  const s = (q) => resolve(q, inv, (x) => [x.name, ...x.aliases]).match?.skuId;
  assert.equal(b('Gupta ji'), 'BUY-01');
  assert.equal(b('gupta kirana wale'), 'BUY-01');
  assert.equal(b('Ramesh bhai'), 'BUY-02');
  assert.equal(b('Mohapatra babu'), 'BUY-03');
  assert.equal(b('laxmi provision'), 'BUY-04');
  assert.equal(b('शर्मा जी'), 'BUY-05');
  assert.equal(s('sarso tel'), 'SKU-OIL-15');
  assert.equal(s('sarson ka tel'), 'SKU-OIL-15');
  assert.equal(s('cheeni'), 'SKU-SUGAR-50');
  assert.equal(s('chini'), 'SKU-SUGAR-50');
  assert.equal(s('basmati chawal'), 'SKU-RICE-BAS');
  assert.equal(s('arhar dal'), 'SKU-DAL-30');
  assert.equal(s('ଚିନି'), 'SKU-SUGAR-50');
  assert.equal(resolve('xyz unknown', buyers, (x) => [x.name, ...x.aliases]).match, null);
  assert.ok(scoreAlias('sarso tel', 'sarson ka tel') > 0.9);
});

test('units: regional units convert to stocking units', () => {
  const rice = store.sku('SKU-RICE-BAS'), oil = store.sku('SKU-OIL-15');
  assert.deepEqual(toStockUnits(rice, 2, 'quintal').qty, 8);
  assert.equal(toStockUnits(rice, 10, 'bora').qty, 10);
  assert.equal(toStockUnits(rice, 10, 'katta').qty, 10);
  assert.equal(toStockUnits(oil, 5, 'peti').qty, 5);
  assert.equal(toStockUnits(oil, 5, 'quintal').error, 'UNIT_MISMATCH');
  assert.equal(toStockUnits(oil, -1).error, 'INVALID_QUANTITY');
});

test('format: Indian grouping and GST-inclusive invoice', () => {
  assert.equal(inr(120000), '₹1,20,000');
  assert.equal(inr(18400), '₹18,400');
  const inv = buildInvoice({ invoiceNo: 'X', buyer: store.buyer('BUY-01'), sku: store.sku('SKU-OIL-15'), quantity: 20, paymentMode: 'credit' });
  assert.equal(inv.total, 18400);
  assert.equal(Math.round((inv.taxableValue + inv.cgst + inv.sgst) * 100) / 100, 18400);
  assert.ok(Math.abs(inv.cgst - inv.sgst) <= 0.011);
});

test('demo turn 1: risky buyer gets RISK_WARNING with exact figures, no mutation', async () => {
  fresh();
  const r = await run('evaluate_credit_and_stock', { buyer_name: 'Gupta Stores', sku_query: 'sarso tel', quantity: 50, unit: 'peti' });
  assert.equal(r.status, 'RISK_WARNING');
  assert.equal(r.available_stock, 120);
  assert.equal(r.current_due, 45000);
  assert.equal(r.overdue_days, 32);
  assert.equal(r.credit_limit, 50000);
  assert.equal(r.order_value, 46000);
  assert.ok(r.risk_reasons.some((x) => x.startsWith('OVERDUE_32')));
  assert.equal(store.sku('SKU-OIL-15').stockQty, 120);
});

test('guardrail: commit on RISK_WARNING without override is refused atomically', async () => {
  fresh();
  const r = await run('commit_khata_dispatch', { buyer_id: 'BUY-01', sku_id: 'SKU-OIL-15', quantity: 20, payment_mode: 'credit' });
  assert.equal(r.status, 'REQUIRES_CONFIRMATION');
  assert.equal(store.sku('SKU-OIL-15').stockQty, 120);
  assert.equal(store.buyer('BUY-01').currentDue, 45000);
  assert.equal(store.transactions().length, 0);
});

test('demo turn 2: corrected 20 cartons + ₹20k UPI link', async () => {
  fresh();
  const c = await run('commit_khata_dispatch', { buyer_id: 'BUY-01', sku_id: 'SKU-OIL-15', quantity: 20, payment_mode: 'credit', override_risk: true });
  assert.equal(c.status, 'COMMITTED');
  assert.equal(c.remaining_stock, 100);
  assert.equal(c.order_value, 18400);
  assert.equal(c.updated_due, 63400);
  assert.equal(c.risk_overridden, true);
  const n = await run('send_whatsapp_upi_nudge', { buyer_id: 'BUY-01', amount: 20000 });
  assert.equal(n.status, 'SENT');
  assert.match(n.upi_link, /^upi:\/\/pay\?pa=.*&am=20000\.00&cu=INR/);
  assert.match(n.localized_text, /गुप्ता|Gupta/);
  assert.match(n.whatsapp_link, /^https:\/\/wa\.me\/919437000101\?text=/);
  const tx = store.tx(c.tx_id);
  assert.equal(tx.invoice.total, 18400);
  assert.equal(tx.override_risk, true);
});

test('blocked buyer cannot get credit even with override; cash allowed', async () => {
  fresh();
  const r = await run('commit_khata_dispatch', { buyer_name: 'Sharma ji', sku_query: 'cheeni', quantity: 2, payment_mode: 'credit', override_risk: true });
  assert.equal(r.status, 'CREDIT_BLOCKED');
  const cash = await run('commit_khata_dispatch', { buyer_name: 'Sharma ji', sku_query: 'cheeni', quantity: 2, payment_mode: 'cash' });
  assert.equal(cash.status, 'COMMITTED');
  assert.equal(store.buyer('BUY-05').currentDue, 34000);
});

test('insufficient stock is refused with no partial writes', async () => {
  fresh();
  const r = await run('commit_khata_dispatch', { buyer_name: 'Lakshmi', sku_query: 'ghee', quantity: 50, payment_mode: 'credit' });
  assert.equal(r.status, 'INSUFFICIENT_STOCK');
  assert.equal(store.sku('SKU-GHEE-15').stockQty, 18);
  assert.equal(store.buyer('BUY-04').currentDue, 0);
});

test('safe buyer commits directly; low-stock alert fires', async () => {
  fresh();
  const r = await run('commit_khata_dispatch', { buyer_name: 'Lakshmi Provisions', sku_query: 'sugar', quantity: 5, payment_mode: 'credit' });
  assert.equal(r.status, 'COMMITTED');
  assert.equal(r.remaining_stock, 17);
  assert.equal(r.low_stock_alert, true);
});

test('reverse_dispatch restores stock and due with immutable compensating entry', async () => {
  fresh();
  const c = await run('commit_khata_dispatch', { buyer_name: 'Ramesh', sku_query: 'basmati', quantity: 10, payment_mode: 'credit' });
  assert.equal(c.status, 'COMMITTED');
  const r = await run('reverse_dispatch', { buyer_name: 'Ramesh' });
  assert.equal(r.status, 'REVERSED');
  assert.equal(store.sku('SKU-RICE-BAS').stockQty, 140);
  assert.equal(store.buyer('BUY-02').currentDue, 38000);
  assert.equal(store.tx(c.tx_id).status, 'REVERSED');
  assert.equal((await run('reverse_dispatch', { tx_id: c.tx_id })).status, 'ALREADY_REVERSED');
});

test('toolCallCancellation rollback undoes a committed call (barge-in)', async () => {
  fresh();
  const c = await run('commit_khata_dispatch', { buyer_name: 'Mahapatra', sku_query: 'atta', quantity: 4, payment_mode: 'credit' }, 'call-xyz');
  assert.equal(c.status, 'COMMITTED');
  const out = rollbackToolCall('call-xyz', 'TEST');
  assert.equal(out[0].status, 'REVERSED');
  assert.equal(store.sku('SKU-ATTA-50').stockQty, 60);
  assert.equal(store.buyer('BUY-03').currentDue, 8000);
});

test('payment reduces due, clears overdue when fully paid, marks nudge PAID', async () => {
  fresh();
  const n = await run('send_whatsapp_upi_nudge', { buyer_name: 'Mahapatra', amount: 8000 });
  const p = await run('record_payment', { buyer_name: 'Mahapatra', amount: 8000, mode: 'upi' });
  assert.equal(p.updated_due, 0);
  assert.equal(p.overdue_days, 0);
  assert.equal(p.linked_nudge, n.message_id);
  assert.equal(store.nudge(n.message_id).paid, true);
  assert.equal(n.language, 'or');
  assert.match(n.localized_text, /ନମସ୍କାର/);
});

test('daily brief aggregates the shift', async () => {
  fresh();
  await run('commit_khata_dispatch', { buyer_id: 'BUY-01', sku_id: 'SKU-OIL-15', quantity: 20, payment_mode: 'credit', override_risk: true });
  await run('commit_khata_dispatch', { buyer_name: 'Lakshmi', sku_query: 'dal', quantity: 2, payment_mode: 'upi' });
  await run('send_whatsapp_upi_nudge', { buyer_id: 'BUY-01', amount: 20000 });
  const b = await run('get_daily_executive_brief', {});
  assert.equal(b.total_revenue, 18400 + 7200);
  assert.equal(b.credit_extended, 18400);
  assert.equal(b.cash_and_upi_sales, 7200);
  assert.equal(b.upi_nudges_sent, 1);
  assert.equal(b.risk_overrides, 1);
  assert.ok(b.low_stock_skus.some((k) => k.name.startsWith('Sugar')));
  assert.equal(b.top_overdue_buyer.name, 'Sharma General Store');
  assert.equal(b.timezone, 'Asia/Kolkata');
});

test('errors are structured for Gemini (not thrown)', async () => {
  fresh();
  assert.equal((await run('evaluate_credit_and_stock', { buyer_name: 'Nobody Xyz', sku_query: 'oil', quantity: 1 })).status, 'BUYER_NOT_FOUND');
  assert.equal((await run('evaluate_credit_and_stock', { buyer_name: 'Gupta', sku_query: 'zzzz', quantity: 1 })).status, 'SKU_NOT_FOUND');
  assert.equal((await run('nope', {})).status, 'UNKNOWN_TOOL');
  assert.equal(store.toolEvents(1)[0].tool_name, 'nope');
});

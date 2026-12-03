// Ledger correctness: IST time, invoice ageing, FIFO payments, advances, idempotency, FY numbering,
// deterministic override verification, session-scoped undo, IGST.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.BOLLEDGER_TEST = '1'; // never load .env (production secrets)
process.env.MONGODB_URI = '';
process.env.BOLLEDGER_DB = ':memory:';
const { executeTool, noteUserInput, noteModelOutput } = await import('../server/erp/rulesEngine.js');
const { getStore } = await import('../server/erp/store.js');
const { setClock, istDate, startOfTodayIST, fiscalYear } = await import('../server/lib/time.js');

const store = getStore();
const run = (name, args, sessionId = 'TEST', callId = `c-${Math.random()}`) => executeTool(name, args, { sessionId, callId }).then((r) => r.response);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const at = (iso) => setClock(() => new Date(iso));
afterEach(() => setClock(null));

test('IST: "today" and FY follow Asia/Kolkata, not the UTC server clock', () => {
  at('2026-12-03T20:00:00Z'); // 01:30 IST on 4 Dec
  assert.equal(istDate(), '2026-12-04');
  assert.equal(startOfTodayIST(), '2026-12-03T18:30:00.000Z');
  at('2027-03-31T18:00:00Z'); // 23:30 IST 31 Mar
  assert.equal(fiscalYear(), '2026-27');
  at('2027-03-31T19:00:00Z'); // 00:30 IST 1 Apr
  assert.equal(fiscalYear(), '2027-28');
});

test('ageing: overdue days are computed from due dates and grow over time', () => {
  store.seed();
  assert.equal(store.buyer('BUY-01').overdueDays, 32);
  setClock(() => new Date(Date.now() + 10 * 86400000));
  assert.equal(store.buyer('BUY-01').overdueDays, 42);
  assert.equal(store.buyer('BUY-03').overdueDays, 15); // 5 -> 15 days: crosses nothing yet
});

test('credit sale gets a due date; payments settle the oldest invoice first', async () => {
  store.seed();
  const c = await run('commit_khata_dispatch', { buyer_id: 'BUY-01', sku_id: 'SKU-OIL-15', quantity: 20, payment_mode: 'credit', override_risk: true, credit_days: 15 });
  assert.equal(c.status, 'COMMITTED');
  assert.equal(c.due_date, new Date(Date.parse(istDate() + 'T00:00:00Z') + 15 * 86400000).toISOString().slice(0, 10));
  const p = await run('record_payment', { buyer_id: 'BUY-01', amount: 50000 });
  assert.equal(p.allocated_to[0].tx_id, 'OPEN-BUY-01'); // oldest first
  assert.equal(p.allocated_to[0].applied, 45000);
  assert.equal(p.allocated_to[1].applied, 5000);
  assert.equal(p.updated_due, 13400);
  assert.equal(p.overdue_days, 0); // only the new, not-yet-due invoice is open
});

test('overpayment is kept as advance and consumed by the next credit sale', async () => {
  store.seed();
  const p = await run('record_payment', { buyer_name: 'Mahapatra', amount: 10000 });
  assert.equal(p.updated_due, 0);
  assert.equal(p.kept_as_advance, 2000);
  assert.equal(store.buyer('BUY-03').advanceBalance, 2000);
  const c = await run('commit_khata_dispatch', { buyer_name: 'Mahapatra', sku_query: 'atta', quantity: 2, payment_mode: 'credit' });
  assert.equal(c.advance_used, 2000);
  assert.equal(c.updated_due, 1400);
  assert.equal(store.buyer('BUY-03').advanceBalance, 0);
});

test('idempotent: the same tool call is never posted twice', async () => {
  store.seed();
  const args = { buyer_name: 'Ramesh', sku_query: 'basmati', quantity: 5, payment_mode: 'credit' };
  const a = await run('commit_khata_dispatch', args, 'TEST', 'same-call');
  const b = await run('commit_khata_dispatch', args, 'TEST', 'same-call');
  assert.equal(a.status, 'COMMITTED');
  assert.equal(b.duplicate, true);
  assert.equal(b.tx_id, a.tx_id);
  assert.equal(store.sku('SKU-RICE-BAS').stockQty, 135);
  const n1 = await run('send_whatsapp_upi_nudge', { buyer_name: 'Ramesh', amount: 1000 }, 'TEST', 'nudge-call');
  const n2 = await run('send_whatsapp_upi_nudge', { buyer_name: 'Ramesh', amount: 1000 }, 'TEST', 'nudge-call');
  assert.equal(n2.message_id, n1.message_id);
  const p1 = await run('record_payment', { buyer_name: 'Ramesh', amount: 1000 }, 'TEST', 'pay-call');
  const p2 = await run('record_payment', { buyer_name: 'Ramesh', amount: 1000 }, 'TEST', 'pay-call');
  assert.equal(p2.duplicate, true);
  assert.equal(store.buyer('BUY-02').currentDue, 38000 + 12000 - 1000);
  assert.ok(p1.tx_id);
});

test('invoice numbers restart every financial year', async () => {
  store.seed();
  at('2027-03-31T10:00:00Z');
  const a = await run('commit_khata_dispatch', { buyer_name: 'Lakshmi', sku_query: 'dal', quantity: 1, payment_mode: 'cash' });
  const b = await run('commit_khata_dispatch', { buyer_name: 'Lakshmi', sku_query: 'dal', quantity: 1, payment_mode: 'cash' });
  at('2027-04-01T10:00:00Z');
  const c = await run('commit_khata_dispatch', { buyer_name: 'Lakshmi', sku_query: 'dal', quantity: 1, payment_mode: 'cash' });
  assert.equal(a.invoice_no, 'BL/2026-27/00001');
  assert.equal(b.invoice_no, 'BL/2026-27/00002');
  assert.equal(c.invoice_no, 'BL/2027-28/00001');
});

test('out-of-state buyer gets IGST; same-state gets CGST+SGST', async () => {
  store.seed();
  const igst = await run('commit_khata_dispatch', { buyer_name: 'Lakshmi', sku_query: 'ghee', quantity: 1, payment_mode: 'cash' });
  assert.equal(igst.invoice_summary.supply, 'INTER_STATE');
  assert.ok(igst.invoice_summary.igst > 0);
  assert.equal(igst.invoice_summary.cgst, 0);
  const local = await run('commit_khata_dispatch', { buyer_name: 'Ramesh', sku_query: 'ghee', quantity: 1, payment_mode: 'cash' });
  assert.equal(local.invoice_summary.supply, 'INTRA_STATE');
  assert.equal(local.invoice_summary.igst, 0);
});

test('voice override is verified: warning must be voiced and the merchant must answer', async () => {
  store.seed();
  const S = 'SES-guard';
  const commit = () => run('commit_khata_dispatch', { buyer_id: 'BUY-01', sku_id: 'SKU-OIL-15', quantity: 20, payment_mode: 'credit', override_risk: true }, S);
  assert.equal((await commit()).status, 'EVALUATE_FIRST'); // model skipped the risk check
  const ev = await run('evaluate_credit_and_stock', { buyer_name: 'Gupta', sku_query: 'oil', quantity: 50 }, S);
  assert.equal(ev.status, 'RISK_WARNING');
  noteUserInput(S); // a late transcript of the ORIGINAL order must not count as confirmation
  assert.equal((await commit()).status, 'CONFIRMATION_NOT_HEARD'); // warning not voiced yet
  await sleep(3); noteModelOutput(S); // model starts speaking the warning
  assert.equal((await commit()).status, 'CONFIRMATION_NOT_HEARD'); // merchant hasn't answered
  await sleep(3); noteUserInput(S); // "Ruko, 20 carton karo…"
  const ok = await commit();
  assert.equal(ok.status, 'COMMITTED');
  assert.equal(store.sku('SKU-OIL-15').stockQty, 100);
  // Re-evaluating the corrected qty in the same turn still uses the earlier voiced warning:
  await run('evaluate_credit_and_stock', { buyer_name: 'Gupta', sku_query: 'oil', quantity: 5 }, S);
});

test('undo is scoped to the counter (session) that made the entry', async () => {
  store.seed();
  const c = await run('commit_khata_dispatch', { buyer_name: 'Ramesh', sku_query: 'sugar', quantity: 1, payment_mode: 'cash' }, 'SES-counterA');
  assert.equal((await run('reverse_dispatch', {}, 'SES-counterB')).status, 'TX_NOT_FOUND');
  const r = await run('reverse_dispatch', {}, 'SES-counterA');
  assert.equal(r.original_tx_id, c.tx_id);
});

test('reversing a partly-paid credit invoice returns the paid part as advance', async () => {
  store.seed();
  const c = await run('commit_khata_dispatch', { buyer_name: 'Lakshmi', sku_query: 'dal', quantity: 2, payment_mode: 'credit' });
  await run('record_payment', { buyer_name: 'Lakshmi', amount: 3000 });
  const r = await run('reverse_dispatch', { tx_id: c.tx_id });
  assert.equal(r.refunded_to_advance, 3000);
  assert.equal(store.buyer('BUY-04').currentDue, 0);
  assert.equal(store.buyer('BUY-04').advanceBalance, 3000);
});

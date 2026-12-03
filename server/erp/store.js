// Transactional working store on Node's built-in SQLite (real ACID, zero dependencies).
// Durable persistence is layered on top (persistence.js mirrors every change to MongoDB via the outbox).
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { BUYERS, INVENTORY } from './seedData.js';
// Note: persistence.js imports TABLES from here; keep this module free of persistence imports.
import { config } from '../lib/env.js';
import { istDate, addDays, daysBetween, now as clockNow } from '../lib/time.js';

const SCHEMA_VERSION = 4;

// Tables mirrored to MongoDB, with their primary key column.
export const TABLES = {
  buyers_khata: 'id',
  warehouse_inventory: 'sku_id',
  ledger_transactions: 'tx_id',
  whatsapp_nudges: 'message_id',
  tool_events: 'id',
  latency_log: 'id',
  purchase_orders: 'po_id',
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS buyers_khata (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases TEXT NOT NULL, phone TEXT,
  preferred_language TEXT NOT NULL, credit_limit REAL NOT NULL,
  current_due REAL NOT NULL DEFAULT 0,          -- cached: sum of open invoice amounts
  advance_balance REAL NOT NULL DEFAULT 0,      -- overpayments kept as buyer credit
  credit_days INTEGER NOT NULL DEFAULT 15, state_code TEXT, gstin TEXT
);
CREATE TABLE IF NOT EXISTS warehouse_inventory (
  sku_id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases TEXT NOT NULL, unit TEXT NOT NULL,
  unit_family TEXT NOT NULL, conversions TEXT NOT NULL, unit_price REAL NOT NULL,
  stock_qty REAL NOT NULL CHECK (stock_qty >= 0), reorder_threshold REAL NOT NULL,
  hsn TEXT, gst_rate REAL NOT NULL,
  cost_price REAL, floor_price REAL               -- purchase cost; lowest rate allowed at the counter
);
CREATE TABLE IF NOT EXISTS ledger_transactions (
  tx_id TEXT PRIMARY KEY, ts TEXT NOT NULL, buyer_id TEXT NOT NULL,
  kind TEXT NOT NULL,                           -- OPENING | DISPATCH | PAYMENT | REVERSAL
  sku_id TEXT, quantity REAL, unit_price REAL, amount REAL NOT NULL, payment_mode TEXT,
  status TEXT NOT NULL, reverses_tx TEXT, reversed_by TEXT, override_risk INTEGER DEFAULT 0,
  risk_at_commit TEXT, invoice TEXT, invoice_no TEXT,
  due_date TEXT,                                -- IST date the credit invoice falls due
  open_amount REAL DEFAULT 0,                   -- unpaid part of a credit invoice
  allocations TEXT,                             -- PAYMENT: invoices it settled
  tool_call_id TEXT, session_id TEXT, note TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ledger_call ON ledger_transactions(kind, tool_call_id) WHERE tool_call_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_ledger_open ON ledger_transactions(buyer_id, open_amount, due_date);
CREATE INDEX IF NOT EXISTS ix_ledger_ts ON ledger_transactions(ts);
CREATE TABLE IF NOT EXISTS whatsapp_nudges (
  message_id TEXT PRIMARY KEY, ts TEXT NOT NULL, buyer_id TEXT NOT NULL, amount REAL NOT NULL,
  language TEXT NOT NULL, upi_link TEXT NOT NULL, wa_link TEXT NOT NULL, text TEXT NOT NULL,
  delivery_status TEXT NOT NULL, paid INTEGER DEFAULT 0, tool_call_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_nudge_call ON whatsapp_nudges(tool_call_id) WHERE tool_call_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS tool_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, session_id TEXT, call_id TEXT,
  tool_name TEXT NOT NULL, args TEXT, result TEXT, execution_ms REAL, guardrail TEXT, status TEXT
);
CREATE TABLE IF NOT EXISTS purchase_orders (
  po_id TEXT PRIMARY KEY, ts TEXT NOT NULL, status TEXT NOT NULL, items TEXT NOT NULL, total REAL NOT NULL,
  supplier TEXT, message TEXT, tool_call_id TEXT, session_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_po_call ON purchase_orders(tool_call_id) WHERE tool_call_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS latency_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, session_id TEXT, latency_ms REAL NOT NULL, kind TEXT
);
-- Outbox: every row change is queued here (by triggers) for the MongoDB mirror.
CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, pk TEXT NOT NULL);
`;

function outboxTriggers() {
  return Object.entries(TABLES).map(([t, pk]) => `
    CREATE TRIGGER IF NOT EXISTS ob_${t}_i AFTER INSERT ON ${t} BEGIN INSERT INTO outbox (tbl, pk) VALUES ('${t}', CAST(NEW.${pk} AS TEXT)); END;
    CREATE TRIGGER IF NOT EXISTS ob_${t}_u AFTER UPDATE ON ${t} BEGIN INSERT INTO outbox (tbl, pk) VALUES ('${t}', CAST(NEW.${pk} AS TEXT)); END;
    CREATE TRIGGER IF NOT EXISTS ob_${t}_d AFTER DELETE ON ${t} BEGIN INSERT INTO outbox (tbl, pk) VALUES ('${t}', CAST(OLD.${pk} AS TEXT)); END;`).join('\n');
}

const j = (v) => JSON.stringify(v ?? null);
const p = (v, d = null) => { try { return v == null ? d : JSON.parse(v); } catch { return d; } };
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const ts = () => clockNow().toISOString();

export class Store extends EventEmitter {
  constructor(dbPath = config.dbPath) {
    super();
    if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    if (this.db.prepare('PRAGMA user_version').get().user_version !== SCHEMA_VERSION) {
      // Working store is a cache of seed/Mongo data, so an old local schema is simply rebuilt.
      for (const t of [...Object.keys(TABLES), 'outbox']) this.db.exec(`DROP TABLE IF EXISTS ${t}`);
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
    this.db.exec(SCHEMA);
    this.db.exec(outboxTriggers());
    if (!this.db.prepare('SELECT COUNT(*) AS c FROM buyers_khata').get().c) this.seed();
  }

  /** Run fn inside BEGIN/COMMIT; any throw rolls back every write. Re-entrant. */
  transaction(fn) {
    if (this.inTx) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  seed() {
    this.transaction(() => {
      for (const t of Object.keys(TABLES)) this.db.exec(`DELETE FROM ${t}`);
      const today = istDate();
      const b = this.db.prepare(`INSERT INTO buyers_khata (id, name, aliases, phone, preferred_language, credit_limit, current_due,
        advance_balance, credit_days, state_code, gstin) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      for (const x of BUYERS) {
        b.run(x.id, x.name, j(x.aliases), x.phone, x.preferredLanguage, x.creditLimit, 0, 0, x.creditDays, x.stateCode, x.gstin);
        if (x.currentDue > 0) {
          // Opening balance as an invoice whose due date makes it exactly `overdueDays` old today.
          this.insertTx({
            tx_id: `OPEN-${x.id}`, ts: ts(), buyer_id: x.id, kind: 'OPENING', amount: x.currentDue,
            payment_mode: 'credit', status: 'POSTED', due_date: addDays(today, -x.overdueDays), open_amount: x.currentDue,
            note: 'Opening balance (seed)',
          });
          this.recomputeDue(x.id);
        }
      }
      const i = this.db.prepare('INSERT INTO warehouse_inventory VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
      for (const x of INVENTORY) i.run(x.skuId, x.name, j(x.aliases), x.unit, x.unitFamily, j(x.conversions), x.unitPrice, x.stockQty, x.reorderThreshold, x.hsn, x.gstRate, x.costPrice, x.floorPrice);
    });
    this.changed('reset');
  }

  changed(reason, detail) { this.emit('change', { reason, detail, ts: ts() }); }

  // ---------- reads ----------
  riskOf(b) {
    const { overdueDaysWarning, overdueDaysBlocked, utilizationWarning } = config.risk;
    if (b.overdueDays > overdueDaysBlocked || b.currentDue >= b.creditLimit) return 'BLOCKED';
    if (b.overdueDays > overdueDaysWarning || b.currentDue > utilizationWarning * b.creditLimit) return 'WARNING';
    return 'SAFE';
  }
  /** Days past due of the oldest unpaid invoice (0 if nothing is past due). */
  overdueDays(buyerId) {
    const r = this.db.prepare(`SELECT MIN(due_date) AS d FROM ledger_transactions
      WHERE buyer_id = ? AND status = 'POSTED' AND open_amount > 0.005`).get(buyerId);
    return r?.d ? Math.max(0, daysBetween(r.d, istDate())) : 0;
  }
  overdueAmount(buyerId) {
    return round2(this.db.prepare(`SELECT COALESCE(SUM(open_amount),0) AS s FROM ledger_transactions
      WHERE buyer_id = ? AND status = 'POSTED' AND open_amount > 0.005 AND due_date < ?`).get(buyerId, istDate()).s);
  }
  #buyer(r) {
    if (!r) return null;
    const b = {
      id: r.id, name: r.name, aliases: p(r.aliases, []), phone: r.phone, preferredLanguage: r.preferred_language,
      creditLimit: r.credit_limit, currentDue: r.current_due, advanceBalance: r.advance_balance, creditDays: r.credit_days,
      stateCode: r.state_code, gstin: r.gstin, overdueDays: this.overdueDays(r.id), overdueAmount: this.overdueAmount(r.id),
    };
    b.utilizationPct = b.creditLimit ? Math.round((b.currentDue / b.creditLimit) * 1000) / 10 : 0;
    b.riskStatus = this.riskOf(b);
    return b;
  }
  #sku(r) {
    if (!r) return null;
    return {
      skuId: r.sku_id, name: r.name, aliases: p(r.aliases, []), unit: r.unit, unitFamily: r.unit_family,
      conversions: p(r.conversions, {}), unitPrice: r.unit_price, stockQty: r.stock_qty,
      reorderThreshold: r.reorder_threshold, hsn: r.hsn, gstRate: r.gst_rate, lowStock: r.stock_qty < r.reorder_threshold,
      costPrice: r.cost_price, floorPrice: r.floor_price,
    };
  }
  #tx(r) { return r && { ...r, invoice: p(r.invoice), allocations: p(r.allocations), override_risk: !!r.override_risk }; }

  buyers() { return this.db.prepare('SELECT * FROM buyers_khata ORDER BY id').all().map((r) => this.#buyer(r)); }
  buyer(id) { return this.#buyer(this.db.prepare('SELECT * FROM buyers_khata WHERE id = ?').get(id)); }
  inventory() { return this.db.prepare('SELECT * FROM warehouse_inventory ORDER BY sku_id').all().map((r) => this.#sku(r)); }
  sku(id) { return this.#sku(this.db.prepare('SELECT * FROM warehouse_inventory WHERE sku_id = ?').get(id)); }
  transactions(limit = 50) { return this.db.prepare("SELECT * FROM ledger_transactions WHERE kind != 'OPENING' ORDER BY ts DESC, rowid DESC LIMIT ?").all(limit).map((r) => this.#tx(r)); }
  tx(id) { return this.#tx(this.db.prepare('SELECT * FROM ledger_transactions WHERE tx_id = ?').get(id)); }
  txByCall(kind, callId) { return callId ? this.#tx(this.db.prepare('SELECT * FROM ledger_transactions WHERE kind = ? AND tool_call_id = ?').get(kind, callId)) : null; }
  transactionsSince(iso) { return this.db.prepare('SELECT * FROM ledger_transactions WHERE ts >= ? ORDER BY ts').all(iso).map((r) => this.#tx(r)); }
  openInvoices(buyerId) {
    return this.db.prepare(`SELECT * FROM ledger_transactions WHERE buyer_id = ? AND status = 'POSTED' AND open_amount > 0.005
      ORDER BY due_date, ts`).all(buyerId).map((r) => this.#tx(r));
  }
  lastPostedDispatch(buyerId, sessionId) {
    const where = ["kind='DISPATCH'", "status='POSTED'"], args = [];
    if (buyerId) { where.push('buyer_id=?'); args.push(buyerId); }
    if (sessionId) { where.push('session_id=?'); args.push(sessionId); }
    return this.#tx(this.db.prepare(`SELECT * FROM ledger_transactions WHERE ${where.join(' AND ')} ORDER BY ts DESC, rowid DESC LIMIT 1`).get(...args));
  }
  nextInvoiceNo(fy) {
    const n = this.db.prepare("SELECT COUNT(*) AS c FROM ledger_transactions WHERE kind='DISPATCH' AND invoice_no LIKE ?").get(`BL/${fy}/%`).c + 1;
    return `BL/${fy}/${String(n).padStart(5, '0')}`;
  }
  nudges(limit = 20) { return this.db.prepare('SELECT * FROM whatsapp_nudges ORDER BY ts DESC, rowid DESC LIMIT ?').all(limit).map((r) => ({ ...r, paid: !!r.paid })); }
  nudge(id) { const r = this.db.prepare('SELECT * FROM whatsapp_nudges WHERE message_id = ?').get(id); return r && { ...r, paid: !!r.paid }; }
  nudgeByCall(callId) { const r = callId && this.db.prepare('SELECT * FROM whatsapp_nudges WHERE tool_call_id = ?').get(callId); return r ? { ...r, paid: !!r.paid } : null; }
  nudgesSince(iso) { return this.db.prepare('SELECT * FROM whatsapp_nudges WHERE ts >= ?').all(iso); }
  toolEvents(limit = 60) {
    return this.db.prepare('SELECT * FROM tool_events ORDER BY id DESC LIMIT ?').all(limit)
      .map((r) => ({ ...r, args: p(r.args, {}), result: p(r.result, {}) }));
  }
  latencyStats() {
    const rows = this.db.prepare('SELECT latency_ms FROM latency_log ORDER BY id DESC LIMIT 100').all().map((r) => r.latency_ms).sort((a, b) => a - b);
    if (!rows.length) return { count: 0 };
    const q = (f) => rows[Math.min(rows.length - 1, Math.floor(f * rows.length))];
    return { count: rows.length, p50: Math.round(q(0.5)), p90: Math.round(q(0.9)), min: Math.round(rows[0]) };
  }
  purchaseOrders(limit = 10) { return this.db.prepare('SELECT * FROM purchase_orders ORDER BY ts DESC LIMIT ?').all(limit).map((r) => ({ ...r, items: p(r.items, []) })); }
  poByCall(callId) { const r = callId && this.db.prepare('SELECT * FROM purchase_orders WHERE tool_call_id = ?').get(callId); return r ? { ...r, items: p(r.items, []) } : null; }
  insertPo(o) {
    this.db.prepare('INSERT INTO purchase_orders VALUES (?,?,?,?,?,?,?,?,?)')
      .run(o.po_id, o.ts ?? ts(), o.status, j(o.items), o.total, o.supplier ?? null, o.message ?? null, o.tool_call_id ?? null, o.session_id ?? null);
  }
  /** Rows restored from an older MongoDB snapshot may lack newer seed fields; fill them in. */
  backfillFromSeed() {
    const u = this.db.prepare('UPDATE warehouse_inventory SET cost_price = COALESCE(cost_price, ?), floor_price = COALESCE(floor_price, ?) WHERE sku_id = ?');
    for (const x of INVENTORY) u.run(x.costPrice, x.floorPrice, x.skuId);
  }

  snapshot() {
    return {
      buyers: this.buyers(), inventory: this.inventory(), transactions: this.transactions(40),
      nudges: this.nudges(10), purchaseOrders: this.purchaseOrders(5), toolEvents: this.toolEvents(40), latency: this.latencyStats(), merchant: config.merchant, today: istDate(),
    };
  }

  // ---------- writes (callers wrap multi-step writes in transaction()) ----------
  setStock(skuId, qty) { this.db.prepare('UPDATE warehouse_inventory SET stock_qty = ? WHERE sku_id = ?').run(qty, skuId); }
  setAdvance(buyerId, amt) { this.db.prepare('UPDATE buyers_khata SET advance_balance = ? WHERE id = ?').run(round2(amt), buyerId); }
  setOpen(txId, amt) { this.db.prepare('UPDATE ledger_transactions SET open_amount = ? WHERE tx_id = ?').run(round2(amt), txId); }
  recomputeDue(buyerId) {
    const s = this.db.prepare("SELECT COALESCE(SUM(open_amount),0) AS s FROM ledger_transactions WHERE buyer_id=? AND status='POSTED'").get(buyerId).s;
    this.db.prepare('UPDATE buyers_khata SET current_due = ? WHERE id = ?').run(round2(s), buyerId);
    return round2(s);
  }
  insertTx(t) {
    this.db.prepare(`INSERT INTO ledger_transactions (tx_id, ts, buyer_id, kind, sku_id, quantity, unit_price, amount, payment_mode,
      status, reverses_tx, override_risk, risk_at_commit, invoice, invoice_no, due_date, open_amount, allocations, tool_call_id, session_id, note)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(t.tx_id, t.ts ?? ts(), t.buyer_id, t.kind, t.sku_id ?? null, t.quantity ?? null, t.unit_price ?? null, t.amount,
        t.payment_mode ?? null, t.status ?? 'POSTED', t.reverses_tx ?? null, t.override_risk ? 1 : 0, t.risk_at_commit ?? null,
        t.invoice ? j(t.invoice) : null, t.invoice_no ?? null, t.due_date ?? null, t.open_amount ?? 0,
        t.allocations ? j(t.allocations) : null, t.tool_call_id ?? null, t.session_id ?? null, t.note ?? null);
  }
  markReversed(txId, byTx) { this.db.prepare("UPDATE ledger_transactions SET status='REVERSED', reversed_by=? WHERE tx_id=?").run(byTx, txId); }
  insertNudge(n) {
    this.db.prepare('INSERT INTO whatsapp_nudges VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(n.message_id, n.ts ?? ts(), n.buyer_id, n.amount, n.language, n.upi_link, n.wa_link, n.text, n.delivery_status, n.paid ? 1 : 0, n.tool_call_id ?? null);
  }
  setNudgeStatus(id, status, paid) {
    if (paid == null) this.db.prepare('UPDATE whatsapp_nudges SET delivery_status=? WHERE message_id=?').run(status, id);
    else this.db.prepare('UPDATE whatsapp_nudges SET delivery_status=?, paid=? WHERE message_id=?').run(status, paid ? 1 : 0, id);
  }
  logTool(e) {
    const r = this.db.prepare('INSERT INTO tool_events (ts, session_id, call_id, tool_name, args, result, execution_ms, guardrail, status) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(ts(), e.sessionId ?? null, e.callId ?? null, e.toolName, j(e.args), j(e.result), e.executionMs ?? null, e.guardrail ?? null, e.status ?? null);
    return Number(r.lastInsertRowid);
  }
  updateToolStatus(callId, status) { this.db.prepare('UPDATE tool_events SET status=? WHERE call_id=?').run(status, callId); }
  logLatency(sessionId, ms, kind = 'turn') {
    this.db.prepare('INSERT INTO latency_log (ts, session_id, latency_ms, kind) VALUES (?,?,?,?)').run(ts(), sessionId, ms, kind);
  }

  // ---------- persistence hooks (used by persistence.js) ----------
  columns(table) { return this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name); }
  row(table, pk) { return this.db.prepare(`SELECT * FROM ${table} WHERE ${TABLES[table]} = ?`).get(pk); }
  /** Replace a table's contents with documents loaded from MongoDB (unknown fields ignored). */
  loadTable(table, docs) {
    const cols = this.columns(table);
    this.db.exec(`DELETE FROM ${table}`);
    for (const d of docs) {
      const keys = cols.filter((c) => d[c] !== undefined);
      this.db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map((k) => d[k]));
    }
  }
  outboxBatch(limit = 500) { return this.db.prepare('SELECT seq, tbl, pk FROM outbox ORDER BY seq LIMIT ?').all(limit); }
  outboxPending() { return this.db.prepare('SELECT COUNT(*) AS c FROM outbox').get().c; }
  outboxAck(maxSeq) { this.db.prepare('DELETE FROM outbox WHERE seq <= ?').run(maxSeq); }
  outboxClear() { this.db.exec('DELETE FROM outbox'); }
  /** Queue every row for a full push (first sync into an empty MongoDB). */
  outboxAll() { for (const [t, pk] of Object.entries(TABLES)) this.db.exec(`INSERT INTO outbox (tbl, pk) SELECT '${t}', CAST(${pk} AS TEXT) FROM ${t}`); }
}

let shared;
export const getStore = () => (shared ??= new Store());

// Transactional persistence layer on Node's built-in SQLite (real ACID, zero dependencies).
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { BUYERS, INVENTORY } from './seedData.js';
import { config } from '../lib/env.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS buyers_khata (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases TEXT NOT NULL, phone TEXT,
  preferred_language TEXT NOT NULL, credit_limit REAL NOT NULL, current_due REAL NOT NULL,
  overdue_days INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS warehouse_inventory (
  sku_id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases TEXT NOT NULL, unit TEXT NOT NULL,
  unit_family TEXT NOT NULL, conversions TEXT NOT NULL, unit_price REAL NOT NULL,
  stock_qty REAL NOT NULL CHECK (stock_qty >= 0), reorder_threshold REAL NOT NULL,
  hsn TEXT, gst_rate REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger_transactions (
  tx_id TEXT PRIMARY KEY, ts TEXT NOT NULL, buyer_id TEXT NOT NULL, kind TEXT NOT NULL,
  sku_id TEXT, quantity REAL, unit_price REAL, amount REAL NOT NULL, payment_mode TEXT,
  status TEXT NOT NULL, reverses_tx TEXT, reversed_by TEXT, override_risk INTEGER DEFAULT 0,
  risk_at_commit TEXT, invoice TEXT, tool_call_id TEXT, session_id TEXT, note TEXT
);
CREATE TABLE IF NOT EXISTS whatsapp_nudges (
  message_id TEXT PRIMARY KEY, ts TEXT NOT NULL, buyer_id TEXT NOT NULL, amount REAL NOT NULL,
  language TEXT NOT NULL, upi_link TEXT NOT NULL, wa_link TEXT NOT NULL, text TEXT NOT NULL,
  delivery_status TEXT NOT NULL, paid INTEGER DEFAULT 0, tool_call_id TEXT
);
CREATE TABLE IF NOT EXISTS tool_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, session_id TEXT, call_id TEXT,
  tool_name TEXT NOT NULL, args TEXT, result TEXT, execution_ms REAL, guardrail TEXT, status TEXT
);
CREATE TABLE IF NOT EXISTS latency_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, session_id TEXT, latency_ms REAL NOT NULL, kind TEXT
);
`;

const j = (v) => JSON.stringify(v ?? null);
const p = (v, d = null) => { try { return v == null ? d : JSON.parse(v); } catch { return d; } };
const now = () => new Date().toISOString();

export class Store extends EventEmitter {
  constructor(dbPath = config.dbPath) {
    super();
    if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    const n = this.db.prepare('SELECT COUNT(*) AS c FROM buyers_khata').get().c;
    if (!n) this.seed();
  }

  /** Run fn inside BEGIN/COMMIT; any throw rolls back every write. */
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  seed() {
    this.transaction(() => {
      for (const t of ['buyers_khata', 'warehouse_inventory', 'ledger_transactions', 'whatsapp_nudges', 'tool_events', 'latency_log']) {
        this.db.exec(`DELETE FROM ${t}`);
      }
      const b = this.db.prepare('INSERT INTO buyers_khata VALUES (?,?,?,?,?,?,?,?)');
      for (const x of BUYERS) b.run(x.id, x.name, j(x.aliases), x.phone, x.preferredLanguage, x.creditLimit, x.currentDue, x.overdueDays);
      const i = this.db.prepare('INSERT INTO warehouse_inventory VALUES (?,?,?,?,?,?,?,?,?,?,?)');
      for (const x of INVENTORY) i.run(x.skuId, x.name, j(x.aliases), x.unit, x.unitFamily, j(x.conversions), x.unitPrice, x.stockQty, x.reorderThreshold, x.hsn, x.gstRate);
    });
    this.changed('reset');
  }

  changed(reason, detail) { this.emit('change', { reason, detail, ts: now() }); }

  // ---------- reads ----------
  riskOf(b) {
    const { overdueDaysWarning, overdueDaysBlocked, utilizationWarning } = config.risk;
    if (b.overdueDays > overdueDaysBlocked || b.currentDue >= b.creditLimit) return 'BLOCKED';
    if (b.overdueDays > overdueDaysWarning || b.currentDue > utilizationWarning * b.creditLimit) return 'WARNING';
    return 'SAFE';
  }
  #buyer(r) {
    if (!r) return null;
    const b = {
      id: r.id, name: r.name, aliases: p(r.aliases, []), phone: r.phone, preferredLanguage: r.preferred_language,
      creditLimit: r.credit_limit, currentDue: r.current_due, overdueDays: r.overdue_days,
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
      reorderThreshold: r.reorder_threshold, hsn: r.hsn, gstRate: r.gst_rate,
      lowStock: r.stock_qty < r.reorder_threshold,
    };
  }
  #tx(r) {
    return r && { ...r, invoice: p(r.invoice), override_risk: !!r.override_risk };
  }
  buyers() { return this.db.prepare('SELECT * FROM buyers_khata ORDER BY id').all().map((r) => this.#buyer(r)); }
  buyer(id) { return this.#buyer(this.db.prepare('SELECT * FROM buyers_khata WHERE id = ?').get(id)); }
  inventory() { return this.db.prepare('SELECT * FROM warehouse_inventory ORDER BY sku_id').all().map((r) => this.#sku(r)); }
  sku(id) { return this.#sku(this.db.prepare('SELECT * FROM warehouse_inventory WHERE sku_id = ?').get(id)); }
  transactions(limit = 50) { return this.db.prepare('SELECT * FROM ledger_transactions ORDER BY ts DESC, rowid DESC LIMIT ?').all(limit).map((r) => this.#tx(r)); }
  tx(id) { return this.#tx(this.db.prepare('SELECT * FROM ledger_transactions WHERE tx_id = ?').get(id)); }
  transactionsSince(iso) { return this.db.prepare('SELECT * FROM ledger_transactions WHERE ts >= ? ORDER BY ts').all(iso).map((r) => this.#tx(r)); }
  lastPostedDispatch(buyerId) {
    const sql = buyerId
      ? "SELECT * FROM ledger_transactions WHERE kind='DISPATCH' AND status='POSTED' AND buyer_id=? ORDER BY ts DESC, rowid DESC LIMIT 1"
      : "SELECT * FROM ledger_transactions WHERE kind='DISPATCH' AND status='POSTED' ORDER BY ts DESC, rowid DESC LIMIT 1";
    return this.#tx(buyerId ? this.db.prepare(sql).get(buyerId) : this.db.prepare(sql).get());
  }
  nudges(limit = 20) { return this.db.prepare('SELECT * FROM whatsapp_nudges ORDER BY ts DESC, rowid DESC LIMIT ?').all(limit).map((r) => ({ ...r, paid: !!r.paid })); }
  nudge(id) { const r = this.db.prepare('SELECT * FROM whatsapp_nudges WHERE message_id = ?').get(id); return r && { ...r, paid: !!r.paid }; }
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

  snapshot() {
    return {
      buyers: this.buyers(), inventory: this.inventory(), transactions: this.transactions(40),
      nudges: this.nudges(10), toolEvents: this.toolEvents(40), latency: this.latencyStats(), merchant: config.merchant,
    };
  }

  // ---------- writes (callers wrap multi-step writes in transaction()) ----------
  setStock(skuId, qty) { this.db.prepare('UPDATE warehouse_inventory SET stock_qty = ? WHERE sku_id = ?').run(qty, skuId); }
  setDue(buyerId, due, overdueDays) {
    this.db.prepare('UPDATE buyers_khata SET current_due = ?, overdue_days = ? WHERE id = ?').run(due, overdueDays, buyerId);
  }
  insertTx(t) {
    this.db.prepare(`INSERT INTO ledger_transactions (tx_id, ts, buyer_id, kind, sku_id, quantity, unit_price, amount, payment_mode,
      status, reverses_tx, override_risk, risk_at_commit, invoice, tool_call_id, session_id, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(t.tx_id, t.ts ?? now(), t.buyer_id, t.kind, t.sku_id ?? null, t.quantity ?? null, t.unit_price ?? null, t.amount,
        t.payment_mode ?? null, t.status ?? 'POSTED', t.reverses_tx ?? null, t.override_risk ? 1 : 0, t.risk_at_commit ?? null,
        j(t.invoice), t.tool_call_id ?? null, t.session_id ?? null, t.note ?? null);
  }
  markReversed(txId, byTx) { this.db.prepare("UPDATE ledger_transactions SET status='REVERSED', reversed_by=? WHERE tx_id=?").run(byTx, txId); }
  insertNudge(n) {
    this.db.prepare('INSERT INTO whatsapp_nudges VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(n.message_id, n.ts ?? now(), n.buyer_id, n.amount, n.language, n.upi_link, n.wa_link, n.text, n.delivery_status, n.paid ? 1 : 0, n.tool_call_id ?? null);
  }
  setNudgeStatus(id, status, paid) {
    if (paid == null) this.db.prepare('UPDATE whatsapp_nudges SET delivery_status=? WHERE message_id=?').run(status, id);
    else this.db.prepare('UPDATE whatsapp_nudges SET delivery_status=?, paid=? WHERE message_id=?').run(status, paid ? 1 : 0, id);
  }
  logTool(e) {
    const r = this.db.prepare('INSERT INTO tool_events (ts, session_id, call_id, tool_name, args, result, execution_ms, guardrail, status) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(now(), e.sessionId ?? null, e.callId ?? null, e.toolName, j(e.args), j(e.result), e.executionMs ?? null, e.guardrail ?? null, e.status ?? null);
    return Number(r.lastInsertRowid);
  }
  updateToolStatus(callId, status) { this.db.prepare('UPDATE tool_events SET status=? WHERE call_id=?').run(status, callId); }
  logLatency(sessionId, ms, kind = 'turn') {
    this.db.prepare('INSERT INTO latency_log (ts, session_id, latency_ms, kind) VALUES (?,?,?,?)').run(now(), sessionId, ms, kind);
  }
}

let shared;
export const getStore = () => (shared ??= new Store());

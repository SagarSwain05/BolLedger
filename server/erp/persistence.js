// Durable persistence: MongoDB mirrors the SQLite working store.
//
//   • Boot:  if MongoDB already holds data, hydrate SQLite from it (so restarts / redeploys keep the khata);
//            otherwise push the freshly seeded store to MongoDB.
//   • Run:   SQLite triggers queue every changed row in `outbox`; a debounced flusher upserts/deletes the
//            matching MongoDB documents (the row's current state is the source of truth, so ordering is safe).
//   • Stop:  shutdown awaits a final flush.
//
// Without MONGODB_URI the app runs on SQLite alone (fine for local dev and tests).
import { MongoClient } from 'mongodb';
import { config } from '../lib/env.js';
import { TABLES } from './store.js';

const state = { enabled: false, connected: false, hydratedFrom: null, lastFlushAt: null, lastError: null, flushedRows: 0 };
let client, db, store, timer = null, flushing = null, again = false;

export const persistenceStatus = () => ({ ...state, pending: store && state.enabled ? store.outboxPending() : 0 });

export async function initPersistence(theStore, { uri = config.mongoUri, dbName = config.mongoDb } = {}) {
  store = theStore;
  if (!uri) { state.enabled = false; return persistenceStatus(); }
  state.enabled = true;
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000, appName: 'bolledger', maxPoolSize: 5 });
  await client.connect();
  db = client.db(dbName);
  state.connected = true;

  const hasData = (await db.collection('buyers_khata').countDocuments({}, { limit: 1 })) > 0;
  if (hasData) {
    const loaded = {};
    for (const table of Object.keys(TABLES)) loaded[table] = await db.collection(table).find({}).toArray();
    store.transaction(() => {
      for (const [table, docs] of Object.entries(loaded)) store.loadTable(table, docs);
      store.outboxClear(); // loading is not a change to mirror back
    });
    store.transaction(() => store.backfillFromSeed()); // newer seed fields (mirrored back to MongoDB)
    state.hydratedFrom = 'mongodb';
    store.changed('reset', { source: 'mongodb' });
  } else {
    store.outboxClear();
    store.outboxAll();
    state.hydratedFrom = 'seed';
  }
  await flush();
  store.on('change', schedule);
  client.on('serverHeartbeatFailed', () => { state.connected = false; });
  client.on('serverHeartbeatSucceeded', () => { state.connected = true; });
  return persistenceStatus();
}

function schedule() {
  if (!state.enabled || timer) return;
  timer = setTimeout(() => { timer = null; flush().catch(() => {}); }, 150);
}

/** Push queued row changes to MongoDB. Safe to call concurrently. */
export async function flush() {
  if (!state.enabled || !db) return;
  if (flushing) { again = true; return flushing; }
  flushing = (async () => {
    // Yield first: otherwise an empty outbox finishes synchronously and `finally` clears the lock
    // before this assignment completes, leaving `flushing` stuck on a settled promise forever.
    await null;
    try {
      for (;;) {
        const batch = store.outboxBatch(500);
        if (!batch.length) break;
        const byTable = new Map();
        for (const { tbl, pk } of batch) (byTable.get(tbl) ?? byTable.set(tbl, new Set()).get(tbl)).add(pk);
        for (const [table, pks] of byTable) {
          const ops = [];
          for (const pk of pks) {
            const row = store.row(table, pk);
            const _id = String(pk);
            if (row) ops.push({ replaceOne: { filter: { _id }, replacement: { _id, ...row }, upsert: true } });
            else ops.push({ deleteOne: { filter: { _id } } });
          }
          if (ops.length) await db.collection(table).bulkWrite(ops, { ordered: false });
          state.flushedRows += ops.length;
        }
        store.outboxAck(batch[batch.length - 1].seq);
      }
      state.lastFlushAt = new Date().toISOString();
      state.lastError = null;
      state.connected = true;
    } catch (err) {
      state.lastError = String(err.message || err).slice(0, 200);
      // Keep the outbox; retry with backoff.
      setTimeout(schedule, 5000).unref();
    } finally {
      flushing = null;
      if (again) { again = false; schedule(); }
    }
  })();
  return flushing;
}

export async function closePersistence() {
  if (!state.enabled) return;
  clearTimeout(timer); timer = null;
  try { await flush(); } catch {}
  store?.off('change', schedule);
  try { await client?.close(); } catch {}
  state.enabled = false; state.connected = false; db = null;
}

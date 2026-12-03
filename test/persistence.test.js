// MongoDB persistence: data survives a restart (hydrate) — runs when MONGODB_TEST_URI is set (CI provides one).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const uri = process.env.MONGODB_TEST_URI;
process.env.BOLLEDGER_TEST = '1'; // never load .env (production secrets)
process.env.MONGODB_URI = '';
process.env.BOLLEDGER_DB = ':memory:';

test('ledger survives a restart via MongoDB', { skip: !uri && 'set MONGODB_TEST_URI to run' }, async () => {
  const { Store } = await import('../server/erp/store.js');
  const { initPersistence, flush, closePersistence, persistenceStatus } = await import('../server/erp/persistence.js');
  const { MongoClient } = await import('mongodb');
  const dbName = `bolledger_test_${Date.now()}`;

  // Boot 1: empty MongoDB -> seed is pushed.
  const a = new Store(':memory:');
  const s1 = await initPersistence(a, { uri, dbName });
  assert.equal(s1.hydratedFrom, 'seed');
  a.transaction(() => { a.setStock('SKU-OIL-15', 77); a.setAdvance('BUY-04', 1234); a.insertTx({ tx_id: 'TX-P1', buyer_id: 'BUY-04', kind: 'PAYMENT', amount: 1234 }); });
  a.changed('test');
  await flush();
  assert.equal(persistenceStatus().pending, 0);
  await closePersistence();

  // Boot 2: a brand-new (empty) working store restores everything from MongoDB.
  const b = new Store(':memory:');
  const s2 = await initPersistence(b, { uri, dbName });
  assert.equal(s2.hydratedFrom, 'mongodb');
  // Regression: after an (empty) hydrate flush, later changes must still flush.
  b.transaction(() => b.setStock('SKU-ATTA-50', 33)); b.changed('test');
  await flush();
  assert.equal(persistenceStatus().pending, 0);
  assert.equal(b.sku('SKU-OIL-15').stockQty, 77);
  assert.equal(b.buyer('BUY-04').advanceBalance, 1234);
  assert.equal(b.tx('TX-P1').amount, 1234);
  assert.equal(b.buyer('BUY-01').overdueDays, 32); // opening invoice + due date survived

  // Deletes propagate too (reset re-seeds).
  b.seed();
  await flush();
  await closePersistence();
  const c = new MongoClient(uri); await c.connect();
  try {
    assert.equal(await c.db(dbName).collection('ledger_transactions').countDocuments({ tx_id: 'TX-P1' }), 0);
  } finally {
    await c.db(dbName).dropDatabase(); await c.close();
  }
});

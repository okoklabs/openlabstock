import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readBootstrapActivity } from '../src/storage/bootstrap-activity.mjs';
import { effectiveStockTransactions, materialTransactionStats } from '../src/server/inventory-export.mjs';
import { monthlyActivity, recentlyUsedMaterialIds } from '../packages/core/src/domain/inventory/activity.mjs';

test('SQLite workbench and full export agree after corrections, month changes, disposal and probe use', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE transactions(id, material_id, type, quantity, unit, occurred_at, user_id, source_type, operation, correction_of_id);
    CREATE TABLE inventory_events(id, material_id, event_type, occurred_at, user_id, correction_of_id);
  `);
  const now = new Date(2027, 0, 2).getTime();
  const month = new Date(2027, 0, 1).getTime();
  const materials = ['a', 'b', 'probe', 'archived', 'void'].map(id => ({ id, active: id !== 'archived', unit: '盒' }));
  const active = materials.filter(m => m.active);
  const at = offset => new Date(month + offset).toISOString();
  const transactions = [
    { id: 'old', type: 'in', unit: '个', occurredAt: at(-200 * 86400000) },
    { id: 'out', quantity: 0.3, occurredAt: at(-1) },
    { id: 'partial', correctionOfId: 'out', type: 'in', userId: 'manager', quantity: 0.1 },
    { id: 'cancelled', materialId: 'void' },
    { id: 'voided', materialId: 'void', correctionOfId: 'cancelled', type: 'in' },
    { id: 'first', quantity: 0.1 },
    { id: 'other', materialId: 'b', userId: 'manager' },
    { id: 'disposed', materialId: 'b', operation: 'dispose' },
    { id: 'stocktake', materialId: 'b', sourceType: 'inventory_adjustment' },
    { id: 'archived', materialId: 'archived' },
  ].map(row => ({ materialId: 'a', quantity: 1, unit: '盒', userId: 'member', type: 'out', occurredAt: at(0),
    sourceType: 'manual', operation: 'stock', correctionOfId: '', ...row }));
  const events = [
    { id: 'corrected', materialId: 'b' },
    { id: 'correction', materialId: 'b', userId: 'manager', correctionOfId: 'corrected' },
    { id: 'use', materialId: 'probe' },
  ].map(row => ({ userId: 'member', eventType: 'use', occurredAt: at(1), correctionOfId: '', ...row }));
  const insert = db.prepare('INSERT INTO transactions VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (const r of transactions) insert.run(r.id, r.materialId, r.type, r.quantity, r.unit, r.occurredAt, r.userId,
    r.sourceType, r.operation, r.correctionOfId);
  const log = db.prepare('INSERT INTO inventory_events VALUES (?,?,?,?,?,?)');
  for (const e of events) log.run(e.id, e.materialId, e.eventType, e.occurredAt, e.userId, e.correctionOfId);
  const effective = effectiveStockTransactions(transactions);
  for (const actor of ['member', 'manager']) {
    const scope = actor === 'member' ? actor : '';
    const visible = scope ? active : materials;
    const result = readBootstrapActivity(db, materials, actor, scope, now);
    assert.equal(result.transactionTotal, transactions.filter(r => !scope || r.userId === actor).length);
    assert.deepEqual(result.monthly, monthlyActivity(effective, now));
    assert.deepEqual(result.materialStats(visible), materialTransactionStats(visible, effective));
    assert.deepEqual(result.recentlyUsedMaterialIds, recentlyUsedMaterialIds(active, effective, events, actor));
    assert.deepEqual(result.recentlyUsedMaterialIds, scope ? ['probe', 'a'] : ['b']);
    assert.equal(result.materialStats(visible)[0].currentUnit.totalOut, 0.3);
  }
});

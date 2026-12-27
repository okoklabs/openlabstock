import assert from 'node:assert/strict';
import test from 'node:test';
import { compareStockAlerts, needsStockAlert, stockAlertSummary } from '../src/domain/inventory/stock-alert.mjs';

test('alert priority uses the available fraction, including sub-unit thresholds and zero', () => {
  const item = (availableQuantity, safetyStock, active = true) => ({ availableQuantity, safetyStock, active });
  const items = [item(0.009, 0.01), item(0.2, 1), item(0, 0), item(0.001, 0.001), item(1, 0), item(0, 2, false)];
  assert.deepEqual(items.filter(needsStockAlert).sort(compareStockAlerts), [items[2], items[1], items[0], items[3]]);
  assert.equal(compareStockAlerts(items[2], item(0, 1)), 0);
});

test('preferences only change visible alerts and totals count materials once across batches', () => {
  const items = [0, 0.5, 1, 2, 0].map((availableQuantity, id) => ({ availableQuantity, id, active: id !== 4, safetyStock: 1 }));
  const batches = [{ materialId: 0 }, { materialId: 0 }, { materialId: 3 }];
  const all = stockAlertSummary(items, batches);
  assert.deepEqual(all.dashboard, { outOfStock: 1, lowStock: 2, expiry: 3, total: 4 });
  const low = stockAlertSummary(items, batches, { showOutOfStock: false, showExpiry: false });
  assert.equal(low.lowStock, 3);
  assert.deepEqual(low.stock, items.slice(1, 3));
  assert.deepEqual(low.expiry, []);
  assert.deepEqual(low.dashboard, { outOfStock: 0, lowStock: 2, expiry: 0, total: 2 });
  assert.deepEqual(stockAlertSummary(items, batches, { showLowStock: false }).dashboard,
    { outOfStock: 1, lowStock: 0, expiry: 3, total: 2 });
});

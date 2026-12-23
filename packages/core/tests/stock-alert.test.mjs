import assert from 'node:assert/strict';
import test from 'node:test';
import { compareStockAlerts, needsStockAlert } from '../src/domain/inventory/stock-alert.mjs';

test('alert priority uses the available fraction, including sub-unit thresholds and zero', () => {
  const item = (availableQuantity, safetyStock, active = true) => ({ availableQuantity, safetyStock, active });
  const items = [item(0.009, 0.01), item(0.2, 1), item(0, 0), item(0.001, 0.001), item(1, 0), item(0, 2, false)];
  assert.deepEqual(items.filter(needsStockAlert).sort(compareStockAlerts), [items[2], items[1], items[0], items[3]]);
  assert.equal(compareStockAlerts(items[2], item(0, 1)), 0);
});

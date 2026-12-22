import test from 'node:test';
import assert from 'node:assert/strict';
import { planStocktakeCompletion, stocktakeQuantitiesEqual } from '@openlabstock/core/application/inventory/stocktake';

test('ordinary stocktakes compare exactly; tracked balances tolerate summation noise only', () => {
  assert.equal(stocktakeQuantitiesEqual('material', 1, 1.0000000001), false);
  assert.equal(stocktakeQuantitiesEqual('inventory_unit', 0.1 + 0.2, 0.3), true);
  assert.equal(stocktakeQuantitiesEqual('inventory_unit', 1, 1.000001), false);
  assert.equal(stocktakeQuantitiesEqual('inventory_unit', 1, 1.0000000001), false);
  assert.equal(stocktakeQuantitiesEqual('inventory_unit', 0, 1e-13), false);
  assert.equal(stocktakeQuantitiesEqual('material', null, null), false);
  assert.equal(stocktakeQuantitiesEqual('inventory_unit', null, 0), false);
});

function fixture() {
  const material = Object.freeze({ id: 'm', name: '试剂', active: true, trackingMode: 'quantity', quantity: 0.3, unit: '克' });
  return {
    stocktake: { title: '复盘', status: 'open', items: [{
      id: 'i', materialId: 'm', materialName: '试剂', scopeType: 'material', materialUnit: '克',
      expectedQuantity: 0.3, currentQuantity: 0.3, countedQuantity: 0.1, reason: '损耗',
    }] },
    currentStore: { materials: [material], inventoryUnits: [] },
    user: { id: 'operator', name: '成员' }, group: { id: 'g', name: '平台' },
    completedAt: '2026-12-22T12:00:00Z', createId: () => 'tx',
  };
}

test('stocktake plans precise adjustments with historical identity and no input mutation', () => {
  const input = fixture();
  const { resolutions: [{ material, transaction }] } = planStocktakeCompletion(input);
  assert.equal(input.currentStore.materials[0].quantity, 0.3);
  assert.equal(material.quantity, 0.1);
  assert.equal(transaction.quantity, 0.2);
  assert.equal(transaction.type, 'out');
  assert.equal(transaction.sourceType, 'inventory_adjustment');
  assert.equal(transaction.userId, 'operator');
  assert.equal(transaction.groupId, 'g');
  assert.equal(transaction.groupName, '平台');
  assert.equal(transaction.occurredAt, input.completedAt);
});

test('a late stocktake conflict discards the whole plan without changing earlier balances', () => {
  const input = fixture();
  input.currentStore.materials.push({ ...input.currentStore.materials[0], id: 'm2', quantity: 0.2 });
  input.stocktake.items.push({ ...input.stocktake.items[0], id: 'i2', materialId: 'm2', currentQuantity: 0.2 });
  const plan = planStocktakeCompletion(input);
  assert.equal(plan.ok, false);
  assert.match(plan.error, /盘点期间库存/);
  assert.equal(plan.resolutions, undefined);
  assert.equal(input.currentStore.materials[0].quantity, 0.3);
});

test('unit stocktake requires manual reconciliation and never creates an automatic adjustment', () => {
  const input = fixture();
  const item = input.stocktake.items[0];
  Object.assign(item, { scopeType: 'inventory_unit', inventoryUnitId: 'u', inventoryUnitLabel: 'A' });
  input.currentStore.inventoryUnits.push({ id: 'u', active: true });
  assert.match(planStocktakeCompletion(input).error, /逐根修正/);
  item.currentQuantity = item.countedQuantity;
  assert.match(planStocktakeCompletion(input).error, /处理说明/);
  item.resolutionNote = '已复核';
  assert.deepEqual(planStocktakeCompletion(input).resolutions, [{ itemId: 'i', material: null, transaction: null }]);
});

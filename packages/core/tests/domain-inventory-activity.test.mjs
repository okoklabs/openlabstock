import assert from 'node:assert/strict';
import test from 'node:test';
import { effectiveMovements, monthlyActivity, recentlyUsedMaterialIds } from '../src/domain/inventory/activity.mjs';

test('monthly cards and trend share the snapshot month across a year boundary', () => {
  const at = (month, day) => new Date(2026, month, day).toISOString();
  const row = (type, month, day) => ({ materialId: 'm', type, occurredAt: at(month, day) });
  const { trend, stats } = monthlyActivity([
    row('in', 6, 31), row('out', 7, 1), row('in', 11, 31), row('out', 12, 1),
    row('out', 12, 1), row('in', 12, 1), row('in', 13, 1), { type: 'in', occurredAt: 'invalid' },
  ], new Date(2027, 0, 1, 12).getTime());
  assert.deepEqual(trend.map(({ label }) => label), ['8月', '9月', '10月', '11月', '12月', '1月']);
  assert.deepEqual(trend.map(({ in: incoming, out }) => [incoming, out]), [[0, 1], [0, 0], [0, 0], [0, 0], [1, 0], [1, 2]]);
  assert.deepEqual(stats, { monthInRecords: 1, monthOutRecords: 2, monthInMaterials: 1, monthOutMaterials: 1 });
});

test('partial corrections keep the original movement, decimal quantities and actor', () => {
  const original = Object.freeze({ id: 'out', userId: 'member', quantity: 0.3 });
  const correction = { correctionOfId: 'out', userId: 'admin', quantity: 0.1 };
  assert.deepEqual([...effectiveMovements([correction, original])], [{ record: original, remaining: 0.2 }]);
  assert.deepEqual([...effectiveMovements([original, correction, { ...correction, quantity: 0.2 }])], []);
});

test('recent usage ranks distinct active materials by the last valid personal activity before limiting', () => {
  const active = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
  const movement = (materialId, day) => ({ materialId, type: 'out', userId: 'member', occurredAt: '2026-01-0' + day });
  const transactions = [
    movement('a', 1), movement('b', 3), movement('a', 3), movement('hidden', 6),
    { ...movement('c', 6), operation: 'dispose' }, { ...movement('c', 7), sourceType: 'inventory_adjustment' },
    { ...movement('c', 8), userId: 'other' }, { ...movement('c', 9), type: 'in' },
  ];
  const events = [
    { ...movement('c', 6), id: 'use', eventType: 'use' },
    { ...movement('c', 7), correctionOfId: 'use', eventType: 'use_correction', userId: 'admin' },
    { ...movement('d', 5), eventType: 'transfer' }, { ...movement('d', 4), eventType: 'use' },
  ];
  assert.deepEqual(recentlyUsedMaterialIds(active, transactions, events, 'member'), ['d', 'b', 'a']);
  assert.deepEqual(recentlyUsedMaterialIds(active, transactions, events, 'member', 2), ['d', 'b']);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { effectiveMovements, recentlyUsedMaterialIds } from '../src/domain/inventory/activity.mjs';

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

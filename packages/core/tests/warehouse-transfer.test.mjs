import assert from 'node:assert/strict';
import test from 'node:test';
import { planWarehouseTransferRecord as plan } from '@openlabstock/core/application/inventory/warehouse-transfer';

const input = { id: 'order', materialId: 'filters', fromId: 'a', toId: 'b', quantity: 0.1 };
const user = { id: 'member', name: '张老师' };
const group = { id: 'lab', name: '实验室' };
const material = { id: 'filters', name: '滤纸', unit: '盒', active: true, trackingMode: 'quantity', quantity: 0.5 };
const rows = [{ id: 'a', name: '一仓', quantity: 0.3 }, { id: 'b', name: '二仓', quantity: 0.2 }];
const now = '2026-12-24T00:00:00.000Z';
const args = { input, user, group, material, rows, now };

test('transfer snapshots exact balances and ignores client-supplied metadata', () => {
  const result = plan({ ...args, input: { ...input, sourceType: 'manual', userId: 'other', fromBalance: 99 } });
  assert.deepEqual(result.transfer, {
    ...input, materialName: '滤纸', unit: '盒', fromBalance: 0.2, toBalance: 0.3,
    fromName: '一仓', toName: '二仓', userId: 'member', userName: '张老师',
    groupId: 'lab', groupName: '实验室', occurredAt: now, sourceType: 'warehouse_transfer',
  });
  assert.deepEqual(rows.map(row => row.quantity), [0.3, 0.2]);
});

test('replay returns the saved snapshot without requiring current balances or names', () => {
  const previous = { ...plan(args).transfer, sequence: 42 };
  const replay = { previous, input, user: { ...user, name: '新姓名' } };
  assert.deepEqual(plan(replay), { transfer: previous, replay: true });
  for (const change of [{ id: 'other' }, { materialId: 'other' }, { fromId: 'c' }, { toId: 'c' }, { quantity: 0.2 }]) {
    assert.ok(plan({ ...replay, input: { ...input, ...change } }).error);
  }
  assert.ok(plan({ ...replay, user: { id: 'other' } }).error);
});

test('invalid or ambiguous warehouse balances never produce a transfer record', () => {
  for (const changes of [
    { now: undefined }, { now: 'invalid' },
    { rows: [...rows, { ...rows[0], quantity: 0 }] },
    { rows: [...rows, { id: 'c', quantity: -1 }], material: { ...material, quantity: -0.5 } },
    { rows: [...rows, { id: 'c', quantity: NaN }], material: { ...material, quantity: null } },
    { material: { ...material, id: 'other' } }, { material: { ...material, quantity: 0.6 } },
    { input: { ...input, quantity: 0.4 } }, { input: { ...input, quantity: 1e-20 } },
  ]) {
    const result = plan({ ...args, ...changes });
    assert.ok(result.error);
    assert.equal(result.transfer, undefined);
  }
});

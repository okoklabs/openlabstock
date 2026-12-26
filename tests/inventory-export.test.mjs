import assert from 'node:assert/strict';
import test from 'node:test';
import { effectiveManualOutboundTransactions, groupConsumptionRows, transactionLabels } from '../src/scripts/inventory-export.mjs';

test('流水导出区分盘点、批量导入、未标明来源的调整和手工登记', () => {
  const adjustment = (counterparty) => transactionLabels({ sourceType: 'inventory_adjustment', counterparty });
  assert.deepEqual(adjustment('盘点差异复核'), { badge: '盘点', source: '盘点调整' });
  assert.deepEqual(adjustment('stocktake'), adjustment('盘点差异复核'));
  assert.deepEqual(adjustment('Excel 批量导入'), { badge: '导入', source: 'Excel 库存调整' });
  assert.deepEqual(adjustment(''), { badge: '调整', source: '库存调整' });
  const manual = { sourceType: 'manual', type: 'out', counterparty: '盘点差异复核' };
  assert.deepEqual(transactionLabels(manual), { badge: '领用', source: '手工登记' });
  assert.equal(transactionLabels({ ...manual, type: 'in' }).badge, '入库');
  assert.equal(transactionLabels({ ...manual, correctionOfId: 'prior' }).badge, '冲销');
  assert.equal(transactionLabels({ ...manual, operation: 'dispose' }).badge, '处置');
});

const material = { id: 'material-1', name: '探针', category: '测试耗材', spec: 'A 型' };

test('分组导出保留微量领用并按十进制合计', () => {
  const rows = [0.1, 0.2, 1e-10].map((quantity, id) => ({
    id: String(id), materialId: material.id, quantity, type: 'out', sourceType: 'manual', unit: '升',
  }));
  const [group] = groupConsumptionRows(rows, [material]);
  assert.equal(group.quantity, 0.3000000001);
  assert.equal(group.records, 3);
});

test('分组消耗使用流水发生时组织快照并扣除全部冲销数量', () => {
  const transactions = [
    {
      id: 'out-old', type: 'out', sourceType: 'manual', materialId: material.id, materialName: material.name,
      quantity: 5, unit: '根', userName: '成员甲', groupId: 'group-1', groupName: '改名前课题组', occurredAt: '2026-08-01T01:00:00.000Z',
    },
    {
      id: 'correction-1', type: 'in', sourceType: 'manual', materialId: material.id, materialName: material.name,
      quantity: 2, unit: '根', userName: '成员甲', groupId: 'group-1', groupName: '改名后课题组', correctionOfId: 'out-old', occurredAt: '2026-08-01T02:00:00.000Z',
    },
    {
      id: 'correction-2', type: 'in', sourceType: 'manual', materialId: material.id, materialName: material.name,
      quantity: 1, unit: '根', userName: '管理员', groupId: 'group-1', groupName: '改名后课题组', correctionOfId: 'out-old', occurredAt: '2026-08-01T03:00:00.000Z',
    },
    {
      id: 'out-new', type: 'out', sourceType: 'manual', materialId: material.id, materialName: material.name,
      quantity: 4, unit: '根', userName: '成员乙', groupId: 'group-1', groupName: '改名后课题组', occurredAt: '2026-08-02T01:00:00.000Z',
    },
    {
      id: 'adjustment', type: 'out', sourceType: 'inventory_adjustment', materialId: material.id, materialName: material.name,
      quantity: 99, unit: '根', userName: '管理员', groupId: 'group-1', groupName: '改名后课题组', occurredAt: '2026-08-03T01:00:00.000Z',
    },
  ];

  const effective = effectiveManualOutboundTransactions(transactions);
  assert.deepEqual(effective.map((record) => [record.id, record.quantity]), [['out-old', 2], ['out-new', 4]]);

  const rows = groupConsumptionRows(transactions, [material]);
  assert.equal(rows.length, 2);
  assert.deepEqual(
    Object.fromEntries(rows.map((row) => [row.groupName, { quantity: row.quantity, records: row.records }])),
    {
      改名前课题组: { quantity: 2, records: 1 },
      改名后课题组: { quantity: 4, records: 1 },
    },
  );
});

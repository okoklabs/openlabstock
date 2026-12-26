import { effectiveMovements } from '../../packages/core/src/domain/inventory/activity.mjs';
import { addReportedQuantity } from '../../packages/core/src/domain/inventory/quantity.mjs';

export function transactionLabels(record) {
  if (record.sourceType === 'inventory_adjustment') {
    if (record.counterparty === '盘点差异复核' || record.counterparty === 'stocktake') return { badge: '盘点', source: '盘点调整' };
    if (record.counterparty === 'Excel 批量导入') return { badge: '导入', source: 'Excel 库存调整' };
    return { badge: '调整', source: '库存调整' };
  }
  const badge = record.correctionOfId ? '冲销' : record.operation === 'dispose' ? '处置' : record.type === 'in' ? '入库' : '领用';
  return { badge, source: '手工登记' };
}

export function effectiveManualOutboundTransactions(transactions) {
  const outbound = [];
  for (const { record, remaining } of effectiveMovements(transactions)) {
    if (record.type === 'out' && record.sourceType === 'manual') outbound.push({ ...record, quantity: remaining });
  }
  return outbound;
}

export function groupConsumptionRows(transactions, materials) {
  const materialsById = new Map(materials.map((material) => [material.id, material]));
  const grouped = new Map();
  for (const record of effectiveManualOutboundTransactions(transactions)) {
    const quantity = record.quantity;
    const groupName = String(record.groupName || '历史未归属');
    const groupIdentity = record.groupId ? `${record.groupId}\u0000${groupName}` : `legacy:${groupName}`;
    const key = `${groupIdentity}\u0000${record.materialId}\u0000${record.unit}`;
    const material = materialsById.get(record.materialId);
    const item = grouped.get(key) ?? {
      groupName,
      materialName: record.materialName,
      category: material?.category ?? '-',
      spec: material?.spec ?? '-',
      quantity: 0,
      unit: record.unit,
      records: 0,
      members: new Set(),
      lastOutAt: record.occurredAt,
    };
    item.quantity = addReportedQuantity(item.quantity, quantity);
    item.records += 1;
    item.members.add(record.userName);
    if (record.occurredAt > item.lastOutAt) item.lastOutAt = record.occurredAt;
    grouped.set(key, item);
  }

  return [...grouped.values()].sort((left, right) => (
    left.groupName.localeCompare(right.groupName, 'zh-CN-u-co-pinyin')
    || left.materialName.localeCompare(right.materialName, 'zh-CN-u-co-pinyin')
    || left.unit.localeCompare(right.unit, 'zh-CN')
  ));
}

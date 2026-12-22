import { effectiveMovements } from '../../packages/core/src/domain/inventory/activity.mjs';
import { addReportedQuantity } from '../../packages/core/src/domain/inventory/quantity.mjs';

export function effectiveStockTransactions(transactions) {
  // Consumers read effectiveQuantity ?? quantity. Only partial corrections need an override.
  return Array.from(effectiveMovements(transactions), ({ record, remaining }) =>
    remaining === record.quantity ? record : { ...record, effectiveQuantity: remaining });
}

export function materialTransactionStats(materials, transactions) {
  const stats = new Map(materials.map((material) => [material.id, {
    materialId: material.id,
    units: new Map(),
    lastInAt: null,
    lastOutAt: null,
  }]));
  for (const record of transactions) {
    const material = stats.get(record.materialId);
    if (!material) continue;
    const unit = String(record.unit ?? '').trim() || '未标注';
    const unitStats = material.units.get(unit) ?? { unit, totalIn: 0, totalOut: 0, inRecords: 0, outRecords: 0 };
    if (record.type === 'in') {
      unitStats.totalIn = addReportedQuantity(unitStats.totalIn, record.effectiveQuantity ?? record.quantity);
      unitStats.inRecords += 1;
      if (!material.lastInAt || record.occurredAt > material.lastInAt) material.lastInAt = record.occurredAt;
    } else {
      unitStats.totalOut = addReportedQuantity(unitStats.totalOut, record.effectiveQuantity ?? record.quantity);
      unitStats.outRecords += 1;
      if (!material.lastOutAt || record.occurredAt > material.lastOutAt) material.lastOutAt = record.occurredAt;
    }
    material.units.set(unit, unitStats);
  }
  return materials.map((material) => {
    const materialStats = stats.get(material.id);
    const unitStats = materialStats?.units.get(material.unit) ?? {
      unit: material.unit,
      totalIn: 0,
      totalOut: 0,
      inRecords: 0,
      outRecords: 0,
    };
    return {
      materialId: material.id,
      currentUnit: unitStats,
      otherUnits: [...(materialStats?.units.values() ?? [])].filter((item) => item.unit !== material.unit),
      lastInAt: materialStats?.lastInAt ?? null,
      lastOutAt: materialStats?.lastOutAt ?? null,
    };
  });
}

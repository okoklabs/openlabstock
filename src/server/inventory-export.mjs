export function effectiveStockTransactions(transactions) {
  const correctedQuantity = new Map();
  transactions.forEach((record) => {
    if (!record.correctionOfId) return;
    correctedQuantity.set(record.correctionOfId, (correctedQuantity.get(record.correctionOfId) ?? 0) + record.quantity);
  });
  return transactions
    .filter((record) => !record.correctionOfId)
    .map((record) => ({ ...record, effectiveQuantity: Math.max(0, record.quantity - (correctedQuantity.get(record.id) ?? 0)) }))
    .filter((record) => record.effectiveQuantity > 1e-9);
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
      unitStats.totalIn += record.effectiveQuantity ?? record.quantity;
      unitStats.inRecords += 1;
      if (!material.lastInAt || record.occurredAt > material.lastInAt) material.lastInAt = record.occurredAt;
    } else {
      unitStats.totalOut += record.effectiveQuantity ?? record.quantity;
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

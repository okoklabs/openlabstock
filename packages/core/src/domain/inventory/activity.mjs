import { addQuantity, addReportedQuantity } from './quantity.mjs';

export function remainingQuantity(quantity, corrected) {
  return corrected ? addQuantity(quantity, -corrected) ?? quantity - corrected : quantity;
}

// Keep original snapshots intact; a correction changes the effective quantity, not the actor or date.
export function* effectiveMovements(transactions) {
  const corrections = new Map();
  for (const record of transactions) {
    if (!record.correctionOfId) continue;
    const previous = corrections.get(record.correctionOfId) ?? 0;
    const delta = Number(record.quantity ?? 0);
    corrections.set(record.correctionOfId, addQuantity(previous, delta) ?? previous + delta);
  }
  for (const record of transactions) {
    if (record.correctionOfId) continue;
    const quantity = Number(record.quantity);
    const corrected = corrections.get(record.id);
    const remaining = remainingQuantity(quantity, corrected);
    if (remaining > 0) yield { record, remaining };
  }
}

// Both cards and the last trend bucket use the local month of the same read snapshot.
export function createMonthlyActivity(observedAtMs) {
  const observed = new Date(observedAtMs);
  const monthNumber = (date) => date.getFullYear() * 12 + date.getMonth();
  const firstMonth = monthNumber(observed) - 5;
  const trend = Array.from({ length: 6 }, (_, index) => ({
    label: `${(firstMonth + index) % 12 + 1}月`, in: 0, out: 0,
  }));
  const inbound = new Set();
  const outbound = new Set();
  const current = trend.at(-1);
  // Local month boundaries, including daylight saving, are fixed for one snapshot.
  const boundaries = Array.from({ length: 7 }, (_, i) =>
    new Date(observed.getFullYear(), observed.getMonth() - 5 + i, 1).getTime());
  function add(record, time = Date.parse(record.occurredAt)) {
    if (!(time >= boundaries[0] && time < boundaries[6])) return;
    let index = 5;
    while (time < boundaries[index]) index--;
    const bucket = trend[index];
    if (!bucket || (record.type !== 'in' && record.type !== 'out')) return;
    bucket[record.type] += 1;
    if (bucket === current) (record.type === 'in' ? inbound : outbound).add(record.materialId);
  }
  const result = () => ({ trend, stats: {
    monthInRecords: current.in, monthOutRecords: current.out,
    monthInMaterials: inbound.size, monthOutMaterials: outbound.size,
  } });
  return { add, result };
}

export function monthlyActivity(effectiveTransactions, observedAtMs) {
  const activity = createMonthlyActivity(observedAtMs);
  for (const record of effectiveTransactions) activity.add(record);
  return activity.result();
}

const usageEvents = new Set(['use', 'state_change', 'access_change', 'transfer']);

// Retain just three personal destinations, even when the ledger is very large.
export function recentDestinations(userId) {
  const choices = [];
  function add(record, time = Date.parse(record.occurredAt)) {
    if (record.userId !== userId || record.type !== 'out' || record.sourceType !== 'manual'
      || record.operation !== 'stock' || !Number.isFinite(time)) return;
    const value = record.counterparty?.trim();
    if (!value) return;
    const index = choices.findIndex(item => item.value === value);
    if (index >= 0) {
      if (choices[index].time >= time) return;
      choices.splice(index, 1);
    }
    choices.push({ value, time });
    choices.sort((a, b) => b.time - a.time || (a.value < b.value ? -1 : 1));
    choices.length = Math.min(3, choices.length);
  }
  return { add, result: () => choices.map(item => item.value) };
}

export function createRecentUsage(activeMaterials, userId) {
  const active = new Set(activeMaterials.map(({ id }) => id));
  const latest = new Map();
  let order = 0;
  function include({ materialId, occurredAt }, time = Date.parse(occurredAt)) {
    if (!active.has(materialId)) return;
    if (time > (latest.get(materialId)?.time ?? -Infinity)) latest.set(materialId, { materialId, time, order: order++ });
  }
  function transaction(record, time) {
    if (record.userId === userId && record.type === 'out' && record.sourceType !== 'inventory_adjustment'
      && record.operation !== 'dispose') include(record, time);
  }
  function event(record) {
    if (record.userId === userId && usageEvents.has(record.eventType)) include(record);
  }
  const result = (limit = 20) => [...latest.values()].sort((a, b) => b.time - a.time || a.order - b.order)
    .slice(0, limit).map(({ materialId }) => materialId);
  return { transaction, event, result };
}

export function recentlyUsedMaterialIds(activeMaterials, effectiveTransactions, events, userId, limit = 20) {
  const recent = createRecentUsage(activeMaterials, userId);
  for (const record of effectiveTransactions) recent.transaction(record);
  const corrected = new Set();
  for (const event of events) if (event.correctionOfId) corrected.add(event.correctionOfId);
  for (const event of events) {
    if (!event.correctionOfId && !corrected.has(event.id)) recent.event(event);
  }
  return recent.result(limit);
}

export function createMaterialStats(materials) {
  const stats = new Map(materials.map((material) => [material.id, {
    materialId: material.id,
    units: new Map(),
    lastInAt: null,
    lastOutAt: null,
  }]));
  function add(record) {
    const material = stats.get(record.materialId);
    if (!material) return;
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
  const result = (visible = materials) => visible.map((material) => {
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
  return { add, result };
}

export function materialTransactionStats(materials, transactions) {
  const totals = createMaterialStats(materials);
  for (const record of transactions) totals.add(record);
  return totals.result();
}

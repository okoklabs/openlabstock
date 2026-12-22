import { addQuantity } from './quantity.mjs';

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
    const remaining = corrected ? addQuantity(quantity, -corrected) ?? quantity - corrected : quantity;
    if (remaining > 1e-9) yield { record, remaining };
  }
}

const usageEvents = new Set(['use', 'state_change', 'access_change', 'transfer']);

export function recentlyUsedMaterialIds(activeMaterials, effectiveTransactions, events, userId, limit = 20) {
  const active = new Set(activeMaterials.map(({ id }) => id));
  const latest = new Map();
  let order = 0;
  function include({ materialId, occurredAt }) {
    if (!active.has(materialId)) return;
    const time = Date.parse(occurredAt);
    if (time > (latest.get(materialId)?.time ?? -Infinity)) latest.set(materialId, { materialId, time, order: order++ });
  }
  for (const record of effectiveTransactions) {
    if (record.userId === userId && record.type === 'out' && record.sourceType !== 'inventory_adjustment'
      && record.operation !== 'dispose') include(record);
  }
  const corrected = new Set();
  for (const event of events) if (event.correctionOfId) corrected.add(event.correctionOfId);
  for (const event of events) {
    if (event.userId === userId && usageEvents.has(event.eventType) && !event.correctionOfId && !corrected.has(event.id)) include(event);
  }
  return [...latest.values()].sort((a, b) => b.time - a.time || a.order - b.order)
    .slice(0, limit).map(({ materialId }) => materialId);
}

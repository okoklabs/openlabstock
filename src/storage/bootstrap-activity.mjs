import {
  createMaterialStats, createMonthlyActivity, createRecentUsage, recentDestinations, remainingQuantity,
} from '../../packages/core/src/domain/inventory/activity.mjs';

// Called inside the same SQLite read transaction as balances, directory and latest page.
// Each original has at most one correction (the partial unique indexes are used below).
export function readBootstrapActivity(db, materials, actorId, scopeId, observedAtMs) {
  const totals = createMaterialStats(materials);
  const monthly = createMonthlyActivity(observedAtMs);
  const recent = createRecentUsage(materials.filter(item => item.active), actorId);
  const destinations = recentDestinations(actorId);
  const transactionTotal = scopeId
    ? db.prepare('SELECT count(*) AS n FROM transactions WHERE user_id = ?').get(scopeId).n
    : db.prepare('SELECT count(*) AS n FROM transactions').get().n;

  // Avoid retaining a second copy of the entire ledger, including strings unrelated to this user.
  const rows = db.prepare(`
    SELECT t.material_id, t.type, t.quantity, t.unit, t.occurred_at,
           CASE WHEN t.type = 'out' AND t.user_id = ? THEN t.source_type END AS own_source,
           CASE WHEN t.type = 'out' AND t.user_id = ? THEN t.operation END AS own_operation, c.quantity AS corrected,
           CASE WHEN t.type = 'out' AND t.user_id = ? THEN t.counterparty END AS destination
    FROM transactions t
    LEFT JOIN transactions c ON c.correction_of_id = t.id AND c.correction_of_id <> ''
    WHERE t.correction_of_id = '' ORDER BY t.rowid`);
  rows.setReturnArrays?.(true);
  for (const raw of rows.iterate(actorId, actorId, actorId)) {
    const [materialId, type, original, unit, occurredAt, sourceType, operation, corrected, counterparty] =
      Array.isArray(raw) ? raw : Object.values(raw);
    const quantity = remainingQuantity(original, corrected);
    if (quantity <= 0) continue;
    const record = { materialId, type, quantity, unit, occurredAt, userId: actorId, sourceType, operation };
    totals.add(record);
    const time = Date.parse(occurredAt);
    monthly.add(record, time);
    if (sourceType !== null) {
      recent.transaction(record, time);
      if (counterparty) destinations.add({ ...record, counterparty }, time);
    }
  }
  const events = db.prepare(`
    SELECT e.material_id AS materialId, e.user_id AS userId, e.event_type AS eventType, e.occurred_at AS occurredAt
    FROM inventory_events e
    WHERE e.user_id = ? AND e.correction_of_id = ''
      AND NOT EXISTS (SELECT 1 FROM inventory_events c WHERE c.correction_of_id <> '' AND c.correction_of_id = e.id)
    ORDER BY e.rowid`);
  for (const event of events.iterate(actorId)) recent.event(event);
  return { transactionTotal, monthly: monthly.result(), recentlyUsedMaterialIds: recent.result(), recentDestinations: destinations.result(), materialStats: totals.result };
}

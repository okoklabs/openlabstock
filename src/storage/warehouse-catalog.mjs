import { inventoryUnitDisplayLabel, statusesForMaterial } from '../../packages/core/src/domain/inventory/detail.mjs';
import { resolveMaterialLabel } from './material-labels.mjs';

export function warehouseMembers(db) {
  return db.prepare(`SELECT u.id, u.username, u.name, u.role, g.name AS groupName, c.user_id IS NOT NULL AS cardBound
    FROM users u LEFT JOIN groups g ON g.id = u.group_id
    LEFT JOIN warehouse_cards c ON c.user_id = u.id WHERE u.active = 1`).all();
}

// Called inside one read snapshot. Stop at the existing result limit before loading
// choices, and never materialize another member's private balances.
export function warehouseCatalog(db, { target, query, userId, quantityOnly, categories, category, offset = 0 }) {
  if (categories) {
    const rows = db.prepare(`SELECT DISTINCT category FROM materials m WHERE active = 1
      AND (tracking_mode = 'quantity' OR (? = 0 AND EXISTS (
        SELECT 1 FROM inventory_units u WHERE u.material_id = m.id AND u.active = 1
      ))) ORDER BY category`).all(Number(Boolean(quantityOnly)));
    return { categories: rows.map(row => row.category) };
  }
  const items = [];
  const matches = (...fields) => !query || fields.join(' ').toLowerCase().includes(query);
  const details = (location, note) => ({ ...(location && { storageLocation: location }), ...(note && { materialNote: note }) });
  const limit = 30;
  let more = false;
  const include = () => {
    if (offset > 0) { offset--; return false; }
    if (items.length === limit) { more = true; return false; }
    return true;
  };
  let tracked = false;
  if (target?.type === 'unit' && quantityOnly) return { unsupported: true };
  if (target?.type === 'material') target = { ...target, id: resolveMaterialLabel(db, target.id) };
  if (target?.type !== 'unit') {
    const sql = 'SELECT id, name, spec, unit, quantity, storage_location, material_note, tracking_mode FROM materials WHERE active = 1';
    const rows = target ? db.prepare(sql + ' AND id = ?').iterate(target.id)
      : db.prepare(sql + " AND tracking_mode = 'quantity' AND (? IS NULL OR category = ?) ORDER BY rowid").iterate(category ?? null, category ?? null);
    for (const { id, name, spec, unit, quantity, storage_location, material_note, tracking_mode } of rows) {
      if (tracking_mode !== 'quantity') {
        if (quantityOnly) return { unsupported: true };
        tracked = true;
        break;
      }
      if (matches(name, spec, storage_location, material_note) && include()) items.push({ ...details(storage_location, material_note), id, name, spec, unit, quantity, kind: 'material' });
      if (more || target) return { items, more };
    }
    if (quantityOnly || (target && !tracked)) return { items };
  }

  const sql = `SELECT u.id, u.material_id AS materialId, u.unit_type AS unitType, u.label,
    u.position_code AS positionCode, m.name, m.unit, m.storage_location, m.material_note FROM inventory_units u
    JOIN materials m ON m.id = u.material_id WHERE u.active = 1 AND m.active = 1`;
  const rows = target ? db.prepare(sql + (target.type === 'unit' ? ' AND u.id = ?' : ' AND u.material_id = ? ORDER BY u.rowid')).iterate(target.id)
    : db.prepare(sql + ' AND (? IS NULL OR m.category = ?) ORDER BY u.rowid').iterate(category ?? null, category ?? null);
  const selected = new Map();
  for (const row of rows) {
    const spec = inventoryUnitDisplayLabel(row);
    if (!matches(row.name, spec, row.storage_location, row.material_note)) continue;
    if (!include()) {
      if (more) break;
      continue;
    }
    const item = { ...details(row.storage_location, row.material_note), id: row.id, materialId: row.materialId, kind: 'unit', name: row.name, spec, unit: row.unit, choices: [] };
    selected.set(row.id, item);
    items.push(item);
  }
  if (!selected.size) return { items, tracked, more };
  const ids = [...new Set([...selected.values()].map(item => item.materialId))];
  const inventoryStatuses = db.prepare(`SELECT id, material_id AS materialId, name, sort_order AS sortOrder, active
    FROM inventory_statuses WHERE usable = 1 AND terminal = 0 AND material_id IN (${ids.map(() => '?')})`).all(...ids);
  const byMaterial = new Map(ids.map(id => [id, statusesForMaterial({ inventoryStatuses }, id)
    .map(({ id, name }) => ({ id, name }))]));
  for (const item of selected.values()) item.statuses = byMaterial.get(item.materialId);
  const balances = db.prepare(`SELECT inventory_unit_id AS unitId, status_id AS statusId,
    access_scope AS accessScope, position_code AS positionCode, quantity FROM inventory_unit_balances
    WHERE inventory_unit_id IN (${[...selected.keys()].map(() => '?')})
    AND quantity > 0 AND (access_scope = 'shared' OR owner_user_id = ?)`).iterate(...selected.keys(), userId);
  for (const { unitId, statusId, accessScope, positionCode, quantity } of balances) {
    const item = selected.get(unitId);
    const status = item.statuses.find(candidate => candidate.id === statusId);
    if (status) item.choices.push({ statusId, statusName: status.name, accessScope, positionCode, quantity });
  }
  return { items, more };
}

// Explicit projections keep storage-only columns out of the transfer.
export const inventoryTables = [
  ['materials', 'id,name,category,quantity,safety_stock,expiry_warning_days,unit,spec,tracking_mode,position_code_help,usage_context_help,storage_location,material_note,active,updated_at', 'id'],
  ['inventory_statuses', 'id,material_id,code,name,usable,terminal,active,sort_order', 'id'],
  ['inventory_units', 'id,material_id,unit_type,label,position_code,capacity,expiry_date,note,active,created_at,updated_at', 'id'],
  ['inventory_unit_balances', 'inventory_unit_id,status_id,access_scope,owner_user_id,position_code,quantity', 'inventory_unit_id,status_id,access_scope,owner_user_id,position_code'],
];

export const ledgerColumns = {
  transactions: 'id,type,material_id,material_name,quantity,unit,user_id,user_name,group_id,group_name,source_type,counterparty,note,occurred_at,operation,inventory_unit_id,inventory_unit_label,status_id,status_name,access_scope,owner_user_id,owner_name,position_code,correction_of_id',
  inventory_events: 'id,material_id,material_name,inventory_unit_id,inventory_unit_label,quantity,event_type,from_status_id,from_status_name,to_status_id,to_status_name,from_access_scope,from_owner_user_id,from_owner_name,from_position_code,to_access_scope,to_owner_user_id,to_owner_name,to_position_code,user_id,user_name,group_id,group_name,counterparty,note,correction_of_id,occurred_at',
};

function exactKeys(row, fields) {
  return row && typeof row === 'object' && !Array.isArray(row) &&
    Object.keys(row).length === fields.length && fields.every(key => Object.hasOwn(row, key));
}

const flags = new Set(['active', 'usable', 'terminal', 'is_default']);
const amounts = new Set(['quantity', 'capacity', 'safety_stock']);
function validValue(key, value) {
  if (flags.has(key)) return value === 0 || value === 1;
  if (amounts.has(key)) return Number.isFinite(value) && value >= 0;
  if (key === 'sort_order') return Number.isSafeInteger(value);
  if (key === 'expiry_warning_days') return Number.isInteger(value) && value >= 0 && value <= 3650;
  return typeof value === 'string' && !value.includes('\0');
}

function rowsMatch(rows, columns) {
  const fields = columns.split(',');
  return Array.isArray(rows) && rows.every(row => exactKeys(row, fields) && fields.every(key => validValue(key, row[key])));
}

export function hasMigrationFields(snapshot) {
  if (!exactKeys(snapshot, ['digest', 'baseline', 'history'])) return false;
  const { baseline, history } = snapshot;
  return exactKeys(baseline, ['groups', 'members', 'inventory']) &&
    rowsMatch(baseline.groups, 'id,name,is_default') &&
    rowsMatch(baseline.members, 'id,name,group_id,active,username') &&
    exactKeys(baseline.inventory, inventoryTables.map(([name]) => name)) &&
    inventoryTables.every(([name, columns]) => rowsMatch(baseline.inventory[name], columns)) &&
    exactKeys(history, Object.keys(ledgerColumns)) &&
    Object.entries(ledgerColumns).every(([name, columns]) => rowsMatch(history[name], columns));
}

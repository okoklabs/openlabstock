import { validateStorageContext } from './port.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const TENANT_TRANSFER_VERSION = 1;

const TABLES = Object.freeze([
  'settings',
  'materials',
  'inventory_statuses',
  'inventory_units',
  'inventory_unit_balances',
  'inventory_events',
  'transactions',
  'stocktakes',
  'stocktake_items',
  'audit_logs',
]);

export class TenantTransferError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TenantTransferError';
    this.code = code;
  }
}

function contextValue(context) {
  const resolved = validateStorageContext(context);
  if (!UUID.test(resolved.tenantId)) throw new TenantTransferError('INVALID_TENANT', 'tenantId must be a UUID for transfer');
  return resolved;
}

function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TenantTransferError('INVALID_TRANSFER', `${field} must be an object`);
  }
  return value;
}

function rowsFor(snapshot, table) {
  const rows = snapshot.tables?.[table];
  if (!Array.isArray(rows)) throw new TenantTransferError('INVALID_TRANSFER', `tables.${table} must be an array`);
  return rows;
}

function ensureTeam(row, tenantId, table, index) {
  if (String(row.team_id ?? '') !== tenantId) {
    throw new TenantTransferError('CROSS_TENANT_REFERENCE', `${table}[${index}] has a different team_id`);
  }
}

function ensureUnique(rows, field, table) {
  const values = new Set();
  rows.forEach((row, index) => {
    const value = String(row[field] ?? '');
    if (!value || values.has(value)) throw new TenantTransferError('INVALID_TRANSFER', `${table}[${index}] has duplicate ${field}`);
    values.add(value);
  });
  return values;
}

function ensureReference(value, values, field) {
  if (value != null && value !== '' && !values.has(String(value))) {
    throw new TenantTransferError('CROSS_TENANT_REFERENCE', `${field} points outside the exported tenant`);
  }
}

/**
 * Validate a tenant export before a restore or offline inspection. The
 * validator rejects team mixing and references to rows absent from the same
 * snapshot. It never trusts a client supplied team id.
 */
export function validateTenantSnapshot(snapshot, context) {
  const resolved = contextValue(context);
  object(snapshot, 'snapshot');
  if (snapshot.version !== TENANT_TRANSFER_VERSION) {
    throw new TenantTransferError('UNSUPPORTED_TRANSFER_VERSION', 'unsupported tenant transfer version');
  }
  if (String(snapshot.tenantId ?? '') !== resolved.tenantId) {
    throw new TenantTransferError('CROSS_TENANT_REFERENCE', 'snapshot tenant does not match the resolved tenant');
  }
  object(snapshot.tables, 'tables');
  for (const table of TABLES) {
    const rows = rowsFor(snapshot, table);
    rows.forEach((row, index) => {
      object(row, `${table}[${index}]`);
      ensureTeam(row, resolved.tenantId, table, index);
    });
  }

  const materials = ensureUnique(rowsFor(snapshot, 'materials'), 'id', 'materials');
  const statuses = ensureUnique(rowsFor(snapshot, 'inventory_statuses'), 'id', 'inventory_statuses');
  const units = ensureUnique(rowsFor(snapshot, 'inventory_units'), 'id', 'inventory_units');
  const transactions = ensureUnique(rowsFor(snapshot, 'transactions'), 'id', 'transactions');
  const events = ensureUnique(rowsFor(snapshot, 'inventory_events'), 'id', 'inventory_events');
  const stocktakes = ensureUnique(rowsFor(snapshot, 'stocktakes'), 'id', 'stocktakes');
  const items = ensureUnique(rowsFor(snapshot, 'stocktake_items'), 'id', 'stocktake_items');

  rowsFor(snapshot, 'inventory_statuses').forEach((row) => ensureReference(row.material_id, materials, 'inventory_statuses.material_id'));
  rowsFor(snapshot, 'inventory_units').forEach((row) => ensureReference(row.material_id, materials, 'inventory_units.material_id'));
  rowsFor(snapshot, 'inventory_unit_balances').forEach((row) => {
    ensureReference(row.inventory_unit_id, units, 'inventory_unit_balances.inventory_unit_id');
    ensureReference(row.status_id, statuses, 'inventory_unit_balances.status_id');
  });
  rowsFor(snapshot, 'inventory_events').forEach((row) => {
    ensureReference(row.material_id, materials, 'inventory_events.material_id');
    ensureReference(row.inventory_unit_id, units, 'inventory_events.inventory_unit_id');
    ensureReference(row.from_status_id, statuses, 'inventory_events.from_status_id');
    ensureReference(row.to_status_id, statuses, 'inventory_events.to_status_id');
    ensureReference(row.correction_of_id, events, 'inventory_events.correction_of_id');
  });
  rowsFor(snapshot, 'transactions').forEach((row) => {
    ensureReference(row.material_id, materials, 'transactions.material_id');
    ensureReference(row.correction_of_id, transactions, 'transactions.correction_of_id');
  });
  rowsFor(snapshot, 'stocktake_items').forEach((row) => {
    ensureReference(row.stocktake_id, stocktakes, 'stocktake_items.stocktake_id');
    ensureReference(row.material_id, materials, 'stocktake_items.material_id');
    ensureReference(row.inventory_unit_id, units, 'stocktake_items.inventory_unit_id');
  });

  return Object.freeze({
    version: TENANT_TRANSFER_VERSION,
    tenantId: resolved.tenantId,
    counts: Object.fromEntries(TABLES.map((table) => [table, rowsFor(snapshot, table).length])),
  });
}

/** Export all prototype business rows for exactly one resolved tenant. */
export async function exportTenantSnapshot(client, context) {
  if (!client || typeof client.query !== 'function') throw new TypeError('PostgreSQL client is required');
  const resolved = contextValue(context);
  const tables = {};
  for (const table of TABLES) {
    const result = await client.query(`select * from okklab_shared.${table} where team_id = $1`, [resolved.tenantId]);
    tables[table] = result.rows;
  }
  const snapshot = {
    version: TENANT_TRANSFER_VERSION,
    tenantId: resolved.tenantId,
    exportedAt: new Date().toISOString(),
    tables,
  };
  validateTenantSnapshot(snapshot, resolved);
  return snapshot;
}

/**
 * Restore is intentionally validation-only in this phase. A future writer
 * will execute an ordered merge inside a transaction after attachment and
 * conflict semantics are finalized. Returning a plan prevents callers from
 * accidentally treating an unverified JSON blob as a restore.
 */
export function planTenantRestore(snapshot, context) {
  return validateTenantSnapshot(snapshot, context);
}

export { TABLES as TENANT_TRANSFER_TABLES };

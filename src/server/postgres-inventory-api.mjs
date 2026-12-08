import { randomUUID } from 'node:crypto';
import { hashPassword, verifyPassword } from '../../password.mjs';
import { PostgresCommandError } from '../storage/postgres-commands.mjs';
import { inventorySummary, inventoryUnitDisplayLabel, inventoryUnitPayload } from './inventory-detail.mjs';
import { inventoryExpiryInfo } from './inventory-expiry.mjs';
import { materialTransactionStats, effectiveStockTransactions } from './inventory-export.mjs';
import { encodeRecordCursor, recordPageOptions } from './record-query.mjs';
import { queryPostgresStockRecords } from '../storage/postgres-records.mjs';
import { importPostgresQuantities } from '../storage/postgres-quantity-import.mjs';
import { postgresAuditPageOptions, queryPostgresAuditLogs } from '../storage/postgres-audit.mjs';
import { StorageContextError, validateStorageContext } from '../storage/port.mjs';
import packageMetadata from '../../package.json' with { type: 'json' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const READ_METHODS = new Set(['GET']);
const WRITE_METHODS = new Set(['POST']);

export class PostgresInventoryApiError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'PostgresInventoryApiError';
    this.code = code;
    this.status = status;
  }
}

function requiredAdapter(storage) {
  if (!storage || typeof storage !== 'object') {
    throw new PostgresInventoryApiError('STORAGE_REQUIRED', 'shared PostgreSQL storage is required', 500);
  }
  for (const method of ['withRead', 'withWrite', 'createCommands']) {
    if (typeof storage[method] !== 'function') {
      throw new PostgresInventoryApiError('STORAGE_INVALID', `shared PostgreSQL storage is missing ${method}()`, 500);
    }
  }
  return storage;
}

function resolveContext(context) {
  const resolved = validateStorageContext(context);
  if (!UUID.test(resolved.tenantId) || !UUID.test(resolved.actorUserId)) {
    throw new PostgresInventoryApiError('CONTEXT_INVALID', 'tenant and actor must be UUIDs', 400);
  }
  return resolved;
}

function normalizePath(path) {
  const value = String(path ?? '').trim();
  if (!value.startsWith('/')) throw new PostgresInventoryApiError('PATH_INVALID', 'request path is invalid', 400);
  return value.length > 1 ? value.replace(/\/+$/u, '') : value;
}

function queryValue(query, key) {
  if (query instanceof URLSearchParams) return query.get(key);
  if (!query || typeof query !== 'object') return null;
  const value = query[key];
  return Array.isArray(value) ? value[0] ?? null : value ?? null;
}

function booleanQuery(query, key) {
  const value = queryValue(query, key);
  if (value == null || value === '') return false;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes'].includes(normalized)) return true;
  if (['0', 'false', 'no'].includes(normalized)) return false;
  throw new PostgresInventoryApiError('QUERY_INVALID', `${key} must be a boolean`, 400);
}

function numberQuery(query, key, fallback) {
  const value = queryValue(query, key);
  if (value == null || value === '') return fallback;
  const result = Number(value);
  if (!Number.isInteger(result) || result < 1 || result > 500) {
    throw new PostgresInventoryApiError('QUERY_INVALID', `${key} must be an integer between 1 and 500`, 400);
  }
  return result;
}

function bodyObject(body) {
  if (body == null) return {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new PostgresInventoryApiError('BODY_INVALID', 'request body must be an object', 400);
  }
  return body;
}

function errorStatus(error) {
  if (String(error?.code ?? '') === '23505') return 409;
  if (String(error?.code ?? '') === '23503') return 409;
  if (String(error?.code ?? '') === '23514') return 400;
  if (String(error?.code ?? '') === '42501') return 403;
  if (error instanceof PostgresCommandError) {
    if (error.code === 'INVALID_INPUT') return 400;
    if (error.code === 'NOT_FOUND') return 404;
    if (error.code === 'CONFLICT') return 409;
    if (error.code === 'FORBIDDEN' || error.code === 'INSUFFICIENT_PRIVILEGE') return 403;
  }
  if (error instanceof StorageContextError) {
    return error.statusCode === 403 || error.code === 'TENANT_CONTEXT_MISMATCH' ? 403 : 400;
  }
  if (error instanceof PostgresInventoryApiError) return error.status;
  return Number.isInteger(error?.statusCode) ? error.statusCode : 500;
}

function errorBody(error, status) {
  if (status >= 500) return { error: '共享库存服务暂时不可用' };
  return { error: String(error?.message ?? '请求无法处理') };
}

function methodNotAllowed(allowed) {
  return { status: 405, body: { error: '请求方法不支持', allowed: [...allowed] } };
}

function pathParts(path) {
  return normalizePath(path).split('/').filter(Boolean);
}

function pathUuid(parts, index, field) {
  const value = parts[index];
  if (!UUID.test(String(value ?? ''))) {
    throw new PostgresInventoryApiError('PATH_INVALID', `${field} must be a UUID`, 400);
  }
  return value;
}

function sharedAliasPath(path) {
  const value = normalizePath(path);
  if (value.startsWith('/api/shared/')) return value;
  const roots = [
    '/api/bootstrap', '/api/settings', '/api/brand-icon', '/api/materials', '/api/transactions', '/api/import',
    '/api/inventory-statuses', '/api/inventory-units', '/api/inventory-events',
    '/api/inventory-anomalies', '/api/stocktakes', '/api/audit-logs',
    '/api/groups', '/api/tags', '/api/users', '/api/profile', '/api/password',
  ];
  const root = roots.find((candidate) => value === candidate || value.startsWith(`${candidate}/`));
  return root ? `/api/shared${value.slice(4)}` : value;
}

async function readCommand(adapter, context, operation) {
  return adapter.withRead(context, async (client, transactionContext) => operation(adapter.createCommands(client, transactionContext)));
}

async function writeCommand(adapter, context, operation) {
  return adapter.withWrite(context, async (client, transactionContext) => operation(adapter.createCommands(client, transactionContext)));
}

function mapSharedSettings(row) {
  if (!row) return null;
  return {
    appName: row.app_name ?? row.appName ?? 'OpenLabStock',
    labName: row.lab_name ?? row.labName ?? '实验室耗材管理系统',
    brandIcon: row.brand_icon_path ?? row.brandIcon ?? '',
    alertPreferences: {
      showOutOfStock: row.show_out_of_stock_alerts ?? true,
      showLowStock: row.show_low_stock_alerts ?? true,
      showExpiry: row.show_expiry_alerts ?? true,
    },
    updatedAt: row.updated_at ?? row.updatedAt ?? null,
  };
}

function sharedSettingsResponse(row) {
  if (!row) return null;
  const { team_id, app_name, lab_name, brand_icon_path, updated_at } = row;
  return { team_id, app_name, lab_name, brand_icon_path, updated_at, ...mapSharedSettings(row) };
}

function mapSharedStocktakeItem(row) {
  return {
    ...row,
    stocktakeId: row.stocktake_id,
    scopeType: row.scope_type,
    materialId: row.material_id,
    materialName: row.material_name,
    materialUnit: row.material_unit,
    trackingMode: row.tracking_mode,
    inventoryUnitId: row.inventory_unit_id ?? '',
    inventoryUnitLabel: row.inventory_unit_label,
    expectedQuantity: Number(row.expected_quantity),
    countedQuantity: row.counted_quantity == null ? null : Number(row.counted_quantity),
    currentQuantity: row.current_quantity == null ? null : Number(row.current_quantity),
    resolutionNote: row.resolution_note,
    countedByUserId: row.counted_by_user_id ?? '',
    countedByName: row.counted_by_name,
    countedAt: row.counted_at ?? '',
    adjustmentTransactionId: row.adjustment_transaction_id ?? '',
    resolvedAt: row.resolved_at ?? '',
  };
}

function mapSharedStocktake(row) {
  return {
    ...row,
    createdByUserId: row.created_by_user_id,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    completedByUserId: row.completed_by_user_id ?? '',
    completedByName: row.completed_by_name,
    completedAt: row.completed_at ?? '',
    cancelledByUserId: row.cancelled_by_user_id ?? '',
    cancelledByName: row.cancelled_by_name,
    cancelledAt: row.cancelled_at ?? '',
    cancellationReason: row.cancellation_reason,
    itemCount: Number(row.item_count ?? 0),
    countedCount: Number(row.counted_count ?? 0),
    differenceCount: Number(row.difference_count ?? 0),
    adjustmentCount: Number(row.adjustment_count ?? 0),
    ...(row.items ? { items: row.items.map(mapSharedStocktakeItem) } : {}),
  };
}

function mapSharedMaterial(row) {
  if (!row) return null;
  return { ...row, availableQuantity: Number(row.availableQuantity ?? row.quantity ?? 0) };
}

function sharedInventoryStore({ material, statuses, units, balances }) {
  return {
    materials: [material],
    inventoryStatuses: statuses.map((status) => ({
      id: status.id,
      materialId: status.material_id,
      code: status.code,
      name: status.name,
      usable: status.usable,
      terminal: status.terminal,
      active: status.active,
      sortOrder: status.sort_order,
    })),
    inventoryUnits: units.map((unit) => ({
      id: unit.id,
      materialId: unit.material_id,
      unitType: unit.unit_type,
      label: unit.label,
      positionCode: unit.position_code,
      capacity: Number(unit.capacity),
      expiryDate: unit.expiry_date ?? '',
      note: unit.note,
      active: unit.active,
      createdAt: unit.created_at,
      updatedAt: unit.updated_at,
    })),
    inventoryUnitBalances: balances.map((balance) => ({
      inventoryUnitId: balance.inventory_unit_id,
      statusId: balance.status_id,
      accessScope: balance.access_scope,
      ownerUserId: balance.owner_user_id,
      positionCode: balance.position_code,
      quantity: Number(balance.quantity),
    })),
    users: balances.filter((balance) => balance.owner_name != null).map((balance) => ({
      id: balance.owner_user_id,
      name: balance.owner_name,
    })),
  };
}

function mapSharedInventoryDetail(detail, { unitId, includeInactive, observedAt = Date.now() }) {
  const { material, units } = detail;
  const store = sharedInventoryStore(detail);
  const rawUnitsById = new Map(units.map((unit) => [unit.id, unit]));
  const summary = inventorySummary(store, material.id, observedAt);
  const displayedUnits = store.inventoryUnits
    .filter((unit) => unitId ? unit.id === unitId.toLowerCase() : unit.active || includeInactive)
    .map((unit) => ({ ...rawUnitsById.get(unit.id), ...inventoryUnitPayload(store, unit, observedAt) }))
    .sort((left, right) => left.displayLabel.localeCompare(right.displayLabel, 'zh-CN', { numeric: true }));
  return {
    material: mapSharedMaterial({
      ...material,
      availableQuantity: material.trackingMode === 'quantity' ? material.quantity : summary.sharedUsable,
    }),
    summary,
    statuses: summary.statuses.filter((status) => status.active || includeInactive),
    units: displayedUnits,
    total: displayedUnits.length,
  };
}

function mapSharedTransaction(row) {
  if (!row) return null;
  return {
    ...row,
    userId: row.actor_user_id ?? row.userId ?? '',
    userName: row.actor_name ?? row.userName ?? '',
    groupId: row.group_id ?? row.groupId ?? '',
    groupName: row.group_name ?? row.groupName ?? '',
    materialId: row.material_id ?? row.materialId ?? '',
    materialName: row.material_name ?? row.materialName ?? '',
    sourceType: row.source_type ?? row.sourceType ?? 'manual',
    inventoryUnitId: row.inventory_unit_id ?? row.inventoryUnitId ?? '',
    inventoryUnitLabel: row.inventory_unit_label ?? row.inventoryUnitLabel ?? '',
    statusId: row.status_id ?? row.statusId ?? '',
    statusName: row.status_name ?? row.statusName ?? '',
    accessScope: row.access_scope ?? row.accessScope ?? '',
    ownerUserId: row.owner_user_id ?? row.ownerUserId ?? '',
    ownerName: row.owner_name ?? row.ownerName ?? '',
    positionCode: row.position_code ?? row.positionCode ?? '',
    quantity: Number(row.quantity ?? 0),
    occurredAt: row.occurred_at || row.occurredAt ? new Date(row.occurred_at ?? row.occurredAt).toISOString() : null,
    correctionOfId: row.correction_of_id ?? row.correctionOfId ?? '',
  };
}

function mapSharedInventoryEvent(row) {
  return {
    ...row,
    materialId: row.material_id,
    materialName: row.material_name,
    unit: row.material_unit,
    inventoryUnitId: row.inventory_unit_id,
    inventoryUnitLabel: row.inventory_unit_label,
    eventType: row.event_type,
    fromStatusId: row.from_status_id ?? '',
    fromStatusName: row.from_status_name,
    fromAccessScope: row.from_access_scope,
    fromOwnerUserId: row.from_owner_user_id ?? '',
    fromOwnerName: row.from_owner_name,
    fromPositionCode: row.from_position_code,
    toStatusId: row.to_status_id ?? '',
    toStatusName: row.to_status_name,
    toAccessScope: row.to_access_scope,
    toOwnerUserId: row.to_owner_user_id ?? '',
    toOwnerName: row.to_owner_name,
    toPositionCode: row.to_position_code,
    userId: row.actor_user_id ?? '',
    userName: row.actor_name ?? '',
    groupName: '',
    quantity: Number(row.quantity),
    correctionOfId: row.correction_of_id ?? '',
    occurredAt: new Date(row.occurred_at).toISOString(),
  };
}

function sharedBootstrapUser(actorUserId, actorRole = 'member') {
  const role = ['owner', 'admin', 'inventory', 'member', 'viewer'].includes(actorRole) ? actorRole : 'member';
  return {
    id: actorUserId,
    username: 'fine-user',
    accountManagedBy: 'fine',
    name: 'OKK 账号用户',
    note: '',
    role,
    groupId: '',
    tagIds: [],
    active: true,
    lastLoginAt: null,
    isOwner: role === 'owner',
  };
}

async function writeLocalAudit(client, context, action, objectType, objectId, detail = {}) {
  // An explicit conflict target also applies the audit SELECT policy to the insert.
  await client.query(
    `insert into okklab_shared.audit_logs
       (team_id, actor_user_id, request_id, action, object_type, object_id, detail)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb)
     on conflict do nothing`,
    [context.tenantId, context.actorUserId, context.requestId, action, objectType, objectId == null ? null : String(objectId), JSON.stringify(detail)],
  );
}

async function lockSharedGroupWrites(client, teamId) {
  // Acquire a single team lock before touching group rows, including when a group does not exist yet.
  await client.query("select pg_advisory_xact_lock(hashtextextended('okklab.groups:' || $1::uuid::text, 0))", [teamId]);
}

function mapSharedGroup(row) {
  return { id: row.id, name: row.name, isDefault: Boolean(row.is_default ?? row.isDefault) };
}

function mapSharedTag(row) {
  return { id: row.id, name: row.name };
}

function mapSharedAccount(row, tagIds = []) {
  if (!row) return null;
  const user = {
    id: row.id,
    username: row.username,
    name: row.name,
    note: row.note ?? '',
    role: row.role ?? 'member',
    groupId: row.group_id ?? row.groupId ?? '',
    tagIds,
    active: row.active !== false,
    lastLoginAt: row.last_login_at ?? row.lastLoginAt ?? null,
    isOwner: Boolean(row.is_owner ?? row.isOwner),
  };
  return user;
}

function effectiveActorRole(context) {
  if (context.actorRole === 'owner') return 'owner';
  return String(context.actorRole ?? 'member').toLowerCase();
}

function canManageMembersContext(context) {
  return ['owner', 'admin'].includes(effectiveActorRole(context));
}

function canManageSettingsContext(context) {
  return canManageMembersContext(context);
}

function canManageTarget(context, target) {
  const actorRole = effectiveActorRole(context);
  if (!['owner', 'admin'].includes(actorRole)) return false;
  if (target?.isOwner) return actorRole === 'owner' && target.id !== context.actorUserId;
  return actorRole === 'owner' || target?.role !== 'admin';
}

async function readSharedDirectory(client, teamId, actorId, actorRole) {
  const [groupsResult, tagsResult, accountsResult, accountTagsResult] = await Promise.all([
    client.query('select id, team_id, name, is_default from okklab_shared.groups where team_id = $1 order by is_default desc, lower(name), id', [teamId]),
    client.query('select id, team_id, name from okklab_shared.tags where team_id = $1 order by lower(name), id', [teamId]),
    client.query(`select id, team_id, username, name, note, role, group_id, active, is_owner, last_login_at
                    from okklab_shared.accounts where team_id = $1 order by lower(name), id`, [teamId]),
    client.query('select account_id, tag_id from okklab_shared.account_tags where team_id = $1', [teamId]),
  ]);
  const tagIdsByAccount = new Map();
  for (const row of accountTagsResult.rows) {
    const list = tagIdsByAccount.get(row.account_id) ?? [];
    list.push(row.tag_id);
    tagIdsByAccount.set(row.account_id, list);
  }
  const members = accountsResult.rows.map((row) => mapSharedAccount(row, tagIdsByAccount.get(row.id) ?? []));
  const actor = members.find((member) => member.id === actorId) ?? sharedBootstrapUser(actorId, actorRole);
  const publicDirectory = members.filter((member) => member.active).map(({ username: _username, lastLoginAt: _lastLoginAt, ...member }) => member);
  return {
    groups: groupsResult.rows.map(mapSharedGroup),
    tags: tagsResult.rows.map(mapSharedTag),
    members: canManageMembersContext({ actorRole }) ? members : [],
    directory: publicDirectory,
    user: actor,
  };
}

function sharedRecordOptions(query, context) {
  return recordPageOptions({ searchParams: { get: (key) => queryValue(query, key) } }, {
    userId: context.actorUserId,
    canViewAll: true,
    allowMicroseconds: true,
  });
}

function recordPageItem(row) {
  const occurredAt = new Date(row.occurred_at).toISOString();
  return row.kind === 'transaction'
    ? { kind: row.kind, occurredAt, record: mapSharedTransaction(row.record) }
    : { kind: row.kind, occurredAt, event: mapSharedInventoryEvent(row.record) };
}

async function readSharedRecordPage(adapter, context, query) {
  const options = sharedRecordOptions(query, context);
  return adapter.withRead(context, async (client, transactionContext) => {
    const { rows, total, nextCursor } = await queryPostgresStockRecords(client, transactionContext, options);
    return {
      items: rows.map(recordPageItem), total, hasMore: Boolean(nextCursor), nextCursor: encodeRecordCursor(nextCursor),
    };
  });
}

async function readSharedInventorySnapshot(commands, { includeInactive, observedAt, includeUnits = false }) {
  const [rows, details] = await Promise.all([
    commands.listMaterials({ includeInactive }),
    commands.listInventoryExportDetails({ includeInactive }),
  ]);
  const summaryByMaterialId = new Map();
  const inventoryUnits = [];
  const expiryAlerts = [];
  for (const detail of details) {
    const store = sharedInventoryStore(detail);
    const { material } = detail;
    summaryByMaterialId.set(material.id, inventorySummary(store, material.id, observedAt));
    const quantityByUnitId = new Map();
    for (const balance of store.inventoryUnitBalances) {
      quantityByUnitId.set(balance.inventoryUnitId, (quantityByUnitId.get(balance.inventoryUnitId) ?? 0) + balance.quantity);
    }
    for (const unit of store.inventoryUnits) {
      if (includeUnits) inventoryUnits.push(inventoryUnitPayload(store, unit, observedAt));
      const quantity = quantityByUnitId.get(unit.id) ?? 0;
      if (!material.active || !unit.active || quantity <= 0 || !unit.expiryDate) continue;
      const expiry = inventoryExpiryInfo(unit.expiryDate, observedAt, material.expiryWarningDays);
      if (expiry.status !== 'expiring' && expiry.status !== 'expired') continue;
      expiryAlerts.push({
        ...expiry,
        materialId: material.id,
        materialName: material.name,
        inventoryUnitId: unit.id,
        inventoryUnitLabel: inventoryUnitDisplayLabel(unit),
        quantity,
        unit: material.unit,
      });
    }
  }
  expiryAlerts.sort((left, right) => left.daysRemaining - right.daysRemaining);
  return {
    materials: rows.map((material) => {
      const summary = summaryByMaterialId.get(material.id);
      return mapSharedMaterial({
        ...material,
        quantity: includeUnits ? summary?.total ?? material.quantity : material.quantity,
        availableQuantity: summary?.sharedUsable ?? material.quantity,
      });
    }),
    inventorySummaries: [...summaryByMaterialId.values()],
    inventoryUnits,
    expiryAlerts,
  };
}

async function readSharedExport(adapter, context, query) {
  const options = sharedRecordOptions(query, context);
  const recordsOnly = queryValue(query, 'report') === 'records';
  return adapter.withRead(context, async (client, transactionContext) => {
    const { rows } = await queryPostgresStockRecords(client, transactionContext, options, { exportAll: true });
    const transactions = [];
    const inventoryEvents = [];
    for (const row of rows) {
      if (row.kind === 'transaction') transactions.push(mapSharedTransaction(row.record));
      else inventoryEvents.push(mapSharedInventoryEvent(row.record));
    }
    const records = { transactions, total: transactions.length, inventoryEvents, eventTotal: inventoryEvents.length };
    if (recordsOnly) return records;

    const exportedAt = new Date().toISOString();
    const observedAt = Date.parse(exportedAt);
    const actorRole = effectiveActorRole(transactionContext);
    const includeInactive = ['owner', 'admin', 'inventory'].includes(actorRole);
    const commands = adapter.createCommands(client, transactionContext);
    const [settings, { groups, directory }, snapshot] = await Promise.all([
      commands.readSettings().then((value) => mapSharedSettings(value ?? {})),
      readSharedDirectory(client, transactionContext.tenantId, transactionContext.actorUserId, actorRole),
      readSharedInventorySnapshot(commands, { includeInactive, observedAt, includeUnits: true }),
    ]);
    return {
      ...records,
      exportedAt,
      settings,
      groups,
      directory,
      ...snapshot,
      materialStats: materialTransactionStats(snapshot.materials, effectiveStockTransactions(transactions)),
    };
  }, { consistentSnapshot: !recordsOnly });
}

async function readSharedMonthlyStats(client, tenantId, observedAt) {
  const { rows } = await client.query(
    `with report as (
       select date_trunc('month', $2::timestamptz at time zone 'Asia/Shanghai') as current_month
     ), months as (
       select generate_series(current_month - interval '5 months', current_month, interval '1 month') as month
         from report
     ), corrections as (
       select correction_of_id, sum(quantity) as quantity
         from okklab_shared.transactions
        where team_id = $1 and correction_of_id is not null
        group by correction_of_id
     ), effective_records as (
       select date_trunc('month', recorded.occurred_at at time zone 'Asia/Shanghai') as month,
              recorded.type, recorded.material_id
         from okklab_shared.transactions recorded
         left join corrections on corrections.correction_of_id = recorded.id
         cross join report
        where recorded.team_id = $1 and recorded.correction_of_id is null
          and recorded.occurred_at >= ((current_month - interval '5 months') at time zone 'Asia/Shanghai')
          and recorded.occurred_at < ((current_month + interval '1 month') at time zone 'Asia/Shanghai')
          and recorded.quantity > coalesce(corrections.quantity, 0)
     )
     select extract(month from months.month)::integer as month,
            count(effective_records.type) filter (where type = 'in') as in_count,
            count(effective_records.type) filter (where type = 'out') as out_count,
            count(distinct material_id) filter (where type = 'in') as in_materials,
            count(distinct material_id) filter (where type = 'out') as out_materials
       from months left join effective_records using (month)
      group by months.month order by months.month`,
    [tenantId, new Date(observedAt).toISOString()],
  );
  return rows;
}

async function readSharedBootstrap(adapter, context, query) {
  const actorRole = effectiveActorRole(context);
  const includeInactive = ['owner', 'admin', 'inventory'].includes(actorRole)
    && (queryValue(query, 'includeInactive') == null || booleanQuery(query, 'includeInactive'));
  const observedAt = Date.now();
  return adapter.withRead(context, async (client, transactionContext) => {
    const commands = adapter.createCommands(client, transactionContext);
    const [rawSettings, { materials, inventorySummaries, expiryAlerts }, rawTransactions, identity, months, total] = await Promise.all([
      commands.readSettings(),
      readSharedInventorySnapshot(commands, { includeInactive, observedAt }),
      commands.listTransactions({ limit: Math.min(30, numberQuery(query, 'limit', 30)) }),
      readSharedDirectory(client, context.tenantId, context.actorUserId, actorRole),
      readSharedMonthlyStats(client, context.tenantId, observedAt),
      client.query('select count(*) as total from okklab_shared.transactions where team_id = $1', [context.tenantId]),
    ]);
    const settings = mapSharedSettings(rawSettings ?? {});
    const transactions = rawTransactions.map(mapSharedTransaction);
    const activeMaterials = materials.filter((material) => material.active);
    const lowStock = activeMaterials.filter((material) => material.availableQuantity <= material.safetyStock);
    const empty = lowStock.filter((material) => material.availableQuantity <= 0);
    const low = lowStock.filter((material) => material.availableQuantity > 0);
    const preferences = settings.alertPreferences;
    const displayedEmpty = preferences.showOutOfStock ? empty : [];
    const displayedLow = preferences.showLowStock ? low : [];
    const displayedExpiry = preferences.showExpiry ? expiryAlerts : [];
    const warningMaterialIds = new Set([
      ...displayedEmpty.map((material) => material.id),
      ...displayedLow.map((material) => material.id),
      ...displayedExpiry.map((alert) => alert.materialId),
    ]);
    const current = months.at(-1);
    return {
      ...identity,
      settings,
      materials,
      transactions,
      transactionTotal: Number(total.rows[0].total),
      inventorySummaries,
      expiryAlerts,
      stats: {
        items: activeMaterials.length,
        categories: new Set(activeMaterials.map((material) => material.category)).size,
        lowStock: lowStock.length,
        warningCount: warningMaterialIds.size,
        expiry: expiryAlerts.length,
        normalStock: activeMaterials.length - lowStock.length,
        monthInRecords: Number(current.in_count),
        monthOutRecords: Number(current.out_count),
        monthInMaterials: Number(current.in_materials),
        monthOutMaterials: Number(current.out_materials),
        dashboard: { outOfStock: displayedEmpty.length, lowStock: displayedLow.length, expiry: displayedExpiry.length, total: warningMaterialIds.size },
      },
      trend: months.map((month) => ({ label: `${month.month}月`, in: Number(month.in_count), out: Number(month.out_count) })),
      version: String(process.env.APP_VERSION ?? packageMetadata.version ?? 'dev'),
    };
  }, { consistentSnapshot: true });
}

/**
 * Handle the shared PostgreSQL inventory API.  The same controller is used
 * by the wildcard runtime and by the OKK Fine application bridge, so every
 * business operation receives its tenant context from the authenticated
 * server resolver.
 *
 * The caller authenticates the bearer token and creates `context` with
 * `resolveSupabaseStorageContext` before calling this controller. The
 * controller never trusts a tenant id from the request body.
 */
export async function handlePostgresInventoryRequest({
  method = 'GET',
  path,
  query = {},
  body = {},
  context,
  storage,
} = {}) {
  try {
    const normalizedMethod = String(method).toUpperCase();
    const normalizedPath = sharedAliasPath(path);
    const resolvedContext = resolveContext(context);
    const adapter = requiredAdapter(storage);
    const parts = pathParts(normalizedPath);

    // Fine is the control-plane identity. Direct Fine access is reserved for
    // the paid team owner. Ordinary members and Lab admins continue through
    // team-local accounts and never need an OKK account.
    if (resolvedContext.authMode === 'fine-owner' && effectiveActorRole(resolvedContext) !== 'owner') {
      return { status: 403, body: { error: '只有团队负责人可用 OKK 账号登录，管理员和组员请使用团队账号' } };
    }

    // The Fine owner uses this small control-plane probe before the local
    // login screen can offer first-time setup or recovery.  It deliberately
    // returns no password material and is only available through the Fine
    // owner context (the local member session never reaches authMode=fine).
    if (normalizedPath === '/api/shared/local-auth/status' && normalizedMethod === 'GET') {
      if (effectiveActorRole(resolvedContext) !== 'owner') {
        return { status: 403, body: { error: '只有 OKK Lab 付费团队所有者可以查看管理员状态' } };
      }
      const result = await adapter.withRead(resolvedContext, async (client) => {
        const owner = await client.query(
          `select id, team_id, username, name, note, role, group_id, active, is_owner, last_login_at
             from okklab_shared.accounts
            where team_id = $1 and is_owner and active
            order by created_at, id
            limit 1`,
          [resolvedContext.tenantId],
        );
        return owner.rows[0] ? mapSharedAccount(owner.rows[0]) : null;
      });
      return { status: 200, body: { initialized: Boolean(result), user: result } };
    }

    if (normalizedPath === '/api/shared/local-auth/bootstrap' && normalizedMethod === 'POST') {
      if (effectiveActorRole(resolvedContext) !== 'owner') return { status: 403, body: { error: '只有 OKK Lab 付费团队所有者可以初始化本地管理员' } };
      if (typeof adapter.provisionLocalOwner !== 'function') return { status: 503, body: { error: '本地管理员初始化暂不可用' } };
      const input = bodyObject(body);
      const username = String(input.username ?? '').trim();
      const name = String(input.name ?? '').trim();
      const note = String(input.note ?? '').trim();
      const password = String(input.password ?? '');
      if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) throw new PostgresCommandError('INVALID_INPUT', '账号需为 3-32 位字母、数字、点、下划线或短横线');
      if (!name || name.length > 40) throw new PostgresCommandError('INVALID_INPUT', '成员姓名需为 1-40 个字符');
      if (password.length < 8 || password.length > 128) throw new PostgresCommandError('INVALID_INPUT', '密码需为 8-128 位');
      const hashed = hashPassword(password);
      const owner = await adapter.provisionLocalOwner(resolvedContext.tenantId, username, name, note, hashed.salt, hashed.passwordHash);
      await adapter.withWrite(resolvedContext, async (client) => {
        await writeLocalAudit(client, resolvedContext, 'account.owner_bootstrap', 'account', owner?.id ?? null, { username });
      });
      return { status: 201, body: { user: mapSharedAccount(owner ?? {}) } };
    }

    // Recovery is intentionally separate from bootstrap.  Bootstrap can
    // only create the first owner; recovery requires a fresh Fine owner
    // context and revokes every existing local session atomically.
    if (normalizedPath === '/api/shared/local-auth/reset-owner' && normalizedMethod === 'POST') {
      if (effectiveActorRole(resolvedContext) !== 'owner') {
        return { status: 403, body: { error: '只有 OKK Lab 付费团队所有者可以重置管理员密码' } };
      }
      const input = bodyObject(body);
      const password = String(input.password ?? '');
      if (password.length < 8 || password.length > 128) {
        throw new PostgresCommandError('INVALID_INPUT', '密码需为 8-128 位');
      }
      const hashed = hashPassword(password);
      const updated = await adapter.withWrite(resolvedContext, async (client) => {
        const owner = await client.query(
          `select id, username from okklab_shared.accounts
             where team_id = $1 and is_owner and active
             order by created_at, id
             limit 1 for update`,
          [resolvedContext.tenantId],
        );
        if (!owner.rows[0]) throw new PostgresCommandError('NOT_FOUND', '还没有设置 Lab 管理员账号');
        const changed = await client.query(
          `select okklab_shared.internal_account_set_password(
            $1::uuid, $2::uuid, $3::text, $4::text
          ) as ok`,
          [resolvedContext.tenantId, owner.rows[0].id, hashed.salt, hashed.passwordHash],
        );
        if (changed.rows?.[0]?.ok !== true) throw new PostgresCommandError('NOT_FOUND', '管理员账号不存在或已停用');
        await writeLocalAudit(client, resolvedContext, 'account.owner_password_reset', 'account', owner.rows[0].id, {
          username: owner.rows[0].username,
        });
        return owner.rows[0];
      });
      return { status: 200, body: { ok: true, username: updated.username } };
    }

    if (normalizedPath === '/api/shared/bootstrap') {
      if (!READ_METHODS.has(normalizedMethod)) return methodNotAllowed(READ_METHODS);
      return { status: 200, body: await readSharedBootstrap(adapter, resolvedContext, query) };
    }

    if (normalizedPath === '/api/shared/admin/maintenance-status') {
      if (!READ_METHODS.has(normalizedMethod)) return methodNotAllowed(READ_METHODS);
      if (!canManageSettingsContext(resolvedContext)) {
        return { status: 403, body: { error: '只有系统所有者或系统管理员可以查看系统状态' } };
      }
      await adapter.withRead(resolvedContext, (client) => client.query('select 1'));
      return {
        status: 200,
        body: {
          format: 1,
          mode: 'shared',
          ok: true,
          observedAt: new Date().toISOString(),
          version: String(process.env.APP_VERSION ?? packageMetadata.version ?? 'dev'),
          database: { connection: 'ok' },
        },
      };
    }

    if (normalizedPath === '/api/shared/groups') {
      if (normalizedMethod !== 'POST') return methodNotAllowed(WRITE_METHODS);
      if (!canManageSettingsContext(resolvedContext)) return { status: 403, body: { error: '只有系统所有者或系统管理员可以添加分组' } };
      const input = bodyObject(body);
      const name = String(input.name ?? '').trim();
      if (!name || name.length > 40) throw new PostgresCommandError('INVALID_INPUT', '分组名称需为 1-40 个字符');
      const created = await adapter.withWrite(resolvedContext, async (client) => {
        await lockSharedGroupWrites(client, resolvedContext.tenantId);
        const result = await client.query(
          `insert into okklab_shared.groups(id, team_id, name, is_default)
           values ($1::uuid, $2::uuid, $3::text, false)
           returning id, name, is_default`,
          [randomUUID(), resolvedContext.tenantId, name],
        );
        await writeLocalAudit(client, resolvedContext, 'team.group_create', 'group', result.rows[0].id, { name });
        return result.rows[0];
      });
      return { status: 201, body: { group: mapSharedGroup(created) } };
    }

    if (normalizedPath === '/api/shared/tags') {
      if (normalizedMethod !== 'POST') return methodNotAllowed(WRITE_METHODS);
      if (!canManageSettingsContext(resolvedContext)) return { status: 403, body: { error: '只有系统所有者或系统管理员可以添加标签' } };
      const input = bodyObject(body);
      const name = String(input.name ?? '').trim();
      if (!name || name.length > 24) throw new PostgresCommandError('INVALID_INPUT', '标签名称需为 1-24 个字符');
      const created = await adapter.withWrite(resolvedContext, async (client) => {
        const result = await client.query(
          `insert into okklab_shared.tags(id, team_id, name)
           values ($1::uuid, $2::uuid, $3::text)
           returning id, name`,
          [randomUUID(), resolvedContext.tenantId, name],
        );
        await writeLocalAudit(client, resolvedContext, 'team.tag_create', 'tag', result.rows[0].id, { name });
        return result.rows[0];
      });
      return { status: 201, body: { tag: mapSharedTag(created) } };
    }

    if (normalizedPath === '/api/shared/profile' && normalizedMethod === 'PATCH') {
      const input = bodyObject(body);
      const name = String(input.name ?? '').trim();
      const note = String(input.note ?? '').trim();
      if (!name || name.length > 40) throw new PostgresCommandError('INVALID_INPUT', '姓名需为 1-40 个字符');
      if (note.length > 300) throw new PostgresCommandError('INVALID_INPUT', '成员备注不能超过 300 个字符');
      if (resolvedContext.authMode !== 'internal') {
        return { status: 403, body: { error: '请通过团队账号修改个人资料' } };
      }
      const groupId = input.groupId === undefined ? null : String(input.groupId);
      if (groupId !== null && !canManageMembersContext(resolvedContext)) {
        return { status: 403, body: { error: '只有系统所有者或系统管理员可以调整组织分组' } };
      }
      const updated = await adapter.withWrite(resolvedContext, async (client) => {
        let result;
        if (groupId === null) {
          result = await client.query(
            'select * from okklab_shared.internal_account_update_profile($1::uuid, $2::text, $3::text)',
            [resolvedContext.tenantId, name, note],
          );
        } else {
          if (!UUID.test(groupId)) throw new PostgresCommandError('INVALID_INPUT', '请选择有效的组织分组');
          const group = await client.query('select id from okklab_shared.groups where team_id = $1 and id = $2', [resolvedContext.tenantId, groupId]);
          if (!group.rows[0]) throw new PostgresCommandError('INVALID_INPUT', '请选择有效的组织分组');
          result = await client.query(
            `update okklab_shared.accounts set name = $3, note = $4, group_id = $5, updated_at = now()
              where team_id = $1 and id = $2 and active
              returning id, username, name, note, role, group_id, active, is_owner, last_login_at`,
            [resolvedContext.tenantId, resolvedContext.actorUserId, name, note, groupId],
          );
        }
        const row = result.rows[0];
        if (!row) throw new PostgresCommandError('NOT_FOUND', '成员不存在');
        if (input.tagIds !== undefined) {
          if (!Array.isArray(input.tagIds) || input.tagIds.length > 20) throw new PostgresCommandError('INVALID_INPUT', '成员标签格式无效');
          await client.query('delete from okklab_shared.account_tags where team_id = $1 and account_id = $2', [resolvedContext.tenantId, resolvedContext.actorUserId]);
          for (const tagId of [...new Set(input.tagIds.map(String))]) {
            const tag = await client.query('select id from okklab_shared.tags where team_id = $1 and id = $2', [resolvedContext.tenantId, tagId]);
            if (!tag.rows[0]) throw new PostgresCommandError('INVALID_INPUT', '选择了不存在的成员标签');
            await client.query('insert into okklab_shared.account_tags(team_id, account_id, tag_id) values ($1, $2, $3)', [resolvedContext.tenantId, resolvedContext.actorUserId, tagId]);
          }
        }
        await writeLocalAudit(client, resolvedContext, 'account.profile_update', 'account', resolvedContext.actorUserId, {
          groupId: row.group_id,
          tagsChanged: input.tagIds !== undefined,
        });
        return row;
      });
      return { status: 200, body: { user: mapSharedAccount(updated) } };
    }

    if (normalizedPath === '/api/shared/password' && normalizedMethod === 'POST') {
      const input = bodyObject(body);
      const currentPassword = String(input.currentPassword ?? '');
      const newPassword = String(input.newPassword ?? '');
      if (newPassword.length < 8 || newPassword.length > 128) throw new PostgresCommandError('INVALID_INPUT', '新密码需为 8-128 位');
      await adapter.withWrite(resolvedContext, async (client) => {
        const result = await client.query('select salt, password_hash from okklab_shared.accounts where team_id = $1 and id = $2 and active for update', [resolvedContext.tenantId, resolvedContext.actorUserId]);
        const account = result.rows[0];
        if (!account || !verifyPassword(currentPassword, { salt: account.salt, passwordHash: account.password_hash })) throw new PostgresCommandError('INVALID_INPUT', '当前密码不正确');
        const next = hashPassword(newPassword);
        const changed = await client.query(
          `select okklab_shared.internal_account_set_password(
            $1::uuid, $2::uuid, $3::text, $4::text
          ) as ok`,
          [resolvedContext.tenantId, resolvedContext.actorUserId, next.salt, next.passwordHash],
        );
        if (changed.rows?.[0]?.ok !== true) throw new PostgresCommandError('NOT_FOUND', '当前账号不存在或已停用');
        await writeLocalAudit(client, resolvedContext, 'account.password_change', 'account', resolvedContext.actorUserId, {});
      });
      return { status: 200, body: { ok: true, reauthenticate: true } };
    }

    if (normalizedPath === '/api/shared/users' && normalizedMethod === 'POST') {
      if (!canManageMembersContext(resolvedContext)) return { status: 403, body: { error: '只有系统所有者或系统管理员可以添加成员' } };
      const input = bodyObject(body);
      const username = String(input.username ?? '').trim();
      const password = String(input.password ?? '');
      const name = String(input.name ?? '').trim();
      const note = String(input.note ?? '').trim();
      const role = ['admin', 'inventory', 'member', 'viewer'].includes(input.role) ? input.role : 'member';
      if (role === 'admin' && effectiveActorRole(resolvedContext) !== 'owner') return { status: 403, body: { error: '只有系统所有者可以任命系统管理员' } };
      if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) throw new PostgresCommandError('INVALID_INPUT', '账号需为 3-32 位字母、数字、点、下划线或短横线');
      if (password.length < 8 || password.length > 128) throw new PostgresCommandError('INVALID_INPUT', '密码需为 8-128 位');
      if (!name || name.length > 40) throw new PostgresCommandError('INVALID_INPUT', '成员姓名需为 1-40 个字符');
      if (note.length > 300) throw new PostgresCommandError('INVALID_INPUT', '成员备注不能超过 300 个字符');
      const requestedGroupId = String(input.groupId ?? '').trim();
      const groupId = UUID.test(requestedGroupId) ? requestedGroupId : null;
      const created = await adapter.withWrite(resolvedContext, async (client) => {
        await lockSharedGroupWrites(client, resolvedContext.tenantId);
        const group = await client.query(
          `select id from okklab_shared.groups
           where team_id = $1 and (id = $2::uuid or is_default)
           order by (id = $2::uuid) desc limit 1`,
          [resolvedContext.tenantId, groupId],
        );
        if (!group.rows[0]) throw new PostgresCommandError('INVALID_INPUT', '请选择有效分组');
        const hashed = hashPassword(password);
        const result = await client.query(`insert into okklab_shared.accounts(id, team_id, username, name, note, role, group_id, active, is_owner, salt, password_hash) values ($1,$2,$3,$4,$5,$6,$7,true,false,$8,$9) returning id, team_id, username, name, note, role, group_id, active, is_owner, last_login_at`, [randomUUID(), resolvedContext.tenantId, username, name, note, role, group.rows[0].id, hashed.salt, hashed.passwordHash]);
        const row = result.rows[0];
        for (const tagId of [...new Set(Array.isArray(input.tagIds) ? input.tagIds.map(String) : [])]) {
          const tag = await client.query('select id from okklab_shared.tags where team_id = $1 and id = $2', [resolvedContext.tenantId, tagId]);
          if (!tag.rows[0]) throw new PostgresCommandError('INVALID_INPUT', '选择了不存在的成员标签');
          await client.query('insert into okklab_shared.account_tags(team_id, account_id, tag_id) values ($1,$2,$3)', [resolvedContext.tenantId, row.id, tagId]);
        }
        await writeLocalAudit(client, resolvedContext, 'account.create', 'account', row.id, { username, role, groupId: group.rows[0].id });
        return row;
      });
      return { status: 201, body: { user: mapSharedAccount(created) } };
    }

    const groupAction = normalizedPath.match(/^\/api\/shared\/groups\/([^/]+)$/u);
    if (groupAction && ['PATCH', 'DELETE'].includes(normalizedMethod)) {
      if (!canManageSettingsContext(resolvedContext)) return { status: 403, body: { error: '只有系统所有者或系统管理员可以管理分组' } };
      const groupId = pathUuid(['groups', groupAction[1]], 1, 'groupId');
      await adapter.withWrite(resolvedContext, async (client) => {
        await lockSharedGroupWrites(client, resolvedContext.tenantId);
        const current = await client.query('select id, name, is_default from okklab_shared.groups where team_id = $1 and id = $2 for update', [resolvedContext.tenantId, groupId]);
        if (!current.rows[0]) throw new PostgresCommandError('NOT_FOUND', '分组不存在');
        if (normalizedMethod === 'PATCH') {
          const input = bodyObject(body);
          const name = String(input.name ?? current.rows[0].name).trim();
          if (!name || name.length > 40) throw new PostgresCommandError('INVALID_INPUT', '分组名称需为 1-40 个字符');
          const isDefault = input.isDefault === true;
          if (isDefault && !current.rows[0].is_default) {
            await client.query(
              `update okklab_shared.groups set is_default = false, updated_at = now()
               where team_id = $1 and is_default`,
              [resolvedContext.tenantId],
            );
          }
          await client.query(
            `update okklab_shared.groups set name = $3, is_default = is_default or $4::boolean, updated_at = now()
             where team_id = $1 and id = $2`,
            [resolvedContext.tenantId, groupId, name, isDefault],
          );
          await writeLocalAudit(client, resolvedContext, 'team.group_update', 'group', groupId, { name, isDefault });
          return;
        }
        if (current.rows[0].is_default) throw new PostgresCommandError('CONFLICT', '默认分组不能删除');
        const members = await client.query('select 1 from okklab_shared.accounts where team_id = $1 and group_id = $2 limit 1', [resolvedContext.tenantId, groupId]);
        if (members.rows[0]) throw new PostgresCommandError('CONFLICT', '请先将该组成员移动到其他分组');
        await client.query('delete from okklab_shared.groups where team_id = $1 and id = $2', [resolvedContext.tenantId, groupId]);
        await writeLocalAudit(client, resolvedContext, 'team.group_delete', 'group', groupId, {});
      });
      return { status: 200, body: { ok: true } };
    }

    const tagAction = normalizedPath.match(/^\/api\/shared\/tags\/([^/]+)$/u);
    if (tagAction && ['PATCH', 'DELETE'].includes(normalizedMethod)) {
      if (!canManageSettingsContext(resolvedContext)) return { status: 403, body: { error: '只有系统所有者或系统管理员可以管理标签' } };
      const tagId = pathUuid(['tags', tagAction[1]], 1, 'tagId');
      await adapter.withWrite(resolvedContext, async (client) => {
        const current = await client.query('select id, name from okklab_shared.tags where team_id = $1 and id = $2 for update', [resolvedContext.tenantId, tagId]);
        if (!current.rows[0]) throw new PostgresCommandError('NOT_FOUND', '标签不存在');
        if (normalizedMethod === 'PATCH') {
          const name = String(bodyObject(body).name ?? '').trim();
          if (!name || name.length > 24) throw new PostgresCommandError('INVALID_INPUT', '标签名称需为 1-24 个字符');
          await client.query('update okklab_shared.tags set name = $3, updated_at = now() where team_id = $1 and id = $2', [resolvedContext.tenantId, tagId, name]);
          await writeLocalAudit(client, resolvedContext, 'team.tag_update', 'tag', tagId, { name });
        } else {
          await client.query('delete from okklab_shared.tags where team_id = $1 and id = $2', [resolvedContext.tenantId, tagId]);
          await writeLocalAudit(client, resolvedContext, 'team.tag_delete', 'tag', tagId, {});
        }
      });
      return { status: 200, body: { ok: true } };
    }

    const userAction = normalizedPath.match(/^\/api\/shared\/users\/([^/]+)(?:\/(reset-password|status|group))?$/u);
    if (userAction && ['PATCH', 'DELETE', 'POST'].includes(normalizedMethod)) {
      if (!canManageMembersContext(resolvedContext)) return { status: 403, body: { error: '只有系统所有者或系统管理员可以管理成员' } };
      const accountId = pathUuid(['users', userAction[1]], 1, 'userId');
      const action = userAction[2] ?? '';
      const target = await adapter.withRead(resolvedContext, (client) => client.query('select id, username, name, note, role, group_id, active, is_owner, last_login_at from okklab_shared.accounts where team_id = $1 and id = $2', [resolvedContext.tenantId, accountId]).then((result) => result.rows[0]));
      if (!target) throw new PostgresCommandError('NOT_FOUND', '成员不存在');
      if (!canManageTarget(resolvedContext, target)) return { status: 403, body: { error: '无权管理该成员' } };
      if (action === 'reset-password' && normalizedMethod === 'POST') {
        const password = String(bodyObject(body).newPassword ?? '');
        if (password.length < 8 || password.length > 128) throw new PostgresCommandError('INVALID_INPUT', '新密码需为 8-128 位');
        const hashed = hashPassword(password);
        await adapter.withWrite(resolvedContext, async (client) => {
          const changed = await client.query(
            `select okklab_shared.internal_account_set_password(
              $1::uuid, $2::uuid, $3::text, $4::text
            ) as ok`,
            [resolvedContext.tenantId, accountId, hashed.salt, hashed.passwordHash],
          );
          if (changed.rows?.[0]?.ok !== true) throw new PostgresCommandError('NOT_FOUND', '成员不存在或已停用');
          await writeLocalAudit(client, resolvedContext, 'account.password_reset', 'account', accountId, { username: target.username });
        });
        return { status: 200, body: { ok: true } };
      }
      if (action === 'status' && normalizedMethod === 'PATCH') {
        const active = Boolean(bodyObject(body).active);
        if (target.is_owner) throw new PostgresCommandError('FORBIDDEN', '系统所有者账号不能停用');
        await adapter.withWrite(resolvedContext, async (client) => {
          await client.query('update okklab_shared.accounts set active = $3, updated_at = now() where team_id = $1 and id = $2', [resolvedContext.tenantId, accountId, active]);
          if (!active) await client.query(
            'select okklab_shared.internal_account_revoke_sessions($1::uuid, $2::uuid)',
            [resolvedContext.tenantId, accountId],
          );
          await writeLocalAudit(client, resolvedContext, 'account.status_update', 'account', accountId, { active });
        });
        return { status: 200, body: { ok: true } };
      }
      if (action === 'group' && normalizedMethod === 'PATCH') {
        const groupId = String(bodyObject(body).groupId ?? '');
        if (!UUID.test(groupId)) throw new PostgresCommandError('INVALID_INPUT', '请选择有效分组');
        await adapter.withWrite(resolvedContext, async (client) => {
          const group = await client.query('select id from okklab_shared.groups where team_id = $1 and id = $2', [resolvedContext.tenantId, groupId]);
          if (!group.rows[0]) throw new PostgresCommandError('INVALID_INPUT', '请选择有效分组');
          await client.query('update okklab_shared.accounts set group_id = $3, updated_at = now() where team_id = $1 and id = $2', [resolvedContext.tenantId, accountId, groupId]);
          await writeLocalAudit(client, resolvedContext, 'account.group_update', 'account', accountId, { groupId });
        });
        return { status: 200, body: { ok: true } };
      }
      if (!action && normalizedMethod === 'PATCH') {
        const input = bodyObject(body);
        const name = String(input.name ?? '').trim();
        const note = String(input.note ?? '').trim();
        const role = ['admin', 'inventory', 'member', 'viewer'].includes(input.role) ? input.role : null;
        const username = String(input.username ?? target.username).trim();
        if (!role || !name || name.length > 40 || note.length > 300 || !/^[a-zA-Z0-9._-]{3,32}$/.test(username)) throw new PostgresCommandError('INVALID_INPUT', '成员资料格式无效');
        if (role === 'admin' && effectiveActorRole(resolvedContext) !== 'owner') return { status: 403, body: { error: '只有系统所有者可以授予系统管理员权限' } };
        const groupId = String(input.groupId ?? target.group_id);
        await adapter.withWrite(resolvedContext, async (client) => {
          const group = await client.query('select id from okklab_shared.groups where team_id = $1 and id = $2', [resolvedContext.tenantId, groupId]);
          if (!group.rows[0]) throw new PostgresCommandError('INVALID_INPUT', '请选择有效分组');
          const updated = await client.query('update okklab_shared.accounts set username = $3, name = $4, note = $5, role = $6, group_id = $7, updated_at = now() where team_id = $1 and id = $2 returning id, team_id, username, name, note, role, group_id, active, is_owner, last_login_at', [resolvedContext.tenantId, accountId, username, name, note, role, groupId]);
          if (Array.isArray(input.tagIds)) {
            await client.query('delete from okklab_shared.account_tags where team_id = $1 and account_id = $2', [resolvedContext.tenantId, accountId]);
            for (const tagId of [...new Set(input.tagIds.map(String))]) await client.query('insert into okklab_shared.account_tags(team_id, account_id, tag_id) values ($1,$2,$3)', [resolvedContext.tenantId, accountId, tagId]);
          }
          await writeLocalAudit(client, resolvedContext, 'account.update', 'account', accountId, {
            username,
            role,
            groupId,
            tagsChanged: Array.isArray(input.tagIds),
          });
          target.updated = updated.rows[0];
        });
        return { status: 200, body: { user: mapSharedAccount(target.updated ?? target) } };
      }
      if (!action && normalizedMethod === 'DELETE') {
        if (target.is_owner || target.id === resolvedContext.actorUserId) throw new PostgresCommandError('FORBIDDEN', '系统所有者或当前账号不能删除');
        await adapter.withWrite(resolvedContext, async (client) => {
          await client.query('delete from okklab_shared.accounts where team_id = $1 and id = $2', [resolvedContext.tenantId, accountId]);
          await writeLocalAudit(client, resolvedContext, 'account.delete', 'account', accountId, { username: target.username });
        });
        return { status: 200, body: { ok: true } };
      }
    }

    if (normalizedPath === '/api/shared/brand-icon') {
      if (normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD') return methodNotAllowed(['GET', 'HEAD']);
      const version = String(queryValue(query, 'v') ?? '');
      const icon = /^[a-f0-9]{16}$/u.test(version)
        ? await readCommand(adapter, resolvedContext, (commands) => commands.readBrandIcon(version))
        : null;
      if (!icon) return { status: 404, body: { error: '图标版本不存在' } };
      return {
        status: 200,
        headers: { 'Content-Type': icon.contentType, 'Cache-Control': 'private, no-store' },
        body: icon.body,
      };
    }

    if (normalizedPath === '/api/shared/settings') {
      if (normalizedMethod === 'GET') {
        const settings = await readCommand(adapter, resolvedContext, (commands) => commands.readSettings());
        return { status: 200, body: { settings: sharedSettingsResponse(settings) } };
      }
      if (normalizedMethod === 'POST' || normalizedMethod === 'PATCH') {
        if (!canManageSettingsContext(resolvedContext)) {
          return { status: 403, body: { error: '只有系统所有者或系统管理员可以修改实验室信息' } };
        }
        const settings = await writeCommand(adapter, resolvedContext, (commands) => commands.upsertSettings(bodyObject(body)));
        return { status: 200, body: { settings: sharedSettingsResponse(settings) } };
      }
      return methodNotAllowed(new Set(['GET', 'POST', 'PATCH']));
    }

    if (normalizedPath === '/api/shared/import') {
      if (normalizedMethod !== 'POST') return methodNotAllowed(WRITE_METHODS);
      if (!['owner', 'admin', 'inventory'].includes(effectiveActorRole(resolvedContext))) {
        return { status: 403, body: { error: '只有库存管理员及以上身份可以批量导入' } };
      }
      const { rows } = bodyObject(body);
      try {
        return await adapter.withWrite(resolvedContext, (client, transactionContext) =>
          importPostgresQuantities(client, transactionContext, rows));
      } catch (error) {
        if (error.code === '22003') return { status: 400, body: { error: '当前库存或安全库存数值超出可导入范围' } };
        if (error.code === '23505') return { status: 409, body: { error: '耗材或请求编号已存在，请刷新库存后重试' } };
        if (error.code === '40P01') return { status: 409, body: { error: '库存正在更新，请重试导入' } };
        throw error;
      }
    }

    if (normalizedPath === '/api/shared/materials') {
      if (normalizedMethod === 'GET') {
        const includeInactive = booleanQuery(query, 'includeInactive');
        const materials = await adapter.withRead(resolvedContext, async (client, transactionContext) => {
          return adapter.createCommands(client, transactionContext).listMaterials({ includeInactive });
        });
        return { status: 200, body: { materials: materials.map(mapSharedMaterial) } };
      }
      if (normalizedMethod === 'POST') {
        const material = await adapter.withWrite(resolvedContext, async (client, transactionContext) => {
          return adapter.createCommands(client, transactionContext).createMaterial(bodyObject(body));
        });
        return { status: 201, body: { material: mapSharedMaterial(material) } };
      }
      return methodNotAllowed(new Set(['GET', 'POST']));
    }

    if (normalizedPath === '/api/shared/transactions') {
      if (normalizedMethod === 'GET') {
        const mode = queryValue(query, 'mode');
        if (mode === 'page') return { status: 200, body: await readSharedRecordPage(adapter, resolvedContext, query) };
        if (mode === 'export') return { status: 200, body: await readSharedExport(adapter, resolvedContext, query) };
        const options = {
          limit: numberQuery(query, 'limit', 60),
          beforeOccurredAt: queryValue(query, 'beforeOccurredAt') || null,
          beforeId: queryValue(query, 'beforeId') || null,
        };
        const transactions = await adapter.withRead(resolvedContext, async (client, transactionContext) => {
          return adapter.createCommands(client, transactionContext).listTransactions(options);
        });
        return { status: 200, body: { transactions: transactions.map(mapSharedTransaction) } };
      }
      if (normalizedMethod === 'POST') {
        const input = bodyObject(body);
        const result = await adapter.withWrite(resolvedContext, (client, transactionContext) =>
          adapter.createCommands(client, transactionContext).registerStock(input));
        return {
          status: 201,
          body: {
            transaction: result.transaction,
            ...(result.material ? { material: mapSharedMaterial(result.material), createdMaterial: result.createdMaterial } : {}),
          },
        };
      }
      return methodNotAllowed(new Set(['GET', 'POST']));
    }

    if (normalizedPath === '/api/shared/inventory-statuses') {
      const materialId = queryValue(query, 'materialId') ?? bodyObject(body).materialId;
      if (!materialId) throw new PostgresInventoryApiError('QUERY_INVALID', 'materialId is required', 400);
      if (normalizedMethod === 'GET') {
        const statuses = await readCommand(adapter, resolvedContext, (commands) => commands.listInventoryStatuses(materialId, {
          includeInactive: booleanQuery(query, 'includeInactive'),
        }));
        return { status: 200, body: { statuses } };
      }
      if (normalizedMethod === 'POST') {
        const status = await writeCommand(adapter, resolvedContext, (commands) => commands.createInventoryStatus(bodyObject(body)));
        return { status: 201, body: { status } };
      }
      return methodNotAllowed(new Set(['GET', 'POST']));
    }

    if (normalizedPath === '/api/shared/inventory-units') {
      if (normalizedMethod === 'GET') {
        const materialId = queryValue(query, 'materialId') || null;
        const unitId = queryValue(query, 'unitId') || null;
        const includeInactive = booleanQuery(query, 'includeInactive');
        if (materialId || unitId) {
          const canSeeInactive = ['owner', 'admin', 'inventory'].includes(effectiveActorRole(resolvedContext));
          const detail = await readCommand(adapter, resolvedContext, (commands) => commands.readInventoryDetail({ materialId, unitId }));
          return { status: 200, body: mapSharedInventoryDetail(detail, {
            unitId: unitId ? String(unitId) : null,
            includeInactive: canSeeInactive && (queryValue(query, 'includeInactive') == null || includeInactive),
          }) };
        }
        const units = await readCommand(adapter, resolvedContext, (commands) => commands.listInventoryUnits({ includeInactive }));
        return { status: 200, body: { units } };
      }
      if (normalizedMethod === 'POST') {
        const unit = await writeCommand(adapter, resolvedContext, (commands) => commands.createInventoryUnit(bodyObject(body)));
        return { status: 201, body: { unit } };
      }
      return methodNotAllowed(new Set(['GET', 'POST']));
    }

    if (parts[0] === 'api' && parts[1] === 'shared' && parts[2] === 'inventory-units' && parts[3]) {
      const inventoryUnitId = pathUuid(parts, 3, 'inventoryUnitId');
      if (parts[4] === 'operation') {
        if (normalizedMethod !== 'POST') return methodNotAllowed(new Set(['POST']));
        const operation = { ...bodyObject(body), inventoryUnitId };
        try {
          const result = await writeCommand(adapter, resolvedContext, (commands) => commands.transitionInventoryUnit(operation));
          return { status: 201, body: { inventoryEvent: result } };
        } catch (error) {
          if (operation.operation === 'state_change') {
            if (error.code === '42501') return { status: 403, body: { error: '你没有更改库存状态的权限' } };
            if (['23503', '23505', '40001', '40P01'].includes(error.code)) {
              return { status: 409, body: { error: '库存状态已变化，请刷新后重试' } };
            }
          }
          throw error;
        }
      }
      if (parts[4] === 'status') {
        if (normalizedMethod !== 'PATCH') return methodNotAllowed(new Set(['PATCH']));
        const unit = await writeCommand(adapter, resolvedContext, (commands) => commands.setInventoryUnitStatus(inventoryUnitId, bodyObject(body).status === 'active'));
        return { status: 200, body: { unit } };
      }
      return { status: 404, body: { error: '共享库存接口不存在' } };
    }

    if (parts[0] === 'api' && parts[1] === 'shared' && parts[2] === 'materials' && parts[3]) {
      const materialId = pathUuid(parts, 3, 'materialId');
      if (parts[4] === 'status') {
        if (normalizedMethod !== 'PATCH') return methodNotAllowed(new Set(['PATCH']));
        const material = await writeCommand(adapter, resolvedContext, (commands) => commands.setMaterialStatus(materialId, bodyObject(body).status === 'active'));
        return { status: 200, body: { material: mapSharedMaterial(material) } };
      }
      if (normalizedMethod === 'PATCH') {
        const material = await writeCommand(adapter, resolvedContext, (commands) => commands.updateMaterial(materialId, bodyObject(body)));
        return { status: 200, body: { material: mapSharedMaterial(material) } };
      }
      return methodNotAllowed(new Set(['PATCH']));
    }

    if (normalizedPath === '/api/shared/inventory-statuses' || (parts[0] === 'api' && parts[1] === 'shared' && parts[2] === 'inventory-statuses' && parts[3])) {
      const materialId = queryValue(query, 'materialId') ?? bodyObject(body).materialId;
      if (parts[3]) {
        const statusId = pathUuid(parts, 3, 'statusId');
        if (normalizedMethod !== 'PATCH') return methodNotAllowed(new Set(['PATCH']));
        const status = await writeCommand(adapter, resolvedContext, (commands) => commands.updateInventoryStatus(statusId, bodyObject(body)));
        return { status: 200, body: { status } };
      }
    }

    if (normalizedPath === '/api/shared/inventory-events') {
      if (normalizedMethod !== 'GET') return methodNotAllowed(READ_METHODS);
      const { rows, total } = await readCommand(adapter, resolvedContext, (commands) => commands.listInventoryEvents({
        materialId: queryValue(query, 'materialId'), inventoryUnitId: queryValue(query, 'unitId'), limit: numberQuery(query, 'limit', 200),
      }));
      return { status: 200, body: { events: rows.map(mapSharedInventoryEvent), total } };
    }

    if (normalizedPath === '/api/shared/inventory-anomalies') {
      if (normalizedMethod !== 'GET') return methodNotAllowed(READ_METHODS);
      return { status: 200, body: { anomalies: [], total: 0, affectedBalanceCount: 0 } };
    }

    if (normalizedPath === '/api/shared/inventory-anomalies/position/resolve') {
      return { status: 409, body: { error: '共享工作区当前没有可修复的位置异常' } };
    }

    if (parts[0] === 'api' && parts[1] === 'shared' && parts[2] === 'stocktakes'
        && ['POST', 'PATCH'].includes(normalizedMethod)
        && !['owner', 'admin', 'inventory'].includes(effectiveActorRole(resolvedContext))) {
      return { status: 403, body: { error: '只有库存管理员及以上身份可以更新盘点任务' } };
    }

    if (normalizedPath === '/api/shared/stocktakes') {
      if (normalizedMethod === 'GET') {
        const stocktakes = await readCommand(adapter, resolvedContext, (commands) => commands.listStocktakes({
          limit: numberQuery(query, 'limit', 100), status: queryValue(query, 'status') || null,
        }));
        return { status: 200, body: { stocktakes: stocktakes.map(mapSharedStocktake) } };
      }
      if (normalizedMethod === 'POST') {
        const stocktake = await writeCommand(adapter, resolvedContext, async (commands) => {
          const created = await commands.createStocktake(bodyObject(body));
          return commands.readStocktake(created.id);
        });
        return { status: 201, body: { stocktake: mapSharedStocktake(stocktake) } };
      }
      return methodNotAllowed(new Set(['GET', 'POST']));
    }

    if (parts[0] === 'api' && parts[1] === 'shared' && parts[2] === 'stocktakes' && parts[3]) {
      const stocktakeId = pathUuid(parts, 3, 'stocktakeId');
      if (!parts[4] && normalizedMethod === 'GET') {
        const stocktake = await readCommand(adapter, resolvedContext, (commands) => commands.readStocktake(stocktakeId));
        return stocktake ? { status: 200, body: { stocktake: mapSharedStocktake(stocktake) } } : { status: 404, body: { error: '盘点任务不存在' } };
      }
      if (parts[4] === 'items' && parts[5]) {
        const itemId = pathUuid(parts, 5, 'itemId');
        if (parts[6] === 'resolve') {
          if (normalizedMethod !== 'POST') return methodNotAllowed(new Set(['POST']));
        } else if (normalizedMethod !== 'PATCH') {
          return methodNotAllowed(new Set(['PATCH']));
        }
        const result = await writeCommand(adapter, resolvedContext, async (commands) => {
          const input = { ...bodyObject(body), stocktakeId, itemId };
          const item = parts[6] === 'resolve'
            ? await commands.resolveStocktakeItem(input) : await commands.updateStocktakeItem(input);
          const stocktake = await commands.readStocktake(stocktakeId);
          return { item: mapSharedStocktakeItem(item), stocktake: mapSharedStocktake(stocktake) };
        });
        return { status: 200, body: result };
      }
      if (parts[4] === 'complete') {
        if (normalizedMethod !== 'POST') return methodNotAllowed(new Set(['POST']));
        const result = await writeCommand(adapter, resolvedContext, async (commands) => {
          const completion = await commands.completeStocktake(stocktakeId);
          const stocktake = await commands.readStocktake(stocktakeId);
          return { ...completion, stocktake: mapSharedStocktake(stocktake) };
        });
        return { status: 200, body: result };
      }
      if (parts[4] === 'cancel') {
        if (normalizedMethod !== 'POST') return methodNotAllowed(new Set(['POST']));
        const stocktake = await writeCommand(adapter, resolvedContext, async (commands) => {
          await commands.cancelStocktake(stocktakeId, bodyObject(body).reason);
          return commands.readStocktake(stocktakeId);
        });
        return { status: 200, body: { stocktake: mapSharedStocktake(stocktake) } };
      }
      return { status: 404, body: { error: '共享库存接口不存在' } };
    }

    if (normalizedPath === '/api/shared/audit-logs') {
      if (normalizedMethod !== 'GET') return methodNotAllowed(READ_METHODS);
      if (!canManageMembersContext(resolvedContext)) {
        return { status: 403, body: { error: '只有系统所有者或系统管理员可以查看系统审计记录' } };
      }
      const parameters = query instanceof URLSearchParams ? query : new URLSearchParams(query);
      const options = postgresAuditPageOptions(parameters);
      const page = await adapter.withRead(resolvedContext, (client, transactionContext) =>
        queryPostgresAuditLogs(client, transactionContext, options));
      return { status: 200, body: page };
    }

    if (parts[0] === 'api' && parts[1] === 'shared' && (parts[2] === 'transactions' || parts[2] === 'inventory-events') && parts[3] && parts[4] === 'correction') {
      return { status: 409, body: { error: '共享工作区暂不支持修改已登记流水，请新增一笔反向调整流水' } };
    }

    return { status: 404, body: { error: '共享库存接口不存在' } };
  } catch (error) {
    const status = errorStatus(error);
    return { status, body: errorBody(error, status) };
  }
}


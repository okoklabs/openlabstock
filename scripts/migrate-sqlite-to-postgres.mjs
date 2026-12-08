#!/usr/bin/env node

/**
 * Plan and, with an explicit --apply, migrate one legacy SQLite inventory
 * database into one shared PostgreSQL tenant.
 *
 * This command never copies SQLite password hashes.  It expects the target
 * Supabase Auth users to already exist and accepts a JSON map from legacy user
 * ids or usernames to those Auth UUIDs.
 */

import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Pool } from 'pg';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_JSON_BYTES = 1_000_000;
const TARGET_TABLES = [
  'settings', 'materials', 'inventory_statuses', 'inventory_units',
  'inventory_unit_balances', 'inventory_events', 'transactions',
  'stocktakes', 'stocktake_items', 'audit_logs',
];

export class MigrationError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
    this.details = details;
  }
}

function validUuid(value, field) {
  const result = String(value ?? '').trim();
  if (!UUID.test(result)) throw new MigrationError('INVALID_ARGUMENT', `${field} must be a UUID`);
  return result;
}

function optionalUuid(value) {
  const result = String(value ?? '').trim();
  return result && UUID.test(result) ? result : null;
}

function tableExists(database, name) {
  return Boolean(database.prepare("select 1 from sqlite_master where type='table' and name=?").get(name));
}

function columnNames(database, table) {
  return new Set(database.prepare(`pragma table_info(${table})`).all().map((row) => row.name));
}

function columnOr(columnSet, name, fallback) {
  return columnSet.has(name) ? name : fallback;
}

function readLegacyDatabase(sqlitePath) {
  const database = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    if (!tableExists(database, 'metadata')) throw new MigrationError('INVALID_SOURCE', 'SQLite database has no metadata table');
    const schemaVersion = Number(database.prepare("select value from metadata where key='schema_version'").get()?.value ?? 0);
    if (!Number.isInteger(schemaVersion) || schemaVersion < 17) throw new MigrationError('INVALID_SOURCE', 'SQLite database must be at schema version 17 or newer before migration');
    for (const required of ['settings', 'users', 'materials', 'transactions']) {
      if (!tableExists(database, required)) throw new MigrationError('INVALID_SOURCE', `SQLite database is missing ${required}`);
    }

    const settings = database.prepare(`
      select id, app_name, lab_name, brand_icon,
        show_out_of_stock_alerts, show_low_stock_alerts, show_expiry_alerts
      from settings where id=1
    `).get() ?? null;
    const users = database.prepare(`
      select id, username, name, note, role, active, last_login_at
      from users order by id
    `).all();
    const materialColumns = columnNames(database, 'materials');
    const materials = database.prepare(`
      select id, name, category, quantity, safety_stock,
        ${columnOr(materialColumns, 'expiry_warning_days', '30')} as expiry_warning_days,
        ${columnOr(materialColumns, 'tracking_mode', "'quantity'")} as tracking_mode,
        ${columnOr(materialColumns, 'position_code_help', "''")} as position_code_help,
        ${columnOr(materialColumns, 'usage_context_help', "''")} as usage_context_help,
        ${columnOr(materialColumns, 'active', '1')} as active,
        ${columnOr(materialColumns, 'updated_at', 'null')} as updated_at
      from materials order by id
    `).all();
    const transactionColumns = columnNames(database, 'transactions');
    const transactions = database.prepare(`
      select id, type, material_id, material_name, quantity, unit, user_id,
        ${columnOr(transactionColumns, 'user_name', "''")} as user_name,
        ${columnOr(transactionColumns, 'group_id', "''")} as group_id,
        ${columnOr(transactionColumns, 'group_name', "''")} as group_name,
        ${columnOr(transactionColumns, 'source_type', "'manual'")} as source_type,
        ${columnOr(transactionColumns, 'counterparty', "''")} as counterparty,
        ${columnOr(transactionColumns, 'note', "''")} as note,
        ${columnOr(transactionColumns, 'occurred_at', 'null')} as occurred_at,
        ${columnOr(transactionColumns, 'operation', "'stock'")} as operation,
        ${columnOr(transactionColumns, 'inventory_unit_id', "''")} as inventory_unit_id,
        ${columnOr(transactionColumns, 'inventory_unit_label', "''")} as inventory_unit_label,
        ${columnOr(transactionColumns, 'status_id', "''")} as status_id,
        ${columnOr(transactionColumns, 'status_name', "''")} as status_name,
        ${columnOr(transactionColumns, 'access_scope', "''")} as access_scope,
        ${columnOr(transactionColumns, 'owner_user_id', "''")} as owner_user_id,
        ${columnOr(transactionColumns, 'owner_name', "''")} as owner_name,
        ${columnOr(transactionColumns, 'position_code', "''")} as position_code,
        ${columnOr(transactionColumns, 'correction_of_id', "''")} as correction_of_id
      from transactions order by occurred_at, id
    `).all();
    const optional = (table, query) => tableExists(database, table) ? database.prepare(query).all() : [];
    const inventoryStatuses = optional('inventory_statuses', `
      select id, material_id, code, name, usable, terminal, active, sort_order
      from inventory_statuses order by id
    `);
    const inventoryUnits = optional('inventory_units', `
      select id, material_id, unit_type, label, position_code, capacity, expiry_date, note, active, created_at, updated_at
      from inventory_units order by id
    `);
    const inventoryUnitBalances = optional('inventory_unit_balances', `
      select inventory_unit_id, status_id, access_scope, owner_user_id, position_code, quantity
      from inventory_unit_balances order by inventory_unit_id, status_id
    `);
    const inventoryEvents = optional('inventory_events', `
      select id, material_id, material_name, inventory_unit_id, inventory_unit_label, quantity, event_type,
        from_status_id, from_status_name, to_status_id, to_status_name,
        from_access_scope, from_owner_user_id, from_owner_name, from_position_code,
        to_access_scope, to_owner_user_id, to_owner_name, to_position_code,
        user_id, counterparty, note, correction_of_id, occurred_at
      from inventory_events order by occurred_at, id
    `);
    return {
      schemaVersion,
      settings,
      users,
      materials,
      transactions,
      inventoryStatuses,
      inventoryUnits,
      inventoryUnitBalances,
      inventoryEvents,
      unsupported: {
        groups: tableExists(database, 'groups') ? Number(database.prepare('select count(*) as count from groups').get().count) : 0,
        tags: tableExists(database, 'tags') ? Number(database.prepare('select count(*) as count from tags').get().count) : 0,
        stocktakes: tableExists(database, 'stocktakes') ? Number(database.prepare('select count(*) as count from stocktakes').get().count) : 0,
        auditLogs: tableExists(database, 'audit_logs') ? Number(database.prepare('select count(*) as count from audit_logs').get().count) : 0,
      },
    };
  } finally {
    database.close();
  }
}

function mapUser(user, userMap) {
  return userMap[String(user.id)] ?? userMap[String(user.username)] ?? null;
}

function userRole(user, ownerUserId, mappedUserId) {
  if (mappedUserId === ownerUserId) return 'owner';
  return ['admin', 'inventory', 'member', 'viewer'].includes(String(user.role)) ? String(user.role) : 'member';
}

function rowIds(rows, field, label, errors) {
  const seen = new Set();
  for (const row of rows) {
    const id = String(row[field] ?? '');
    if (!UUID.test(id)) errors.push(`${label} contains a non-UUID ${field}`);
    if (seen.has(id)) errors.push(`${label} contains duplicate ${field} ${id}`);
    seen.add(id);
  }
}

function migrationPlan(snapshot, options) {
  const errors = [];
  const warnings = [];
  const userMap = options.userMap ?? {};
  const mappedUsers = [];
  const unmappedUsers = [];
  const mappedAuthIds = new Map();
  for (const user of snapshot.users) {
    const mapped = mapUser(user, userMap);
    if (mapped && !UUID.test(mapped)) errors.push(`user mapping for ${user.username || user.id} is not a UUID`);
    if (mapped) {
      const previous = mappedAuthIds.get(mapped);
      if (previous && previous !== String(user.id)) errors.push(`multiple SQLite users map to Supabase Auth user ${mapped}`);
      mappedAuthIds.set(mapped, String(user.id));
      mappedUsers.push({ ...user, authUserId: mapped, authRole: userRole(user, options.ownerUserId, mapped) });
    }
    else if (user.active) unmappedUsers.push({ id: String(user.id), username: String(user.username ?? '') });
  }
  if (!mappedUsers.some((user) => user.authUserId === options.ownerUserId)) {
    warnings.push('ownerUserId is not present in the user map. The existing Supabase owner membership will be preserved.');
  }
  if (unmappedUsers.length && !options.allowUnmappedUsers) {
    errors.push(`${unmappedUsers.length} active SQLite users have no Supabase Auth mapping`);
  }
  rowIds(snapshot.materials, 'id', 'materials', errors);
  rowIds(snapshot.inventoryStatuses, 'id', 'inventory_statuses', errors);
  rowIds(snapshot.inventoryUnits, 'id', 'inventory_units', errors);
  rowIds(snapshot.inventoryEvents, 'id', 'inventory_events', errors);
  rowIds(snapshot.transactions, 'id', 'transactions', errors);
  const materialIds = new Set(snapshot.materials.map((row) => String(row.id)));
  const statusIds = new Set(snapshot.inventoryStatuses.map((row) => String(row.id)));
  const inventoryUnitIds = new Set(snapshot.inventoryUnits.map((row) => String(row.id)));
  for (const material of snapshot.materials) {
    if (!Number.isFinite(Number(material.quantity)) || Number(material.quantity) < 0) errors.push(`material ${material.id} has an invalid quantity`);
    if (!Number.isFinite(Number(material.safety_stock)) || Number(material.safety_stock) < 0) errors.push(`material ${material.id} has an invalid safety stock`);
    if (!['quantity', 'stateful', 'tracked'].includes(String(material.tracking_mode))) errors.push(`material ${material.id} uses an unsupported tracking mode ${material.tracking_mode}`);
  }
  for (const transaction of snapshot.transactions) {
    if (!['in', 'out'].includes(String(transaction.type))) errors.push(`transaction ${transaction.id} has an invalid type`);
    if (!Number.isFinite(Number(transaction.quantity)) || Number(transaction.quantity) <= 0) errors.push(`transaction ${transaction.id} has an invalid quantity`);
    if (!materialIds.has(String(transaction.material_id))) errors.push(`transaction ${transaction.id} refers to a missing material`);
    if (!['manual', 'inventory_adjustment'].includes(String(transaction.source_type || 'manual'))) errors.push(`transaction ${transaction.id} has an invalid source type`);
    if (!['stock', 'dispose'].includes(String(transaction.operation || 'stock'))) errors.push(`transaction ${transaction.id} has an invalid operation`);
    const actor = String(transaction.user_id ?? '');
    if (actor && !mapUser({ id: actor }, userMap) && !mapUser(snapshot.users.find((user) => String(user.id) === actor) ?? {}, userMap)) {
      if (!options.allowUnmappedUsers) errors.push(`transaction ${transaction.id} has no Supabase Auth mapping for user ${actor}`);
    }
    const accessScope = String(transaction.access_scope ?? '').trim().toLowerCase();
    if (!['', 'shared', 'user'].includes(accessScope)) errors.push(`transaction ${transaction.id} has an invalid access scope`);
    if (accessScope === 'user' && !mapUser({ id: transaction.owner_user_id }, userMap)
      && !mapUser(snapshot.users.find((user) => String(user.id) === String(transaction.owner_user_id ?? '')) ?? {}, userMap)) {
      if (!options.allowUnmappedUsers) errors.push(`transaction ${transaction.id} has no Supabase Auth mapping for owner ${transaction.owner_user_id}`);
    }
    if (transaction.inventory_unit_id && !optionalUuid(transaction.inventory_unit_id)) errors.push(`transaction ${transaction.id} has an invalid inventory unit id`);
    if (transaction.status_id && !optionalUuid(transaction.status_id)) errors.push(`transaction ${transaction.id} has an invalid status id`);
    if (transaction.inventory_unit_id && !inventoryUnitIds.has(String(transaction.inventory_unit_id))) errors.push(`transaction ${transaction.id} references a missing inventory unit`);
    if (transaction.status_id && !statusIds.has(String(transaction.status_id))) errors.push(`transaction ${transaction.id} references a missing status`);
  }
  for (const balance of snapshot.inventoryUnitBalances) {
    if (!optionalUuid(balance.inventory_unit_id) || !optionalUuid(balance.status_id)) errors.push('inventory balance has an invalid unit or status id');
    if (!inventoryUnitIds.has(String(balance.inventory_unit_id)) || !statusIds.has(String(balance.status_id))) errors.push('inventory balance references a missing unit or status');
    const scope = String(balance.access_scope ?? '').trim().toLowerCase();
    if (!['shared', 'user'].includes(scope)) errors.push('inventory balance has an invalid access scope');
    if (!Number.isFinite(Number(balance.quantity)) || Number(balance.quantity) <= 0) errors.push('inventory balance has an invalid quantity');
    if (scope === 'user' && !mapUser({ id: balance.owner_user_id }, userMap)
      && !mapUser(snapshot.users.find((user) => String(user.id) === String(balance.owner_user_id ?? '')) ?? {}, userMap)) {
      errors.push(`inventory balance owner ${balance.owner_user_id} has no Supabase Auth mapping`);
    }
  }
  for (const event of snapshot.inventoryEvents) {
    if (!optionalUuid(event.material_id) || !optionalUuid(event.inventory_unit_id)) errors.push(`inventory event ${event.id} has an invalid material or unit id`);
    if (!materialIds.has(String(event.material_id)) || !inventoryUnitIds.has(String(event.inventory_unit_id))) errors.push(`inventory event ${event.id} references a missing material or unit`);
    if (!Number.isFinite(Number(event.quantity)) || Number(event.quantity) <= 0) errors.push(`inventory event ${event.id} has an invalid quantity`);
    if (!['use', 'use_correction', 'state_change', 'access_change', 'transfer', 'dispose', 'adjustment'].includes(String(event.event_type))) errors.push(`inventory event ${event.id} has an invalid event type`);
    for (const field of ['from_status_id', 'to_status_id', 'correction_of_id']) {
      if (event[field] && !optionalUuid(event[field])) errors.push(`inventory event ${event.id} has an invalid ${field}`);
      if (event[field] && !statusIds.has(String(event[field])) && field !== 'correction_of_id') errors.push(`inventory event ${event.id} references a missing status`);
    }
    for (const field of ['from_access_scope', 'to_access_scope']) {
      if (event[field] && !['shared', 'user'].includes(String(event[field]).trim().toLowerCase())) errors.push(`inventory event ${event.id} has an invalid ${field}`);
    }
  }
  for (const unit of snapshot.inventoryUnits) {
    if (!['aggregate', 'lot', 'container', 'position'].includes(String(unit.unit_type))) errors.push(`inventory unit ${unit.id} has an invalid unit type`);
    if (!materialIds.has(String(unit.material_id))) errors.push(`inventory unit ${unit.id} references a missing material`);
    if (unit.expiry_date && !/^\d{4}-\d{2}-\d{2}$/.test(String(unit.expiry_date))) errors.push(`inventory unit ${unit.id} has an invalid expiry date`);
  }
  for (const status of snapshot.inventoryStatuses) {
    if (!materialIds.has(String(status.material_id))) errors.push(`inventory status ${status.id} references a missing material`);
  }
  if (snapshot.settings?.brand_icon) warnings.push('the legacy inline brand icon is not copied. Upload it to Supabase Storage after the data migration.');
  if (snapshot.unsupported.groups || snapshot.unsupported.tags) warnings.push(`legacy groups/tags are not represented in the shared prototype (${snapshot.unsupported.groups} groups, ${snapshot.unsupported.tags} tags)`);
  if (snapshot.unsupported.stocktakes) warnings.push(`${snapshot.unsupported.stocktakes} legacy stocktakes are not copied by this first migration pass`);
  if (snapshot.unsupported.auditLogs) warnings.push(`${snapshot.unsupported.auditLogs} legacy audit rows are not copied. A migration audit row is written instead.`);
  if (snapshot.inventoryEvents.length || snapshot.inventoryUnits.length || snapshot.inventoryStatuses.length) {
    warnings.push('stateful inventory tables are copied when all referenced UUIDs and Auth user mappings pass validation');
  }
  const counts = {
    users: snapshot.users.length,
    mappedUsers: mappedUsers.length,
    materials: snapshot.materials.length,
    transactions: snapshot.transactions.length,
    inventoryStatuses: snapshot.inventoryStatuses.length,
    inventoryUnits: snapshot.inventoryUnits.length,
    inventoryUnitBalances: snapshot.inventoryUnitBalances.length,
    inventoryEvents: snapshot.inventoryEvents.length,
  };
  return {
    version: 1,
    status: errors.length ? 'blocked' : 'ready',
    sqliteSchemaVersion: snapshot.schemaVersion,
    source: options.sqlitePath ? path.basename(options.sqlitePath) : '',
    teamId: options.teamId,
    ownerUserId: options.ownerUserId,
    requestId: options.requestId,
    counts,
    mappedUsers: mappedUsers.map((user) => ({ legacyId: String(user.id), username: String(user.username ?? ''), authUserId: user.authUserId, role: user.authRole })),
    unmappedUsers,
    warnings,
    errors,
    allowUnmappedUsers: Boolean(options.allowUnmappedUsers),
  };
}

function parseJsonMap(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new MigrationError('INVALID_ARGUMENT', 'user map must be a JSON object');
  const result = {};
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value !== 'string' || !UUID.test(value)) throw new MigrationError('INVALID_ARGUMENT', `user map value for ${key} must be a UUID`);
    result[String(key)] = value;
  }
  return result;
}

export function parseArgs(argv) {
  const options = { apply: false, json: false, allowUnmappedUsers: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index]);
    if (argument === '--help' || argument === '-h') return { help: true };
    const match = argument.match(/^--([a-z-]+)(?:=(.*))?$/);
    if (!match) throw new MigrationError('INVALID_ARGUMENT', `unknown argument ${argument}`);
    const name = match[1];
    let value = match[2];
    if (value === undefined) {
      if (['apply', 'json', 'allow-unmapped-users'].includes(name)) value = 'true';
      else { value = argv[index + 1]; index += 1; }
    }
    if (name === 'sqlite') options.sqlitePath = path.resolve(String(value));
    else if (name === 'team-id') options.teamId = validUuid(value, 'team-id');
    else if (name === 'owner-user-id') options.ownerUserId = validUuid(value, 'owner-user-id');
    else if (name === 'request-id') options.requestId = validUuid(value, 'request-id');
    else if (name === 'connection') options.connectionString = String(value);
    else if (name === 'user-map') options.userMapPath = path.resolve(String(value));
    else if (name === 'apply') options.apply = String(value).toLowerCase() === 'true';
    else if (name === 'json') options.json = String(value).toLowerCase() === 'true';
    else if (name === 'allow-unmapped-users') options.allowUnmappedUsers = String(value).toLowerCase() === 'true';
    else throw new MigrationError('INVALID_ARGUMENT', `unknown option --${name}`);
  }
  for (const field of ['sqlitePath', 'teamId', 'ownerUserId', 'requestId']) {
    if (!options[field]) throw new MigrationError('INVALID_ARGUMENT', `--${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} is required`);
  }
  return options;
}

export function usage() {
  return `Usage: node scripts/migrate-sqlite-to-postgres.mjs --sqlite FILE --team-id UUID --owner-user-id UUID --request-id UUID [options]\n\nOptions:\n  --user-map FILE              JSON object mapping legacy id or username to Supabase Auth UUID\n  --connection URL             PostgreSQL URL. Defaults to DATABASE_URL or SUPABASE_DB_URL\n  --apply                      Write after every preflight check passes. Default is dry-run\n  --allow-unmapped-users       Keep unmapped actor_user_id values null instead of blocking\n  --json                       Print one machine-readable plan\n  --help                       Show this help\n\nThe command does not copy SQLite passwords. It requires the target team and Auth users to exist.\n`;
}

async function loadUserMap(options) {
  if (!options.userMapPath) return {};
  const content = await readFile(options.userMapPath, 'utf8');
  if (Buffer.byteLength(content, 'utf8') > MAX_JSON_BYTES) throw new MigrationError('INVALID_ARGUMENT', 'user map is too large');
  return parseJsonMap(JSON.parse(content));
}

function valueOrNull(value) {
  return value === '' || value == null ? null : value;
}

function sourceRowMap(snapshot, userMap) {
  const byId = new Map(snapshot.users.map((user) => [String(user.id), user]));
  return (legacyId) => {
    const key = String(legacyId ?? '');
    const user = byId.get(key);
    return user ? mapUser(user, userMap) : userMap[key] ?? null;
  };
}

async function migrateSnapshot(snapshot, options, plan, pool) {
  if (plan.status !== 'ready') throw new MigrationError('PLAN_BLOCKED', 'migration plan contains blocking errors', { plan });
  const client = await pool.connect();
  const mappedUser = sourceRowMap(snapshot, options.userMap ?? {});
  try {
    await client.query('begin');
    await client.query('select set_config($1,$2,true)', ['app.tenant_id', options.teamId]);
    await client.query('select set_config($1,$2,true)', ['app.actor_user_id', options.ownerUserId]);
    await client.query('select set_config($1,$2,true)', ['app.request_id', options.requestId]);
    const team = await client.query('select id, owner_id, status from private.okklab_teams where id=$1 for update', [options.teamId]);
    if (!team.rows[0] || team.rows[0].status !== 'active') throw new MigrationError('TARGET_INVALID', 'target team does not exist or is inactive');
    if (String(team.rows[0].owner_id).toLowerCase() !== options.ownerUserId.toLowerCase()) throw new MigrationError('TARGET_INVALID', 'owner-user-id does not own the target team');
    const existingAudit = await client.query('select id, detail from okklab_shared.audit_logs where team_id=$1 and request_id=$2', [options.teamId, options.requestId]);
    if (existingAudit.rows[0]) {
      await client.query('rollback');
      return { applied: false, idempotent: true, auditId: existingAudit.rows[0].id };
    }
    const counts = await client.query(`select ${TARGET_TABLES.map((table) => `(select count(*)::int from okklab_shared.${table} where team_id=$1) as ${table}`).join(', ')}`, [options.teamId]);
    if (Object.values(counts.rows[0] ?? {}).some((value) => Number(value) > 0)) throw new MigrationError('TARGET_NOT_EMPTY', 'target team already contains OpenLabStock business data', { counts: counts.rows[0] });
    await client.query(`insert into private.okklab_team_members(team_id,user_id,role,status,joined_at) values($1,$2,'owner','active',now()) on conflict(team_id,user_id) do nothing`, [options.teamId, options.ownerUserId]);
    for (const user of snapshot.users) {
      if (!user.active) continue;
      const authUserId = mapUser(user, options.userMap ?? {});
      if (!authUserId || authUserId === options.ownerUserId) continue;
      await client.query(`insert into private.okklab_team_members(team_id,user_id,role,status,joined_at) values($1,$2,$3,'active',now()) on conflict(team_id,user_id) do nothing`, [options.teamId, authUserId, userRole(user, options.ownerUserId, authUserId)]);
    }
    const settings = snapshot.settings;
    await client.query(`insert into okklab_shared.settings(team_id,app_name,lab_name,brand_icon_path) values($1,$2,$3,null)`, [options.teamId, settings?.app_name || 'OpenLabStock', settings?.lab_name || '']);
    for (const material of snapshot.materials) {
      await client.query(`insert into okklab_shared.materials(id,team_id,name,category,quantity,safety_stock,expiry_warning_days,unit,spec,tracking_mode,position_code_help,usage_context_help,active,updated_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,coalesce($14,now()))`, [material.id, options.teamId, material.name, material.category || '', material.quantity, material.safety_stock ?? 0, material.expiry_warning_days ?? 30, material.unit || 'unit', material.spec || '', material.tracking_mode || 'quantity', material.position_code_help || '', material.usage_context_help || '', Boolean(material.active), material.updated_at]);
    }
    for (const status of snapshot.inventoryStatuses) {
      await client.query(`insert into okklab_shared.inventory_statuses(id,team_id,material_id,code,name,usable,terminal,active,sort_order) values($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [status.id, options.teamId, status.material_id, status.code, status.name, Boolean(status.usable), Boolean(status.terminal), Boolean(status.active), status.sort_order ?? 0]);
    }
    for (const unit of snapshot.inventoryUnits) {
      await client.query(`insert into okklab_shared.inventory_units(id,team_id,material_id,unit_type,label,position_code,capacity,expiry_date,note,active,created_at,updated_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,coalesce($11,now()),coalesce($12,now()))`, [unit.id, options.teamId, unit.material_id, unit.unit_type, unit.label || '', unit.position_code || '', unit.capacity ?? 0, valueOrNull(unit.expiry_date), unit.note || '', Boolean(unit.active), unit.created_at, unit.updated_at]);
    }
    for (const balance of snapshot.inventoryUnitBalances) {
      const owner = balance.access_scope === 'user' ? mappedUser(balance.owner_user_id) : '';
      if (balance.access_scope === 'user' && !owner) throw new MigrationError('UNMAPPED_USER', `inventory balance owner ${balance.owner_user_id} has no Auth mapping`);
      await client.query(`insert into okklab_shared.inventory_unit_balances(team_id,inventory_unit_id,status_id,access_scope,owner_user_id,position_code,quantity) values($1,$2,$3,$4,$5,$6,$7)`, [options.teamId, balance.inventory_unit_id, balance.status_id, balance.access_scope, owner || '', balance.position_code || '', balance.quantity]);
    }
    for (const event of snapshot.inventoryEvents) {
      const actor = mappedUser(event.user_id);
      const fromOwner = event.from_access_scope === 'user' ? mappedUser(event.from_owner_user_id) : null;
      const toOwner = event.to_access_scope === 'user' ? mappedUser(event.to_owner_user_id) : null;
      if ((event.from_access_scope === 'user' && !fromOwner) || (event.to_access_scope === 'user' && !toOwner)) throw new MigrationError('UNMAPPED_USER', `inventory event ${event.id} has an unmapped owner`);
      await client.query(`insert into okklab_shared.inventory_events(id,team_id,material_id,material_name,inventory_unit_id,inventory_unit_label,quantity,event_type,from_status_id,from_status_name,to_status_id,to_status_name,from_access_scope,from_owner_user_id,from_owner_name,from_position_code,to_access_scope,to_owner_user_id,to_owner_name,to_position_code,actor_user_id,counterparty,note,correction_of_id,occurred_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,nullif($15,''),$16,$17,$18,nullif($19,''),$20,$21,$22,$23,$24,coalesce($25,now()))`, [event.id, options.teamId, event.material_id, event.material_name, event.inventory_unit_id, event.inventory_unit_label || '', event.quantity, event.event_type, optionalUuid(event.from_status_id), event.from_status_name || '', optionalUuid(event.to_status_id), event.to_status_name || '', event.from_access_scope || '', fromOwner, event.from_owner_name || '', event.from_position_code || '', event.to_access_scope || '', toOwner, event.to_owner_name || '', event.to_position_code || '', actor, event.counterparty || '', event.note || '', optionalUuid(event.correction_of_id), event.occurred_at]);
    }
    for (const record of snapshot.transactions) {
      const actor = mappedUser(record.user_id);
      const actorLegacy = snapshot.users.find((user) => String(user.id) === String(record.user_id ?? ''));
      const owner = String(record.access_scope ?? '').trim().toLowerCase() === 'user'
        ? mappedUser(record.owner_user_id)
        : null;
      const correction = optionalUuid(record.correction_of_id);
      await client.query(`insert into okklab_shared.transactions(id,team_id,type,material_id,material_name,quantity,unit,actor_user_id,actor_name,group_id,group_name,counterparty,note,source_type,operation,inventory_unit_id,inventory_unit_label,status_id,status_name,access_scope,owner_user_id,owner_name,position_code,occurred_at,correction_of_id) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,coalesce($24,now()),$25)`, [record.id, options.teamId, record.type, record.material_id, record.material_name, record.quantity, record.unit || 'unit', actor, record.user_name || actorLegacy?.name || '', record.group_id || '', record.group_name || '', record.counterparty || '', record.note || '', record.source_type || 'manual', record.operation || 'stock', optionalUuid(record.inventory_unit_id), record.inventory_unit_label || '', optionalUuid(record.status_id), record.status_name || '', record.access_scope || '', owner, record.owner_name || '', record.position_code || '', record.occurred_at, correction]);
    }
    const detail = JSON.stringify({ version: 1, sourceSchemaVersion: snapshot.schemaVersion, counts: plan.counts, warnings: plan.warnings });
    const audit = await client.query(`insert into okklab_shared.audit_logs(team_id,actor_user_id,request_id,action,object_type,object_id,detail) values($1,$2,$3,'migration.sqlite_import','tenant',$1,$4::jsonb) returning id`, [options.teamId, options.ownerUserId, options.requestId, detail]);
    await client.query('commit');
    return { applied: true, idempotent: false, auditId: audit.rows[0]?.id ?? null, counts: plan.counts };
  } catch (error) {
    try { await client.query('rollback'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

export async function createPlan(options) {
  const userMap = options.userMap ?? {};
  const snapshot = readLegacyDatabase(options.sqlitePath);
  return { snapshot, plan: migrationPlan(snapshot, { ...options, userMap }) };
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); } catch (error) { console.error(error.message); console.error(usage()); process.exitCode = 2; return; }
  if (options.help) { console.log(usage()); return; }
  try {
    options.userMap = await loadUserMap(options);
    const { snapshot, plan } = await createPlan(options);
    if (options.json && !options.apply) { console.log(JSON.stringify(plan)); return; }
    if (plan.status !== 'ready') throw new MigrationError('PLAN_BLOCKED', 'migration plan is blocked', { plan });
    if (!options.apply) { console.log(JSON.stringify(plan, null, 2)); console.log('Dry-run complete. Add --apply with a reviewed plan to write the target database.'); return; }
    const connectionString = options.connectionString ?? process.env.DATABASE_URL ?? process.env.SUPABASE_DB_URL;
    if (!connectionString) throw new MigrationError('INVALID_ARGUMENT', '--connection or DATABASE_URL/SUPABASE_DB_URL is required with --apply');
    const pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5_000 });
    try { const result = await migrateSnapshot(snapshot, options, plan, pool); console.log(JSON.stringify({ plan, result }, null, 2)); }
    finally { await pool.end(); }
  } catch (error) {
    if (error instanceof MigrationError && error.details?.plan) console.error(JSON.stringify(error.details.plan, null, 2));
    console.error(`${error.code ?? 'MIGRATION_FAILED'}: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();

export { readLegacyDatabase, migrationPlan, migrateSnapshot };

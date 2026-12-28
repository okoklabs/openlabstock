// The wire schema carries current inventory and directory data only.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { hashPassword } from '../../password.mjs';
import { checkMigrationBalances } from '../../packages/core/src/domain/inventory/migration.mjs';
import { inventoryTables, ledgerColumns } from '../../packages/contracts/src/warehouse/migration.mjs';
import { historyEvidence, compareHistory } from '../../packages/contracts/src/warehouse/history.mjs';
import { diffBaseline } from '../../packages/contracts/src/warehouse/baseline.mjs';
import { operationLines } from '../../packages/contracts/src/warehouse/sync.mjs';
import { checkMaterialLabels, readMaterialLabels } from './material-labels.mjs';

// Proof of a common backup, not a substitute for matching the live inventory.
const historyReader = database => table =>
  database.prepare(`SELECT ${ledgerColumns[table]} FROM ${table} ORDER BY id`).iterate();
const historyProof = database => historyEvidence(historyReader(database)).historyProof;

function scopedInventory(database, warehouseId) {
  const [, columns] = inventoryTables.find(([table]) => table === 'materials');
  const projection = columns.split(',').map(field => ['quantity', 'storage_location'].includes(field) ? 'b.' + field : 'm.' + field).join(',');
  const materials = database.prepare(`SELECT ${projection} FROM warehouse_balances b
    JOIN materials m ON m.id=b.material_id
    WHERE b.warehouse_id=? AND m.tracking_mode='quantity' ORDER BY m.id`).all(warehouseId);
  return { materials, inventory_statuses: [], inventory_units: [], inventory_unit_balances: [] };
}

export function readWarehouseBaseline(database, deviceId, afterOperation, includeAccounts = false, warehouseId = null) {
  const ownTransaction = !database.isTransaction;
  if (ownTransaction) database.exec('BEGIN');
  try {
    if (afterOperation) {
      const row = database.prepare('SELECT result FROM warehouse_sync_receipts WHERE device_id = ? AND operation_id = ?').get(deviceId, afterOperation);
      const receipt = row && JSON.parse(row.result);
      if (receipt?.state !== 'applied' || (warehouseId !== null && receipt.warehouseId !== warehouseId)) return null;
    }
    return {
      groups: database.prepare('SELECT id, name, is_default FROM groups ORDER BY id').all(),
      members: database.prepare(includeAccounts
        ? 'SELECT id, name, group_id, active, username FROM users ORDER BY id'
        : 'SELECT id, name, group_id, active FROM users ORDER BY id').all(),
      inventory: warehouseId !== null ? scopedInventory(database, warehouseId) : Object.fromEntries(inventoryTables.map(([table, columns, order]) => [
        table, database.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${order}`).all(),
      ])),
    };
  } finally {
    if (ownTransaction) database.exec('ROLLBACK');
  }
}

// Compare the live ledger inside the write transaction, not just the cached
// revision. A local registration can have changed balances since the last pull.
function inventoryMatches(database, inventory) {
  for (const [table, columns, order] of inventoryTables) {
    const expected = inventory[table];
    const fields = columns.split(',');
    let index = 0;
    for (const row of database.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${order}`).iterate()) {
      const target = expected[index++];
      if (!target || fields.some(field => row[field] !== (target[field] ?? (['storage_location', 'material_note'].includes(field) ? '' : undefined)))) return false;
    }
    if (index !== expected.length) return false;
  }
  return true;
}

function applyWarehouseBaseline(database, baseline, options = {}) {
  applyWarehouseDirectory(database, baseline, options);
  if (!options.initializingOwner && inventoryMatches(database, baseline.inventory)) return;
  replaceWarehouseInventory(database, baseline.inventory);
}

function applyWarehouseDirectory(database, baseline, { initializingOwner, initialPassword }) {
  const defaultGroup = baseline.groups.find((group) => group.is_default === 1);
  if (!defaultGroup || baseline.groups.filter((group) => group.is_default === 1).length !== 1) throw new Error('Invalid warehouse default group');
  const existingGroups = database.prepare('SELECT id, name, is_default FROM groups').all();
  const centerGroups = new Set(baseline.groups.map((group) => group.id));
  const currentGroups = new Map(existingGroups.map(group => [group.id, group]));
  if (existingGroups.length !== baseline.groups.length || baseline.groups.some(group => {
    const current = currentGroups.get(group.id);
    return !current || current.name !== group.name || current.is_default !== group.is_default;
  })) {
    // Free up names before applying renames, including two groups swapping names.
    database.exec("UPDATE groups SET is_default = 0, name = hex(randomblob(16)) || ':' || id");
    const saveGroup = database.prepare(`INSERT INTO groups (id, name, is_default) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, is_default = excluded.is_default`);
    for (const group of baseline.groups) saveGroup.run(group.id, group.name, group.is_default);
  }

  const ownerId = database.prepare("SELECT value FROM metadata WHERE key = 'owner_user_id'").get().value;
  const members = new Map(baseline.members.map((member) => [member.id, member]));
  const localUsers = database.prepare('SELECT id, name, group_id, active, username FROM users').all();
  const accounts = planMemberAccounts(localUsers, members, ownerId);
  const rename = database.prepare('UPDATE users SET username = ? WHERE id = ?');
  // Release changing names first so two members can exchange names atomically.
  const changing = localUsers.filter(user => accounts.has(user.id) && accounts.get(user.id) !== user.username);
  for (const user of changing) rename.run('sync:' + user.id, user.id);
  for (const user of changing) rename.run(accounts.get(user.id), user.id);
  const localIds = new Set(localUsers.map(({ id }) => id));
  const saveMember = database.prepare('UPDATE users SET name = ?, group_id = ?, active = ? WHERE id = ?');
  const removeSessions = database.prepare('DELETE FROM sessions WHERE user_id = ?');
  for (const user of localUsers) {
    const member = members.get(user.id);
    const groupId = member?.group_id ?? defaultGroup.id;
    if (!centerGroups.has(groupId)) throw new Error('Invalid warehouse member group');
    const active = user.id === ownerId ? 1 : member?.active ?? 0;
    if (user.id !== initializingOwner && (!active || groupId !== user.group_id)) removeSessions.run(user.id);
    const name = member?.name ?? user.name;
    if (name !== user.name || groupId !== user.group_id || active !== user.active) {
      saveMember.run(name, groupId, active, user.id);
    }
  }
  insertBaselineMembers(database, baseline.members.filter(({ id }) => !localIds.has(id)), initialPassword, accounts);
  const removeGroup = database.prepare('DELETE FROM groups WHERE id = ?');
  for (const group of existingGroups) if (!centerGroups.has(group.id)) removeGroup.run(group.id);
}

function replaceWarehouseInventory(database, inventory) {
  for (const [table] of inventoryTables.toReversed()) database.exec(`DELETE FROM ${table}`);
  for (const [table, columns] of inventoryTables) {
    const fields = columns.split(',');
    const insert = database.prepare(`INSERT INTO ${table} (${columns}) VALUES (${fields.map(() => '?').join(',')})`);
    for (const row of inventory[table]) insert.run(...fields.map((field) =>
      ['storage_location', 'material_note'].includes(field) ? row[field] ?? '' : row[field]));
  }
}

function applyMaterialQuantityDelta(database, baseline, baseBaseline, changes) {
  const changedCollections = Object.keys(changes ?? {});
  if (!baseBaseline || !changes || changedCollections.some((key) => key !== 'materials')) return false;
  if (!inventoryTables.every(([table]) => Array.isArray(baseBaseline.inventory?.[table]) && Array.isArray(baseline?.inventory?.[table]))) return false;
  if (JSON.stringify(diffBaseline(baseBaseline, baseline)) !== JSON.stringify(changes)) return false;
  if (!inventoryMatches(database, baseBaseline.inventory)) return false;
  const expectedGroups = database.prepare('SELECT id, name, is_default FROM groups ORDER BY id').all();
  if (!sameRows(expectedGroups, baseBaseline.groups)) return false;
  // Only graphical pairing adds a local-only owner. A seeded installation can
  // share its owner with the receiver, so keep it in the comparison by default.
  const accountField = baseBaseline.members[0]?.username ? ', username' : '';
  const mirroredUsers = database.prepare(`SELECT id, name, group_id, active${accountField} FROM users
    WHERE id IS NOT (SELECT value FROM metadata WHERE key = 'warehouse_sync_local_owner') ORDER BY id`).all();
  if (!sameRows(mirroredUsers, baseBaseline.members)) return false;
  if (changedCollections.length === 0) return true;
  const previous = baseBaseline.inventory.materials;
  const change = changes.materials;
  if (change.remove !== change.rows.length) return false;
  const updates = [];
  for (let offset = 0; offset < change.remove; offset++) {
    const oldRow = previous[change.start + offset];
    const newRow = change.rows[offset];
    if (!oldRow || !newRow || oldRow.id !== newRow.id) return false;
    for (const field of Object.keys(oldRow)) {
      if (!['quantity', 'updated_at'].includes(field) && oldRow[field] !== newRow[field]) return false;
    }
    if (oldRow.quantity !== newRow.quantity || oldRow.updated_at !== newRow.updated_at) updates.push(newRow);
  }
  const update = database.prepare('UPDATE materials SET quantity = ?, updated_at = ? WHERE id = ?');
  for (const row of updates) {
    if (update.run(row.quantity, row.updated_at, row.id).changes !== 1) throw new Error('Warehouse material changed during baseline update');
  }
  return true;
}

export function migrateWarehouseSync(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS warehouse_sync_outbox (
      sequence INTEGER PRIMARY KEY,
      operation_id TEXT NOT NULL UNIQUE,
      payload TEXT NOT NULL,
      local_transaction_ids TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'applied', 'conflict')),
      result TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS warehouse_sync_outbox_ready ON warehouse_sync_outbox(sequence) WHERE state <> 'applied';
    CREATE INDEX IF NOT EXISTS warehouse_sync_outbox_voided ON warehouse_sync_outbox(sequence)
      WHERE state = 'applied' AND json_extract(result, '$.review.action') = 'void';
    CREATE TABLE IF NOT EXISTS warehouse_sync_reviews (
      operation_id TEXT NOT NULL REFERENCES warehouse_sync_outbox(operation_id),
      attempt INTEGER NOT NULL,
      decision TEXT NOT NULL,
      PRIMARY KEY (operation_id, attempt)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS warehouse_sync_receipts (
      device_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      result TEXT NOT NULL,
      PRIMARY KEY (device_id, operation_id)
    ) STRICT;
  `);
}

function outboxHead(database, forUpload) {
  const rows = database.prepare(`SELECT operation_id AS operationId, payload, state, result,
    local_transaction_ids AS localTransactionIds,
    (SELECT decision FROM warehouse_sync_reviews WHERE operation_id = outbox.operation_id
      AND attempt = coalesce(json_extract(outbox.result, '$.attempt'), 0) + 1) AS review
    FROM warehouse_sync_outbox AS outbox WHERE state <> 'applied' ORDER BY sequence`);
  if (!forUpload) return rows.get();
  // A blocked A+B batch also blocks later B records. Units of a material
  // share balances, so use their parent rather than the scanned unit ID.
  const blocked = new Set();
  let oldest, findParent;
  for (const row of rows.iterate()) {
    oldest ??= row;
    if (row === oldest && row.state === 'pending') return row;
    const ids = operationLines(JSON.parse(row.payload)).map(line => {
      if (line.kind === 'material') return line.id;
      if (line.kind !== 'unit') return null;
      findParent ??= database.prepare('SELECT material_id FROM inventory_units WHERE id = ?');
      return findParent.get(line.id)?.material_id;
    });
    if (!ids.length || ids.some(id => !id)) return oldest;
    if (row.state === 'pending' && !ids.some(id => blocked.has(id))) return row;
    for (const id of ids) blocked.add(id);
  }
  return oldest;
}

// SQLite returns null-prototype rows; JSON field order is not inventory data.
// Compare flat values exactly, keeping row order and wire fingerprints intact.
function sameFields(left, right, compare = Object.is) {
  if (!right || typeof right !== 'object' || Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key =>
    Object.hasOwn(right, key) && compare(left[key], right[key], key));
}

function sameRows(left, right) {
  return Array.isArray(right) && left.length === right.length && left.every((row, index) => sameFields(row, right[index]));
}

function sameBaseline(left, right) {
  return sameFields(left, right, (a, b, key) => key === 'inventory' ? sameFields(a, b, sameRows) : sameRows(a, b));
}

// This is a read-only explanation, never authority to write or to match by name.
export function pairingDifferences(local, remote, history) {
  const result = {
    onlyLocal: 0, onlyRemote: 0, quantities: 0, profiles: 0,
    directory: !sameRows(local.groups, remote.groups) || !sameRows(local.members, remote.members),
    units: inventoryTables.some(([table]) => table !== 'materials' && !sameRows(local.inventory[table], remote.inventory[table])),
    history, examples: [],
  };
  const describe = row => row ? `${row.quantity} ${row.unit}` : null;
  const add = (kind, left, right) => {
    result[kind]++;
    result.examples.push({
      name: left?.name ?? right.name, local: describe(left), remote: describe(right), kind,
      ...(left && right && left.name !== right.name ? { remoteName: right.name } : {}),
    });
  };
  const remaining = new Map(remote.inventory.materials.map(row => [row.id, row]));
  for (const row of local.inventory.materials) {
    const other = remaining.get(row.id);
    if (!other) add('onlyLocal', row, null);
    else if (row.quantity !== other.quantity || row.unit !== other.unit) add('quantities', row, other);
    else if (!sameFields(row, other)) add('profiles', row, other);
    remaining.delete(row.id);
  }
  for (const row of remaining.values()) add('onlyRemote', null, row);
  return result;
}

const ledgerTables = Object.keys(ledgerColumns);
const migrationError = message => Object.assign(new Error(message), { statusCode: 409 });

function migrationSnapshot(database) {
  const baseline = readWarehouseBaseline(database, '', '', true);
  const history = Object.fromEntries(ledgerTables.map(table =>
    [table, database.prepare(`SELECT ${ledgerColumns[table]} FROM ${table} ORDER BY id`).all()]));
  const digest = createHash('sha256').update(JSON.stringify([baseline, history])).digest('hex');
  return { baseline, history, digest };
}

function installMigration(database, snapshot, ownerId) {
  const { baseline, history } = snapshot;
  const members = baseline.members;
  const owner = database.prepare('SELECT username FROM users WHERE id = ?').get(ownerId);
  if (!owner || !members.length || members.some(member => member.id === ownerId ||
      member.username.toLowerCase() === owner.username.toLowerCase())) {
    throw migrationError('成员与服务器所有者的账号冲突，请先修改重复的登录账号。');
  }
  applyWarehouseBaseline(database, baseline, { initializingOwner: ownerId });
  for (const table of ledgerTables) {
    const fields = ledgerColumns[table].split(',');
    const insert = database.prepare(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`);
    for (const row of history[table]) insert.run(...fields.map(field => row[field]));
  }
  const stored = migrationSnapshot(database);
  checkMigrationBalances(stored.baseline, stored.history);
  stored.baseline.members = stored.baseline.members.filter(member => member.id !== ownerId);
  if (!sameBaseline(stored.baseline, baseline) || !sameFields(stored.history, history, sameRows)) {
    throw migrationError('迁入数据核对失败，服务器库存未更改。请确认两端版本一致。');
  }
}

const loginKey = 'warehouse_login:';
const accessKey = 'warehouse_access_epoch';
const badgePrefix = 'member_badge:';
const badgeDirectory = 'warehouse_badge_directory';
const logins = db => db.prepare("SELECT value FROM metadata WHERE key GLOB 'warehouse_login:*'").all()
  .map(row => JSON.parse(row.value));

function revokeLogin(db, id) {
  db.prepare('DELETE FROM metadata WHERE key = ?').run(loginKey + id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
}

const profilesKey = 'warehouse_lab_directory';

export function warehouseSyncReader(database) {
  return {
    labDirectory(config) {
      const entry = JSON.parse(database.prepare('SELECT value FROM metadata WHERE key = ?').get(profilesKey)?.value ?? 'null');
      return entry && entry.deviceId === config.deviceId && entry.warehouseId === config.warehouseId ? entry.profiles : null;
    },
    memberProfiles() {
      const owner = this.ownerId();
      const tags = new Map();
      for (const { user_id: id, tag_id: tag } of database.prepare('SELECT user_id, tag_id FROM user_tags ORDER BY tag_id').all()) {
        if (!tags.has(id)) tags.set(id, []);
        tags.get(id).push(tag);
      }
      return {
        groups: database.prepare('SELECT id, name, is_default AS isDefault FROM groups ORDER BY is_default DESC, name').all(),
        tags: database.prepare('SELECT id, name FROM tags ORDER BY name').all(),
        directory: database.prepare('SELECT id, name, role, group_id AS groupId, note FROM users WHERE active = 1 ORDER BY name')
          .all().map(row => ({ ...row, tagIds: tags.get(row.id) ?? [], isOwner: row.id === owner })),
      };
    },
    memberBadge: id => JSON.parse(database.prepare('SELECT value FROM metadata WHERE key = ?').get(badgePrefix + id)?.value ?? 'null'),
    memberBadgeDirectory: () => Object.fromEntries(database.prepare(`SELECT u.id, json_extract(m.value, '$.hash') AS hash
      FROM metadata m JOIN users u ON m.key = 'member_badge:' || u.id
      WHERE m.key GLOB 'member_badge:*' AND u.active = 1 AND json_extract(m.value, '$.hash') IS NOT NULL`)
      .all().map(row => [row.hash, row.id])),
    badgeMember: hash => JSON.parse(database.prepare('SELECT value FROM metadata WHERE key = ?').get(badgeDirectory)?.value ?? '{}')[hash],
    accessEpoch: () => database.prepare('SELECT value FROM metadata WHERE key = ?').get(accessKey)?.value,
    loginFor: id => JSON.parse(database.prepare('SELECT value FROM metadata WHERE key = ?').get(loginKey + id)?.value ?? 'null'),
    findLogin: username => logins(database).find(row => row.username === username),
    activeAccounts: () => database.prepare('SELECT id, username, salt FROM users WHERE active = 1 ORDER BY id').all(),
    conflictBalances: (ids) => ids.length ? database.prepare(`
      SELECT id, quantity FROM materials WHERE active = 1 AND id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(ids)) : [],
    // Keep the submitted order and missing rows. Archived labels still explain a conflict.
    conflictLabels: (lines) => database.prepare(`
      SELECT m.name, m.unit, u.label
      FROM json_each(?) AS line
      LEFT JOIN inventory_units u ON json_extract(line.value, '$.kind') = 'unit'
        AND u.id = json_extract(line.value, '$.id')
      LEFT JOIN materials m ON m.id = CASE json_extract(line.value, '$.kind')
        WHEN 'material' THEN json_extract(line.value, '$.id') ELSE u.material_id END
      ORDER BY line.key
    `).all(JSON.stringify(lines)),
    head: ({ forUpload = false } = {}) => outboxHead(database, forUpload),
    counts() {
      // One snapshot, two partial indexes. Completed receipts need no JSON scan at poll time.
      const { total, voided, waiting, conflict } = database.prepare(`
        SELECT (SELECT count(*) FROM warehouse_sync_outbox) AS total,
          (SELECT count(*) FROM warehouse_sync_outbox
            WHERE state = 'applied' AND json_extract(result, '$.review.action') = 'void') AS voided,
          count(*) AS waiting, count(*) FILTER (WHERE state = 'conflict') AS conflict
        FROM warehouse_sync_outbox WHERE state <> 'applied'
      `).get();
      return [
        { state: 'applied', count: total - waiting - voided },
        { state: 'conflict', count: conflict },
        { state: 'pending', count: waiting - conflict },
        { state: 'voided', count: voided },
      ].filter(({ count }) => count > 0);
    },
    lastOperation: () => database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_last_applied'").get()?.value
      ?? database.prepare(`SELECT operation_id AS id
      FROM warehouse_sync_outbox WHERE state = 'applied' ORDER BY sequence DESC LIMIT 1`).get()?.id ?? '',
    lastSyncAt: () => database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_last_success'").get()?.value ?? null,
    canReviewAdjustments: () => ['1', '2'].includes(database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_review_version'").get()?.value),
    canReviewDecimals: () => database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_review_version'").get()?.value === '2',
    mixedBatchSync: () => database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_mixed_batches'").get()?.value === '1',
    inventoryUnitSync() {
      const stored = database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_inventory_units'").get()?.value;
      return stored === '1' ? true : stored === '0' ? false : null;
    },
    baselineRevision: () => database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_baseline'").get()?.value ?? '',
    checkpoint: () => database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_checkpoint'").get()?.value,
    directoryRevision: () => database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_directory_revision'").get()?.value ?? '',
    needsMemberDirectoryRefresh: () => database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_member_directory'").get()?.value !== '1',
    readBaseline: (deviceId, afterOperation, includeAccounts) => readWarehouseBaseline(database, deviceId, afterOperation, includeAccounts),
    readScopedBaseline: (warehouseId, deviceId, afterOperation, includeAccounts) => {
      if (typeof warehouseId !== 'string' || !warehouseId.trim()) throw new Error('Missing warehouse scope');
      return readWarehouseBaseline(database, deviceId, afterOperation, includeAccounts, warehouseId);
    },
    materialLabels: () => readMaterialLabels(database),
    inspectLabels: labels => checkMaterialLabels(database, labels, { merging: true }),
    binding: () => database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_binding'").get()?.value,
    settings: () => database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_settings'").get()?.value,
    canInitialize: () => Boolean(database.prepare(`SELECT
      NOT EXISTS (SELECT 1 FROM transactions) AND NOT EXISTS (SELECT 1 FROM inventory_events)
      AND NOT EXISTS (SELECT 1 FROM materials) AND (SELECT count(*) FROM users) = 1
      AND (SELECT count(*) FROM groups) = 1 AND EXISTS (SELECT 1 FROM groups WHERE is_default = 1 AND name = '默认组')
      AS ready`).get().ready),
    historyProof: () => historyProof(database),
    historyEvidence: () => historyEvidence(historyReader(database), true),
    compareHistory: (index, onLocal) => compareHistory(historyReader(database), index, onLocal),
    migrationSnapshot: () => migrationSnapshot(database),
    migrationReceipt: () => JSON.parse(database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_migration_receipt'").get()?.value ?? 'null'),
    mergeAttempt: attempt => JSON.parse(database.prepare('SELECT value FROM metadata WHERE key = ?')
      .get('warehouse_merge_attempt:' + attempt)?.value ?? 'null'),
    mergeReceipt: digest => JSON.parse(database.prepare('SELECT value FROM metadata WHERE key = ?')
      .get('warehouse_merge_receipt:' + digest)?.value ?? 'null'),
    pendingMerge: () => JSON.parse(database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_pending_merge'").get()?.value ?? 'null'),
    ownerId: () => database.prepare("SELECT value FROM metadata WHERE key = 'owner_user_id'").get()?.value,
    pairingPlan(remote, proof, receipt) {
      const sync = warehouseSyncReader(database);
      if (sync.canInitialize()) return { mode: 'download', localMaterials: 0 };
      const local = readWarehouseBaseline(database, '', '', true);
      const localMaterials = local.inventory.materials.length;
      const history = !proof ? 'unverified' : proof === historyProof(database) ? 'same' : 'different';
      if (receipt && history === 'same' && !sync.head() && receipt.digest === migrationSnapshot(database).digest) {
        const members = remote.members.filter(member => member.id !== receipt.ownerId);
        if (members.length + 1 === remote.members.length && sameBaseline(local, { ...remote, members })) {
          return { mode: 'adopt', localMaterials };
        }
      }
      if (!sync.head() && history === 'same' && sameBaseline(local, remote)) {
        return { mode: 'resume', localMaterials };
      }
      return { mode: 'review', localMaterials, differences: {
        ...pairingDifferences(local, remote, history), pending: Boolean(sync.head()),
      } };
    },
    isLocalSetupOwner: (id) => database.prepare("SELECT value FROM metadata WHERE key = 'warehouse_sync_local_owner'").get()?.value === id,
  };
}

export function warehouseSyncWriter(database, clearSnapshot, dataDir) {
  // A restored SQLite snapshot must not re-enable a code revoked since that snapshot.
  // Keep only a digest outside the database, never the badge or a second member list.
  const checkpoint = dataDir && path.join(dataDir, 'warehouse-badges.sha256');
  const checksum = value => createHash('sha256').update(value).digest('hex');
  const savedDirectory = () => database.prepare('SELECT value FROM metadata WHERE key = ?').get(badgeDirectory)?.value;
  return {
    ...warehouseSyncReader(database),
    saveMemberProfiles({ deviceId, warehouseId }, profiles) {
      const value = JSON.stringify({ deviceId, warehouseId, profiles });
      if (database.prepare('SELECT value FROM metadata WHERE key = ?').get(profilesKey)?.value !== value) {
        database.prepare('INSERT OR REPLACE INTO metadata (key,value) VALUES (?,?)').run(profilesKey, value);
      }
    },
    saveMemberBadge(id, record) {
      database.prepare('INSERT OR REPLACE INTO metadata (key,value) VALUES (?,?)').run(badgePrefix + id, JSON.stringify(record));
    },
    checkBadgeDirectory() {
      const stored = savedDirectory();
      if (!checkpoint || !stored) return;
      try {
        if (readFileSync(checkpoint, 'utf8') === checksum(stored)) return;
      } catch {
        // Missing or unreadable after a device change. Wait for a fresh server response.
      }
      database.prepare('DELETE FROM metadata WHERE key = ?').run(badgeDirectory);
    },
    saveBadgeDirectory(directory) {
      const value = JSON.stringify(directory);
      const previous = savedDirectory();
      if (value !== previous) {
        // Publish first. An interrupted commit fails closed on the next startup.
        if (checkpoint) {
          writeFileSync(checkpoint + '.tmp', checksum(value), { mode: 0o600, flush: true });
          renameSync(checkpoint + '.tmp', checkpoint);
        }
        database.prepare('INSERT OR REPLACE INTO metadata (key,value) VALUES (?,?)').run(badgeDirectory, value);
      }
    },
    rememberLogin(grant) {
      // Do not reactivate a cookie that predates pairing or the offline window.
      const previous = this.loginFor(grant.id);
      if (!previous || previous.expiresAt <= grant.checkedAt) revokeLogin(database, grant.id);
      for (const old of logins(database)) {
        if ((old.username === grant.username && old.id !== grant.id) || (old.id === grant.id && old.stamp !== grant.stamp)) {
          revokeLogin(database, old.id);
        }
      }
      database.prepare('INSERT OR REPLACE INTO metadata (key,value) VALUES (?,?)').run(loginKey + grant.id, JSON.stringify(grant));
    },
    forgetLogin(grant) {
      const current = this.loginFor(grant.id);
      if (current?.stamp === grant.stamp && current.checkedAt === grant.checkedAt) revokeLogin(database, grant.id);
    },
    reconcileLogins(versions) {
      if (!Object.keys(versions).length) {
        this.saveBadgeDirectory({});
        database.prepare('DELETE FROM metadata WHERE key = ?').run(profilesKey);
      }
      const epoch = createHash('sha256').update(JSON.stringify(versions)).digest('hex');
      if (this.accessEpoch() !== epoch) {
        database.prepare('INSERT OR REPLACE INTO metadata (key,value) VALUES (?,?)').run(accessKey, epoch);
      }
      for (const grant of logins(database)) {
        if (versions[grant.id] !== grant.stamp || Date.now() >= grant.expiresAt) revokeLogin(database, grant.id);
      }
    },
    approveMerge(attempt, digest, scope) {
      database.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run(
        'warehouse_merge_attempt:' + attempt, JSON.stringify({ digest, scope }));
    },
    cancelMerge(attempt) {
      database.prepare("UPDATE metadata SET value = json_set(value, '$.cancelled', 1) WHERE key = ?")
        .run('warehouse_merge_attempt:' + attempt);
    },
    importMigration(snapshot, ownerId) {
      const sync = warehouseSyncReader(database);
      if (!sync.canInitialize() || sync.ownerId() !== ownerId || sync.migrationReceipt()) {
        throw migrationError('服务器已变化，请重新核对库存。');
      }
      installMigration(database, snapshot, ownerId);
      database.prepare("INSERT INTO metadata (key, value) VALUES ('warehouse_migration_receipt', ?)").run(
        JSON.stringify({ digest: snapshot.digest, ownerId }));
      clearSnapshot();
    },
    saveCheckpoint(encoded) {
      if (!encoded) return database.prepare("DELETE FROM metadata WHERE key = 'warehouse_sync_checkpoint'").run();
      database.prepare(`INSERT INTO metadata (key,value) VALUES ('warehouse_sync_checkpoint',?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE metadata.value <> excluded.value`).run(encoded);
    },
    bind: (binding) => database.prepare("INSERT INTO metadata (key, value) VALUES ('warehouse_sync_binding', ?)").run(binding),
    saveSettings: (config) => database.prepare("INSERT INTO metadata (key, value) VALUES ('warehouse_sync_settings', ?)").run(JSON.stringify(config)),
    initialize(revision, baseline, localOwner, password, mode, labels = []) {
      if (mode === 'adopt') applyWarehouseDirectory(database, baseline, {});
      if (localOwner || mode === 'merge') applyWarehouseBaseline(database, baseline, { initializingOwner: localOwner, initialPassword: password });
      checkMaterialLabels(database, labels, { save: true });
      const save = database.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
      save.run('warehouse_sync_baseline', revision);
      // Migration deliberately excludes password material. Keep the source
      // owner for maintenance only, including when adopting a lost receipt.
      const maintenanceOwner = mode === 'adopt' ? this.ownerId() : localOwner;
      if (maintenanceOwner) save.run('warehouse_sync_local_owner', maintenanceOwner);
      save.run('warehouse_sync_member_directory', '1');
      clearSnapshot();
    },
    enqueue: (operation, localTransactionIds) => database.prepare(`INSERT INTO warehouse_sync_outbox
      (operation_id, payload, local_transaction_ids) VALUES (?, ?, ?)`)
      .run(operation.operationId, JSON.stringify(operation), JSON.stringify(localTransactionIds)),
    acknowledge(operationId, receipt) {
      const result = database.prepare(`UPDATE warehouse_sync_outbox SET state = ?, result = ?
        WHERE operation_id = ? AND state = 'pending'`).run(receipt.state, JSON.stringify(receipt), operationId);
      // Review of an older row may finish last. Use receipt order, not enqueue order.
      if (result.changes && receipt.state === 'applied') {
        database.prepare(`INSERT INTO metadata (key,value) VALUES ('warehouse_sync_last_applied',?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(operationId);
      }
      return result;
    },
    retryConflict: (operationId) => database.prepare(`UPDATE warehouse_sync_outbox SET state = 'pending'
      WHERE operation_id = ? AND state = 'conflict'`).run(operationId),
    saveReview: (operationId, attempt, review) => database.prepare(`INSERT INTO warehouse_sync_reviews
      (operation_id, attempt, decision) VALUES (?, ?, ?)`).run(operationId, attempt, JSON.stringify(review)),
    markSyncSuccess: (time) => database.prepare(`INSERT INTO metadata (key, value) VALUES ('warehouse_sync_last_success', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(time),
    saveCapabilities({ reviewVersion, inventoryUnitSync, mixedBatchSync }) {
      database.prepare(`INSERT INTO metadata (key, value) VALUES
        ('warehouse_sync_review_version', ?), ('warehouse_sync_inventory_units', ?), ('warehouse_sync_mixed_batches', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE metadata.value <> excluded.value`).run(
        reviewVersion === 2 ? '2' : reviewVersion === 1 ? '1' : '0',
        inventoryUnitSync === true ? '1' : inventoryUnitSync === false ? '0' : '',
        mixedBatchSync === true ? '1' : '0',
      );
    },
    applyPendingDirectory({ afterOperation, revision, baseline, expectedRevision }) {
      const reader = warehouseSyncReader(database);
      if (!reader.head() || reader.lastOperation() !== afterOperation || reader.directoryRevision() !== expectedRevision) return false;
      if (!baseline) return expectedRevision === revision;
      applyWarehouseDirectory(database, baseline, {});
      // A partial pull must never authorize skipping the next inventory reconciliation.
      database.prepare("DELETE FROM metadata WHERE key = 'warehouse_sync_baseline'").run();
      database.prepare(`INSERT INTO metadata (key,value) VALUES ('warehouse_sync_directory_revision',?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(revision);
      clearSnapshot();
      return true;
    },
    applyBaseline({ afterOperation, revision, baseline, expectedRevision, deltaChanges, baseBaseline }) {
      const reader = warehouseSyncReader(database);
      if (reader.head() || reader.lastOperation() !== afterOperation || reader.baselineRevision() !== expectedRevision) return false;
      if (expectedRevision === revision && !reader.needsMemberDirectoryRefresh()) return true;
      if (!baseline) return false;
      if (!applyMaterialQuantityDelta(database, baseline, baseBaseline, deltaChanges)) applyWarehouseBaseline(database, baseline);
      database.prepare("DELETE FROM metadata WHERE key = 'warehouse_sync_directory_revision'").run();
      database.prepare(`INSERT INTO metadata (key, value) VALUES ('warehouse_sync_baseline', ?), ('warehouse_sync_member_directory', '1')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(revision);
      clearSnapshot();
      return true;
    },
    findReceipt: (deviceId, operationId) => database.prepare(`SELECT input_hash AS inputHash, result
      FROM warehouse_sync_receipts WHERE device_id = ? AND operation_id = ?`).get(deviceId, operationId),
    saveReceipt: (deviceId, operationId, inputHash, receipt) => database.prepare(`INSERT INTO warehouse_sync_receipts
      (device_id, operation_id, input_hash, result) VALUES (?, ?, ?, ?)`)
      .run(deviceId, operationId, inputHash, JSON.stringify(receipt)),
    updateReceipt: (deviceId, operationId, receipt) => database.prepare(`UPDATE warehouse_sync_receipts SET result = ?
      WHERE device_id = ? AND operation_id = ?`).run(JSON.stringify(receipt), deviceId, operationId),
    async applyBatch(apply) {
      database.exec('SAVEPOINT warehouse_sync_batch');
      try {
        const result = await apply();
        database.exec('RELEASE warehouse_sync_batch');
        return result;
      } catch (error) {
        database.exec('ROLLBACK TO warehouse_sync_batch');
        database.exec('RELEASE warehouse_sync_batch');
        clearSnapshot();
        throw error;
      }
    },
  };
}

function planMemberAccounts(localUsers, members, ownerId) {
  const accounts = new Map();
  const occupied = new Set();
  for (const user of localUsers) {
    // Keep maintenance accounts and mappings from servers without account sync.
    if (user.id === ownerId || !members.get(user.id)?.username) {
      occupied.add(user.username.toLowerCase());
      accounts.set(user.id, user.username);
    }
  }
  const reserved = new Set();
  for (const { username } of members.values()) {
    if (username === undefined) continue;
    reserved.add(username.toLowerCase());
  }
  for (const member of members.values()) {
    if (accounts.has(member.id)) continue;
    let username = member.username;
    if (!username || occupied.has(username.toLowerCase())) {
      const prefix = `member-${member.id.slice(0, 8)}`;
      username = prefix;
      let suffix = 2;
      while (occupied.has(username) || reserved.has(username)) username = `${prefix}-${suffix++}`;
    }
    occupied.add(username.toLowerCase());
    accounts.set(member.id, username);
  }
  return accounts;
}

function insertBaselineMembers(database, members, initialPassword, accounts) {
  if (!members.length) return;
  // Fresh accounts receive no usable password or privileges from the server.
  const { salt, passwordHash } = initialPassword ?? hashPassword(randomBytes(32).toString('hex'));
  const insert = database.prepare(`INSERT INTO users (id, username, name, role, group_id, active, salt, password_hash)
    VALUES (?, ?, ?, 'member', ?, ?, ?, ?)`);
  for (const member of members) {
    insert.run(member.id, accounts.get(member.id), member.name, member.group_id, member.active, salt, passwordHash);
  }
}

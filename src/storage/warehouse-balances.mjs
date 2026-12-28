import { addQuantity, planQuantityMovement } from '../../packages/core/src/domain/inventory/quantity.mjs';
import { planWarehouseTransferRecord } from '../../packages/core/src/application/inventory/warehouse-transfer.mjs';

// Isolated receiver pilot only. Never infer a warehouse for existing stock or history.
export function migrateWarehouseBalances(db, { initialize = false } = {}) {
  if (!db.isTransaction) throw new Error('Warehouse migration requires a transaction');
  const current = db.prepare("SELECT value FROM metadata WHERE key='warehouse_balance_schema'").get();
  if (current) {
    validateWarehouseBackup(db);
    if (current.value === '1') migrateDevices(db);
    if (current.value !== '3') migrateTransfers(db);
    if (!db.prepare('PRAGMA table_info(warehouse_balances)').all().some(column => column.name === 'storage_location')) {
      db.exec("ALTER TABLE warehouse_balances ADD COLUMN storage_location TEXT NOT NULL DEFAULT ''");
    }
    return;
  }
  if (!initialize) throw new Error('缺少分仓接收端配置，不能使用普通单机库存。');
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('warehouse_balances','warehouse_movements','warehouse_devices','warehouse_transfers')").get()
      || db.prepare('SELECT 1 FROM warehouse_sync_receipts LIMIT 1').get()) {
    throw new Error('已有分仓数据或接收回执，不能自动推断仓库归属。');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS warehouse_balances (
      warehouse_id TEXT NOT NULL CHECK(length(trim(warehouse_id)) > 0),
      material_id TEXT NOT NULL REFERENCES materials(id),
      storage_location TEXT NOT NULL DEFAULT '',
      quantity REAL NOT NULL CHECK(quantity >= 0),
      PRIMARY KEY (warehouse_id, material_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS warehouse_balances_material ON warehouse_balances(material_id);
    CREATE TABLE IF NOT EXISTS warehouse_movements (
      transaction_id TEXT PRIMARY KEY REFERENCES transactions(id),
      warehouse_id TEXT NOT NULL CHECK(length(trim(warehouse_id)) > 0),
      device_id TEXT,
      operation_id TEXT,
      CHECK ((device_id IS NULL) = (operation_id IS NULL)),
      FOREIGN KEY (device_id, operation_id) REFERENCES warehouse_sync_receipts(device_id, operation_id)
        DEFERRABLE INITIALLY DEFERRED
    ) STRICT;
    CREATE INDEX warehouse_movement_receipt ON warehouse_movements(device_id, operation_id);
    INSERT INTO metadata(key,value) VALUES ('warehouse_balance_schema','1');
  `);
  migrateDevices(db);
  migrateTransfers(db);
}

function migrateTransfers(db) {
  db.exec(`
    CREATE TABLE warehouse_transfers (
      sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, materialId TEXT NOT NULL, materialName TEXT NOT NULL, unit TEXT NOT NULL,
      fromId TEXT NOT NULL, toId TEXT NOT NULL CHECK(fromId <> toId),
      fromName TEXT NOT NULL, toName TEXT NOT NULL, quantity REAL NOT NULL CHECK(quantity > 0),
      fromBalance REAL NOT NULL CHECK(fromBalance >= 0), toBalance REAL NOT NULL CHECK(toBalance >= 0),
      userId TEXT NOT NULL, userName TEXT NOT NULL, groupId TEXT NOT NULL, groupName TEXT NOT NULL,
      occurredAt TEXT NOT NULL, sourceType TEXT NOT NULL DEFAULT 'warehouse_transfer' CHECK(sourceType='warehouse_transfer'),
      FOREIGN KEY(fromId,materialId) REFERENCES warehouse_balances(warehouse_id,material_id),
      FOREIGN KEY(toId,materialId) REFERENCES warehouse_balances(warehouse_id,material_id)
    ) STRICT;
    CREATE INDEX warehouse_transfers_source ON warehouse_transfers(fromId,sequence);
    CREATE INDEX warehouse_transfers_destination ON warehouse_transfers(toId,sequence);
    UPDATE metadata SET value='3' WHERE key='warehouse_balance_schema';
  `);
}

function migrateDevices(db) {
  db.exec(`
    CREATE TABLE warehouse_devices (
      device_id TEXT PRIMARY KEY,
      warehouse_id TEXT NOT NULL,
      name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 64),
      token_digest BLOB UNIQUE CHECK(length(token_digest)=32),
      created_at TEXT NOT NULL,
      disabled_at TEXT,
      CHECK ((disabled_at IS NULL) = (token_digest IS NOT NULL))
    ) STRICT;
    CREATE UNIQUE INDEX warehouse_active_device ON warehouse_devices(warehouse_id) WHERE disabled_at IS NULL;
    UPDATE metadata SET value='2' WHERE key='warehouse_balance_schema';
  `);
}

export function warehouseDeviceReader(db) {
  return {
    hasWarehouseBalances: () => Boolean(db.prepare("SELECT 1 FROM metadata WHERE key='warehouse_balance_schema'").get()),
    warehouseAllocationBlocked: () => Boolean(db.prepare(`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM metadata WHERE key IN ('warehouse_sync_binding','warehouse_sync_settings','warehouse_pending_merge'))
      OR EXISTS (SELECT 1 FROM warehouse_sync_outbox)
      OR EXISTS (SELECT 1 FROM warehouse_sync_receipts)
      OR EXISTS (SELECT 1 FROM stocktakes WHERE status='open')`).get()),
    warehouseNames: () => JSON.parse(db.prepare("SELECT value FROM metadata WHERE key='warehouse_names'").get()?.value ?? '{}'),
    findTransfer: id => db.prepare('SELECT * FROM warehouse_transfers WHERE id=?').get(id),
    transferPage(warehouseId, before, limit) {
      const filter = warehouseId ? 'AND (fromId=? OR toId=?)' : '';
      const rows = db.prepare(`SELECT * FROM warehouse_transfers WHERE sequence < ? ${filter}
        ORDER BY sequence DESC LIMIT ?`).all(before, ...(warehouseId ? [warehouseId, warehouseId] : []), limit + 1);
      return { items: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1].sequence : null };
    },
    warehouseStock(warehouseId) {
      return db.prepare(`SELECT b.material_id AS materialId, b.quantity, m.quantity AS total, b.storage_location AS storageLocation
        FROM warehouse_balances b JOIN materials m ON m.id=b.material_id
        WHERE b.warehouse_id=? AND m.active=1 ORDER BY b.material_id`).all(warehouseId)
        .map(({ storageLocation, ...row }) => ({ ...row, ...(storageLocation && { storageLocation }) }));
    },
    materialWarehouses(materialId) {
      const names = this.warehouseNames();
      return db.prepare('SELECT warehouse_id AS id, quantity, storage_location AS storageLocation FROM warehouse_balances WHERE material_id=? ORDER BY warehouse_id')
        .all(materialId).map(row => ({ id: row.id, quantity: row.quantity, name: names[row.id] ?? row.id,
          ...(row.storageLocation && { storageLocation: row.storageLocation }) }));
    },
    listAllocatedWarehouses() {
      return db.prepare('SELECT DISTINCT warehouse_id FROM warehouse_balances ORDER BY warehouse_id').all().map(row => row.warehouse_id);
    },
    lookupWarehouseDevice(deviceId) {
      if (!this.hasWarehouseBalances()) return null;
      return db.prepare(`SELECT device_id AS deviceId, warehouse_id AS warehouseId, token_digest AS digest
        FROM warehouse_devices WHERE device_id=? AND disabled_at IS NULL`).get(deviceId);
    },
    listWarehouseDevices() {
      return db.prepare(`SELECT device_id AS deviceId, warehouse_id AS warehouseId, name,
        created_at AS createdAt, disabled_at AS disabledAt FROM warehouse_devices ORDER BY created_at,device_id`).all();
    },
  };
}

// Both scheduled snapshots and an offline restore must validate the same ledger.
export function validateWarehouseBackup(db, { allowWarehouseBinding = true } = {}) {
  const marker = db.prepare("SELECT value FROM metadata WHERE key='warehouse_balance_schema'").get();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('warehouse_balances','warehouse_movements','warehouse_devices','warehouse_transfers')").all();
  if (!marker && !tables.length) return false;
  if (!allowWarehouseBinding) throw new Error('分仓备份不能在线恢复，请停服后一起恢复库存、仓库归属和回执。');
  if (!['1','2','3'].includes(marker?.value) || tables.length !== Number(marker.value) + 1
      || tables.some(row => row.name === 'warehouse_devices') !== (marker.value !== '1')
      || tables.some(row => row.name === 'warehouse_transfers') !== (marker.value === '3')) {
    throw new Error('分仓备份缺少必要的数据表或版本标记。');
  }

  const rows = db.prepare(`SELECT m.id, m.quantity AS total, b.quantity AS part
    FROM materials m LEFT JOIN warehouse_balances b ON b.material_id=m.id
    WHERE m.tracking_mode='quantity' ORDER BY m.id,b.warehouse_id`);
  let previous;
  let sum = 0;
  for (const row of rows.iterate()) {
    if (previous && previous.id !== row.id) {
      if (previous.total !== sum) throw new Error('分仓余额合计与耗材库存不一致。');
      sum = 0;
    }
    sum = addQuantity(sum, row.part ?? 0);
    previous = row;
  }
  if (previous && previous.total !== sum) throw new Error('分仓余额合计与耗材库存不一致。');

  const links = db.prepare('SELECT transaction_id,warehouse_id FROM warehouse_movements WHERE device_id=? AND operation_id=?');
  for (const row of db.prepare('SELECT device_id,operation_id,result FROM warehouse_sync_receipts').iterate()) {
    const result = JSON.parse(row.result);
    const ids = result.state === 'conflict' ? [] : result.transactionIds ?? result.recordIds;
    const actual = links.all(row.device_id, row.operation_id);
    if (typeof result.warehouseId !== 'string' || !result.warehouseId.trim()
        || result.deviceId !== row.device_id || result.operationId !== row.operation_id
        || !['applied', 'conflict'].includes(result.state) || !Array.isArray(ids)
        || (!ids.length && result.state === 'applied' && result.review?.action !== 'void')
        || ids.length !== actual.length || actual.some(link =>
          link.warehouse_id !== result.warehouseId || !ids.includes(link.transaction_id))) {
      throw new Error('分仓同步回执与流水归属不一致。');
    }
  }
  return true;
}

export function warehouseBalanceWriter(db, requireWrite, readMaterial, record) {
  function readBalanceForUpdate(warehouseId, materialId) {
    requireWrite();
    return db.prepare(`SELECT warehouse_id AS warehouseId, material_id AS materialId, quantity
      FROM warehouse_balances WHERE warehouse_id=? AND material_id=?`).get(warehouseId, materialId);
  }

  function writeWarehouseMovement({ balance, transaction, receiptKey }) {
    const { warehouseId, materialId } = transaction;
    const current = readBalanceForUpdate(warehouseId, materialId);
    const material = readMaterial(materialId);
    if (!current || !material || balance.warehouseId !== warehouseId || balance.materialId !== materialId) {
      throw new Error('Warehouse movement scope mismatch');
    }
    const rows = db.prepare('SELECT warehouse_id, quantity FROM warehouse_balances WHERE material_id=? ORDER BY warehouse_id').all(materialId);
    const total = rows.reduce((sum, row) => addQuantity(sum, row.quantity), 0);
    const next = rows.reduce((sum, row) => addQuantity(sum, row.warehouse_id === warehouseId ? balance.quantity : row.quantity), 0);
    const local = planQuantityMovement({ ...material, quantity: current.quantity }, transaction.type, transaction.quantity, transaction.unit);
    const combined = planQuantityMovement(material, transaction.type, transaction.quantity, transaction.unit);
    if (total !== material.quantity || !local.ok || local.balance !== balance.quantity || !combined.ok || next !== combined.balance) {
      throw new Error('Warehouse balance changed or inconsistent');
    }
    db.prepare('UPDATE warehouse_balances SET quantity=? WHERE warehouse_id=? AND material_id=?')
      .run(balance.quantity, warehouseId, materialId);
    record({ material: { ...material, quantity: combined.balance, updatedAt: balance.updatedAt }, transaction, createdMaterial: false });
    db.prepare('INSERT INTO warehouse_movements(transaction_id, warehouse_id, device_id, operation_id) VALUES(?,?,?,?)')
      .run(transaction.id, warehouseId, receiptKey?.deviceId ?? null, receiptKey?.operationId ?? null);
  }

  function transferWarehouseStock(input, user, group) {
    requireWrite();
    const { id, materialId, fromId, toId } = input;
    const reader = warehouseDeviceReader(db);
    const previous = reader.findTransfer(id);
    const plan = planWarehouseTransferRecord({
      input, user, group, previous, now: new Date().toISOString(),
      material: previous ? undefined : readMaterial(materialId),
      rows: previous ? undefined : reader.materialWarehouses(materialId),
    });
    if (plan.error || plan.replay) return plan;
    const { transfer } = plan;
    const update = db.prepare('UPDATE warehouse_balances SET quantity=? WHERE warehouse_id=? AND material_id=?');
    if (update.run(transfer.fromBalance, fromId, materialId).changes !== 1 ||
        update.run(transfer.toBalance, toId, materialId).changes !== 1) throw new Error('调拨仓库余额写入失败');
    db.prepare(`INSERT INTO warehouse_transfers(id,materialId,materialName,unit,fromId,toId,fromName,toName,
      quantity,fromBalance,toBalance,userId,userName,groupId,groupName,occurredAt,sourceType)
      VALUES(:id,:materialId,:materialName,:unit,:fromId,:toId,:fromName,:toName,
      :quantity,:fromBalance,:toBalance,:userId,:userName,:groupId,:groupName,:occurredAt,:sourceType)`).run(transfer);
    return { transfer: reader.findTransfer(id) };
  }

  function readWarehouseConflictBalances(warehouseId, ids) {
    requireWrite();
    if (!ids.length) return [];
    return db.prepare(`SELECT b.material_id AS id, b.quantity FROM warehouse_balances b
      JOIN materials m ON m.id=b.material_id WHERE b.warehouse_id=? AND m.active=1
      AND b.material_id IN (SELECT value FROM json_each(?))`).all(warehouseId, JSON.stringify(ids));
  }

  function addWarehouseDevice({ warehouseId, deviceId, name, digest }) {
    requireWrite();
    return db.prepare(`INSERT INTO warehouse_devices(device_id, warehouse_id, name, token_digest, created_at)
      SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM warehouse_balances WHERE warehouse_id=?)
      ON CONFLICT(warehouse_id) WHERE disabled_at IS NULL DO NOTHING`)
      .run(deviceId, warehouseId, name, digest, new Date().toISOString(), warehouseId).changes === 1;
  }

  function disableWarehouseDevice(deviceId) {
    requireWrite();
    return db.prepare(`UPDATE warehouse_devices SET disabled_at=?, token_digest=NULL
      WHERE device_id=? AND disabled_at IS NULL`).run(new Date().toISOString(), deviceId).changes === 1;
  }

  function initializeWarehouseBalances(warehouses) {
    requireWrite();
    const reader = warehouseDeviceReader(db);
    if (reader.hasWarehouseBalances() || reader.warehouseAllocationBlocked()) throw new Error('不能重复分仓。');
    migrateWarehouseBalances(db, { initialize: true });
    const insert = db.prepare('INSERT INTO warehouse_balances(warehouse_id,material_id,quantity) VALUES(?,?,?)');
    for (const warehouse of warehouses) {
      for (const row of warehouse.items) insert.run(warehouse.id, row.materialId, row.quantity);
    }
    db.prepare("INSERT INTO metadata(key,value) VALUES('warehouse_names',?)")
      .run(JSON.stringify(Object.fromEntries(warehouses.map(w => [w.id, w.name]))));
    validateWarehouseBackup(db);
  }

  return { ...warehouseDeviceReader(db), initializeWarehouseBalances, addWarehouseDevice, disableWarehouseDevice,
    updateWarehouseDetails(warehouseId, materialId, details) {
      requireWrite();
      if (details.storageLocation !== undefined) {
        db.prepare('UPDATE warehouse_balances SET storage_location=? WHERE warehouse_id=? AND material_id=?')
          .run(details.storageLocation, warehouseId, materialId);
      }
      if (details.materialNote !== undefined) {
        db.prepare('UPDATE materials SET material_note=? WHERE id=?').run(details.materialNote, materialId);
      }
    },
    readBalanceForUpdate, writeWarehouseMovement, readWarehouseConflictBalances, transferWarehouseStock };
}

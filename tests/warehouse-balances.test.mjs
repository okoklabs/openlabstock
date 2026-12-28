import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openStorage, validateBackupDatabase } from '../storage.mjs';
import { makeStore } from './contracts/warehouse-store.mjs';
import { migrateWarehouseBalances } from '../src/storage/warehouse-balances.mjs';
import { allocationCatalog, planWarehouseAllocation } from '../src/server/warehouse-allocation.mjs';
import { createSqliteMutations, quantityRepository } from '../src/server/sqlite-mutations.mjs';
import { executeWarehouseQuantityRegistration, executeQuantityRegistration } from '../packages/core/src/application/inventory/quantity-registration.mjs';
import { createWarehousePull, getScopedWarehouseBaseline, queueWarehouseRegistration, readWarehousePairingCode,
  checkWarehouseConnection, listWarehouseDevices, disableWarehouseDevice, pairWarehouseDevice,
  receiveScopedWarehouseOperation, uploadWarehouseHead } from '../src/server/warehouse-sync.mjs';

const item = randomUUID();
const owner = randomUUID();

test('initial allocation requires an explicit location even for zero stock, distinct names and exact totals', () => {
  const inventory = [
    { id: 'm', name: '缓冲液', unit: '升', quantity: 0.3, trackingMode: 'quantity', active: true },
    { id: 'n', name: '滤膜', unit: '盒', quantity: 0, trackingMode: 'quantity', active: true },
  ];
  const view = { hasWarehouseBalances: () => false, warehouseAllocationBlocked: () => false, readMaterials: () => inventory };
  const a = { id: 'a', name: '试剂仓', items: [{ materialId: 'm', quantity: 0.1 }] };
  const b = { id: 'b', name: '备用仓', items: [{ materialId: 'm', quantity: 0.2 }] };
  assert.throws(() => planWarehouseAllocation(view, [a, b]), /滤膜/);
  b.items.push({ materialId: 'n', quantity: 0 });
  const plan = planWarehouseAllocation(view, [a, b]);
  assert.equal(plan.materialCount, 2);
  assert.throws(() => planWarehouseAllocation(view, [a, { ...b, name: ' 试剂仓 ' }]), /不重复/);
  assert.throws(() => planWarehouseAllocation(view, [a, { ...b, id: 'a' }]), /不同的仓库编号/);
  assert.throws(() => planWarehouseAllocation(view, [{ ...a, items: [...a.items, ...a.items] }, b]), /重复分配/);
  assert.throws(() => allocationCatalog({ ...view, warehouseAllocationBlocked: () => true }), /盘点/);
  inventory[0].unit = '毫升';
  assert.notEqual(planWarehouseAllocation(view, [a, b]).digest, plan.digest);
  inventory[0].trackingMode = 'unit';
  assert.throws(() => allocationCatalog(view), /按数量/);
});

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ols-balances-'));
  const seed = makeStore(false);
  seed.users[0].id = owner;
  seed.groups[0].id = randomUUID();
  for (const user of seed.users) user.groupId = seed.groups[0].id;
  seed.users[1].id = randomUUID();
  seed.materials.push({ id: item, name: 'Filters', category: 'Test', quantity: 11, safetyStock: 0,
    unit: 'box', spec: '', active: true, trackingMode: 'quantity', updatedAt: new Date().toISOString() });
  const open = (warehouseBalancePilot = false) => openStorage({ dataDir, warehouseBalancePilot, busyTimeoutMs: 100,
    createDefaultStore: () => seed, normalizeStore: s => s });
  const handles = [];
  t.after(async () => {
    for (const handle of handles) handle.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const first = await open();
  handles.push(first);
  const db = new DatabaseSync(first.databasePath);
  handles.push(db);
  assert.throws(() => migrateWarehouseBalances(db), /transaction/);
  db.exec('BEGIN IMMEDIATE');
  assert.throws(() => migrateWarehouseBalances(db), /缺少分仓接收端配置/);
  migrateWarehouseBalances(db, { initialize: true });
  db.exec('ROLLBACK');
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='warehouse_balances'").get(), undefined);
  db.exec('BEGIN IMMEDIATE');
  migrateWarehouseBalances(db, { initialize: true });
  db.prepare("INSERT INTO warehouse_balances(warehouse_id,material_id,quantity) VALUES ('a',?,1),('b',?,10)").run(item, item);
  migrateWarehouseBalances(db);
  db.exec('COMMIT');
  const second = await open(true);
  handles.push(second);
  const register = (repository, warehouseId, quantity, id) => executeWarehouseQuantityRegistration({
    repository, warehouseId, input: { materialId: item, quantity, type: 'out' },
    user: seed.users[1], now: new Date(), createId: () => id,
  });
  const write = createSqliteMutations(() => second).withStorageMutation;
  const snapshot = () => ({
    total: first.readView.readMaterial(item).quantity,
    balances: db.prepare('SELECT quantity FROM warehouse_balances ORDER BY warehouse_id').all().map(row => row.quantity),
    movements: db.prepare('SELECT warehouse_id FROM warehouse_movements ORDER BY transaction_id').all().map(row => row.warehouse_id),
    count: db.prepare('SELECT COUNT(*) AS n FROM transactions').get().n,
  });
  return { first, write, register, snapshot, db, seed, handles, dataDir };
}

test('transfer ledger failure rolls back both warehouses; v2 upgrades preserve totals and do not create consumption', async t => {
  const { db, write, seed, snapshot, dataDir, handles } = await fixture(t);
  const before = snapshot();
  db.exec("DROP TABLE warehouse_transfers; UPDATE metadata SET value='2' WHERE key='warehouse_balance_schema'");
  const upgraded = await openStorage({ dataDir, warehouseBalancePilot: true, createDefaultStore: assert.fail, normalizeStore: assert.fail });
  handles.push(upgraded);
  const command = { id: randomUUID(), materialId: item, fromId: 'b', toId: 'a', quantity: 0.4 };
  const transfer = () => write(view => view.transferWarehouseStock(command, seed.users[0], seed.groups[0]));
  db.exec("CREATE TRIGGER fail_transfer BEFORE INSERT ON warehouse_transfers BEGIN SELECT RAISE(ABORT,'rollback transfer'); END");
  await assert.rejects(transfer(), /rollback transfer/);
  assert.deepEqual(snapshot(), before);
  db.exec('DROP TRIGGER fail_transfer');
  const receipt = await transfer();
  assert.equal(receipt.transfer.sourceType, 'warehouse_transfer');
  assert.deepEqual(snapshot(), { ...before, balances: [1.4,9.6] });
  assert.deepEqual(upgraded.readView.findTransfer(command.id), receipt.transfer);
  db.exec('DROP TABLE warehouse_transfers');
  await assert.rejects(openStorage({ dataDir, warehouseBalancePilot: true }), /分仓备份缺少/);
});

test('two SQLite writers cannot both take the last item; a different warehouse still has its own stock', async t => {
  const { first, write, register, snapshot } = await fixture(t);
  assert.throws(() => first.writeView.readBalanceForUpdate('a', item), /active write transaction/);
  first.beginWrite();
  assert.ok((await register(first.writeView, 'a', 1, 'one')).ok);
  await assert.rejects(write(view => register(view, 'a', 1, 'two')), /locked/);
  first.commitWrite();
  assert.equal((await write(view => register(view, 'a', 1, 'two'))).ok, false);
  assert.ok((await write(view => register(view, 'b', 2, 'three'))).ok);
  assert.deepEqual(snapshot(), { total: 8, balances: [0, 8], movements: ['a', 'b'], count: 2 });
});

test('warehouse, aggregate and history roll back together on duplicate transaction or failed attribution', async t => {
  const { db, write, register, snapshot } = await fixture(t);
  assert.ok((await write(view => register(view, 'b', 2, 'same'))).ok);
  const before = snapshot();
  await assert.rejects(write(view => register(view, 'a', 1, 'same')), /UNIQUE/);
  assert.deepEqual(snapshot(), before);
  db.exec("CREATE TRIGGER fail_link BEFORE INSERT ON warehouse_movements BEGIN SELECT RAISE(ABORT, 'link failed'); END");
  await assert.rejects(write(view => register(view, 'a', 1, 'next')), /link failed/);
  assert.deepEqual(snapshot(), before);
  db.prepare('UPDATE materials SET quantity=100 WHERE id=?').run(item);
  await assert.rejects(write(view => register(view, 'a', 1, 'next')), /inconsistent/);
  assert.deepEqual(snapshot(), { ...before, total: 100 });
});

const receiver = (write, warehouseId, actorId = owner) => write(view =>
  readWarehousePairingCode(pairWarehouseDevice(view, actorId, { warehouseId, name: 'Desk ' + warehouseId }, 'https://example.org')));

const scheduledBackup = (dataDir, backupDir) => promisify(execFile)(process.execPath, ['scripts/backup.mjs'], {
  env: { ...process.env, DATA_DIR: dataDir, BACKUP_DIR: backupDir }, windowsHide: true,
});

test('only the owner can pair and replace one active terminal per warehouse; disabling invalidates cached pulls', async t => {
  const { first, seed, db, write } = await fixture(t);
  const other = seed.users[1].id;
  db.prepare("UPDATE users SET role='admin' WHERE id=?").run(other);
  await assert.rejects(receiver(write, 'a', other), { statusCode: 403 });
  await assert.rejects(receiver(write, 'unknown'), { statusCode: 409 });
  const site = await receiver(write, 'a');
  await assert.rejects(receiver(write, 'a'), { statusCode: 409 });
  assert.throws(() => listWarehouseDevices(first.readView, other), { statusCode: 403 });
  const [record] = listWarehouseDevices(first.readView, owner);
  assert.deepEqual(Object.keys(record).sort(), ['createdAt', 'deviceId', 'disabledAt', 'name', 'warehouseId']);
  assert.equal(record.name, 'Desk a');
  const query = new URLSearchParams({ warehouseId: 'a', deviceId: site.deviceId });
  const pull = () => getScopedWarehouseBaseline(first.readView, 'Bearer ' + site.token, query);
  query.set('revision', pull().revision);
  assert.equal(pull().baseline, null);
  await assert.rejects(write(view => disableWarehouseDevice(view, other, site.deviceId)), { statusCode: 403 });
  const [disabled] = await write(view => disableWarehouseDevice(view, owner, site.deviceId));
  assert.ok(disabled.disabledAt);
  assert.equal(db.prepare('SELECT token_digest FROM warehouse_devices').get().token_digest, null);
  assert.throws(pull, { statusCode: 401 });
  const next = await receiver(write, 'a');
  assert.notEqual(next.deviceId, site.deviceId);
  assert.throws(pull, { statusCode: 401 });
  await assert.rejects(write(view => receiveScopedWarehouseOperation(view, 'Bearer ' + site.token, { deviceId: site.deviceId })), { statusCode: 401 });
  assert.equal(listWarehouseDevices(first.readView, owner).length, 2);
});

test('upgrading an existing balance pilot creates no implicit device and preserves quantities', async t => {
  const { db, dataDir, handles, snapshot } = await fixture(t);
  const before = snapshot();
  db.exec("DROP TABLE warehouse_transfers; DROP TABLE warehouse_devices; UPDATE metadata SET value='1' WHERE key='warehouse_balance_schema'");
  const upgraded = await openStorage({ dataDir, warehouseBalancePilot: true, createDefaultStore: assert.fail, normalizeStore: assert.fail });
  handles.push(upgraded);
  assert.deepEqual(listWarehouseDevices(upgraded.readView, owner), []);
  assert.deepEqual(snapshot(), before);
  db.exec('DROP TABLE warehouse_devices');
  await assert.rejects(openStorage({ dataDir, warehouseBalancePilot: true }), /分仓备份缺少/);
});

test('offline restore preserves both warehouse balances and the receipt for a disconnected terminal', async t => {
  const { dataDir, seed, write, handles } = await fixture(t);
  const site = await receiver(write, 'b');
  const user = seed.users[1];
  const operation = { warehouseId: site.warehouseId, deviceId: site.deviceId, operationId: randomUUID(),
    memberId: user.id, groupId: user.groupId, occurredAt: new Date().toISOString(),
    registration: { kind: 'quantity', id: item, input: { type: 'out', quantity: 2, counterparty: 'Lab' } } };
  const submit = view => receiveScopedWarehouseOperation(view, 'Bearer ' + site.token, operation);
  const receipt = await write(submit);
  assert.equal(receipt.state, 'applied');
  const transferCommand = { id: randomUUID(), materialId: item, fromId: 'a', toId: 'b', quantity: 0.2 };
  const transfer = view => view.transferWarehouseStock(transferCommand, seed.users[0], seed.groups[0]);
  const original = await write(transfer);
  const backups = join(dataDir, 'snapshots');
  await scheduledBackup(dataDir, backups);
  const file = join(backups, (await readdir(backups)).find(name => name.endsWith('.sqlite')));
  assert.throws(() => validateBackupDatabase(file, { allowWarehouseBinding: false }), /分仓备份不能在线恢复/);
  assert.equal(validateBackupDatabase(file).warehouseRecovery, true);
  const restoredDir = join(dataDir, 'restored');
  await mkdir(restoredDir);
  const target = join(restoredDir, 'labstock.sqlite');
  await copyFile(file, target);
  assert.equal(validateBackupDatabase(target, { clearSessions: true }).transactions, 1);
  const settings = { dataDir: restoredDir, createDefaultStore: assert.fail, normalizeStore: assert.fail };
  await assert.rejects(openStorage(settings), /不能作为普通单机库存启动/);
  const restored = await openStorage({ ...settings, warehouseBalancePilot: true });
  handles.push(restored);
  const mutate = createSqliteMutations(() => restored).withStorageMutation;
  assert.deepEqual(await mutate(submit), receipt);
  assert.deepEqual(await mutate(transfer), { ...original, replay: true });
  assert.equal(restored.readView.readMaterial(item).quantity, 9);
  assert.equal(restored.readView.readStore().transactions.length, 1);
  await mutate(view => {
    assert.equal(view.readBalanceForUpdate('a', item).quantity, 0.8);
    assert.equal(view.readBalanceForUpdate('b', item).quantity, 8.2);
  });
  const damaged = new DatabaseSync(target);
  handles.push(damaged);
  damaged.exec('PRAGMA foreign_keys=OFF; DELETE FROM warehouse_sync_receipts');
  assert.throws(() => validateBackupDatabase(target), /无效的外键关系/);
  damaged.exec('PRAGMA foreign_keys=ON');
  const source = new DatabaseSync(file, { readOnly: true });
  const row = source.prepare('SELECT * FROM warehouse_sync_receipts').get();
  source.close();
  damaged.prepare('INSERT INTO warehouse_sync_receipts(device_id,operation_id,input_hash,result) VALUES(?,?,?,?)')
    .run(row.device_id, row.operation_id, row.input_hash, row.result);
  damaged.exec("UPDATE warehouse_movements SET warehouse_id='a'");
  assert.throws(() => validateBackupDatabase(target), /回执与流水归属不一致/);
  damaged.exec("UPDATE warehouse_movements SET warehouse_id='b'; DELETE FROM warehouse_movements");
  assert.throws(() => validateBackupDatabase(target), /回执与流水归属不一致/);
  assert.equal(validateBackupDatabase(file).transactions, 1);
});

test('a valid SQLite file with an incomplete warehouse ledger is never published as a backup', async t => {
  const { db, first, dataDir } = await fixture(t);
  db.exec("UPDATE warehouse_balances SET quantity=3 WHERE warehouse_id='a'");
  const backups = join(dataDir, 'snapshots');
  await assert.rejects(scheduledBackup(dataDir, backups), /分仓余额合计/);
  assert.deepEqual(await readdir(backups), []);
  assert.throws(() => validateBackupDatabase(first.databasePath), /分仓余额合计/);
  db.exec('DROP TABLE warehouse_movements; DROP TABLE warehouse_balances');
  assert.throws(() => validateBackupDatabase(first.databasePath), /分仓备份缺少/);
});

test('two offline SQLite queues reconnect over HTTP; a dropped reply and concurrent uploads do not double deduct', async t => {
  const { first, write, snapshot, seed, handles, dataDir, db, register } = await fixture(t);
  const sites = await Promise.all([receiver(write, 'a'), receiver(write, 'b')]);
  const terminals = [];
  for (const site of sites) {
    const local = makeStore(true);
    local.groups[0].name = '默认组';
    local.users[0].username = 'local-owner';
    const storage = await openStorage({ dataDir: join(dataDir, site.warehouseId), createDefaultStore: () => local, normalizeStore: s => s });
    handles.push(storage);
    const mutate = createSqliteMutations(() => storage).withStorageMutation;
    const config = { ...site, mode: 'terminal' };
    terminals.push({ storage, config, mutate });
  }
  assert.equal(snapshot().count, 0);
  let drop = true;
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET') {
        const query = new URL(req.url, 'http://127.0.0.1').searchParams;
        return res.end(JSON.stringify(getScopedWarehouseBaseline(first.readView, req.headers.authorization, query)));
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      const result = await write(view => receiveScopedWarehouseOperation(view, req.headers.authorization, input));
      if (drop && result.warehouseId === 'a') {
        drop = false;
        return res.destroy();
      }
      res.end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(error.statusCode ?? 500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  for (const { config, mutate, storage } of terminals) {
    config.destination = 'http://127.0.0.1:' + server.address().port + '/';
    const setup = await checkWarehouseConnection(config, { initialize: true });
    assert.equal(setup.inventoryUnitSync, false);
    await mutate(view => {
      assert.ok(view.warehouseSync.canInitialize());
      view.warehouseSync.initialize(setup.revision, setup.baseline, view.warehouseSync.ownerId());
      view.warehouseSync.saveCapabilities(setup);
    });
    assert.equal(storage.readView.readMaterial(item).quantity, config.warehouseId === 'a' ? 1 : 10);
    assert.equal(storage.readView.readActiveUser(owner).role, 'member');
    await assert.rejects(checkWarehouseConnection(config, { initialize: true, history: true }), { statusCode: 409 });
  }
  await new Promise(resolve => server.close(resolve));
  const registerOffline = async ({ config, mutate }) => mutate(async view => {
    const input = { type: 'out', quantity: config.warehouseId === 'a' ? 1 : 2, counterparty: 'Lab' };
    const user = view.readActiveUser(seed.users[1].id);
    const plan = await executeQuantityRegistration({ repository: quantityRepository(view, view.writeStore),
      user, input: { ...input, materialId: item }, now: new Date(), createId: randomUUID });
    assert.ok(plan.ok);
    queueWarehouseRegistration(view, config, user, { kind: 'quantity', id: item, input }, plan.transaction.occurredAt, plan.transaction.id);
  });
  await Promise.all(terminals.map(registerOffline));
  assert.equal(snapshot().count, 0);
  const upload = ({ storage, config, mutate }) => uploadWarehouseHead(storage.readView, config,
    (head, _, receipt) => mutate(view => view.warehouseSync.acknowledge(head.operationId, receipt)));
  assert.deepEqual(await Promise.all(terminals.map(upload)), ['unreachable', 'unreachable']);
  for (const { storage } of terminals) assert.equal(storage.readView.warehouseSync.head().state, 'pending');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  for (const { config } of terminals) config.destination = 'http://127.0.0.1:' + server.address().port + '/';
  assert.deepEqual(await Promise.all(terminals.map(upload)), ['unreachable', 'online']);
  const committed = snapshot();
  assert.deepEqual(committed.balances, [0, 8]);
  assert.equal(committed.total, 8);
  assert.equal(committed.count, 2);
  assert.equal(await upload(terminals[0]), 'online');
  assert.deepEqual(snapshot(), committed);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM warehouse_sync_receipts').get().n, 2);
  for (const { storage } of terminals) assert.ok(!storage.readView.warehouseSync.head());
  const pull = ({ storage, config, mutate }) => createWarehousePull(mutate)(storage.readView, config, () => true);
  const quantities = () => terminals.map(({ storage }) => storage.readView.readMaterial(item).quantity);
  assert.deepEqual(await Promise.all(terminals.map(pull)), ['online', 'online']);
  assert.deepEqual(quantities(), [0, 8]);
  assert.ok((await write(view => register(view, 'b', 3, randomUUID()))).ok);
  assert.deepEqual(await Promise.all(terminals.map(pull)), ['online', 'online']);
  assert.deepEqual(quantities(), [0, 5]);
  for (const { storage } of terminals) assert.equal(storage.readView.warehouseSync.inventoryUnitSync(), false);
  const switched = { ...sites[0], warehouseId: 'b' };
  const query = new URLSearchParams({ warehouseId: 'b', deviceId: switched.deviceId,
    afterOperation: terminals[0].storage.readView.warehouseSync.lastOperation() });
  assert.throws(() => getScopedWarehouseBaseline(first.readView, 'Bearer ' + switched.token, query), { statusCode: 403 });
});

test('a rejected batch rolls back earlier lines and reports only the original warehouse balance', async t => {
  const { write, seed, snapshot } = await fixture(t);
  const site = await receiver(write, 'a');
  const user = seed.users[1];
  const operation = { warehouseId: site.warehouseId, deviceId: site.deviceId, operationId: randomUUID(),
    memberId: user.id, groupId: user.groupId, occurredAt: new Date().toISOString(),
    batch: { requestId: randomUUID(), type: 'out', counterparty: 'Lab', lines: [
      { kind: 'material', id: item, quantity: 1 }, { kind: 'material', id: randomUUID(), quantity: 1 },
    ] } };
  const submit = () => write(view => receiveScopedWarehouseOperation(view, 'Bearer ' + site.token, operation));
  const before = snapshot();
  const rejected = await submit();
  assert.equal(rejected.state, 'conflict');
  assert.deepEqual(rejected.balances.map(row => ({ ...row })), [{ id: item, quantity: 1 }]);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(await submit(), JSON.parse(JSON.stringify(rejected)));
});

test('a conflict cannot follow the device to another warehouse; a reviewed reduction posts once at the original location', async t => {
  const { write, seed, snapshot } = await fixture(t);
  const site = await receiver(write, 'a');
  const user = seed.users[1];
  const operation = { warehouseId: site.warehouseId, deviceId: site.deviceId, operationId: randomUUID(),
    memberId: user.id, groupId: user.groupId, occurredAt: new Date().toISOString(),
    batch: { requestId: randomUUID(), type: 'out', counterparty: 'Lab', lines: [{ kind: 'material', id: item, quantity: 2 }] } };
  const submit = (binding, payload, header = 'Bearer ' + binding.token) =>
    write(view => receiveScopedWarehouseOperation(view, header, payload, Boolean(payload.review)));
  await assert.rejects(submit(site, operation, 'Bearer invalid'), { statusCode: 401 });
  await assert.rejects(submit(site, { ...operation, warehouseId: 'b' }), { statusCode: 403 });
  const conflict = await submit(site, operation);
  assert.equal(conflict.state, 'conflict');
  assert.equal(conflict.balances[0].quantity, 1);
  const moved = { ...site, warehouseId: 'b' };
  const reviewed = { ...operation, attempt: 1, review: { action: 'reduce', quantity: 1,
    reviewerId: randomUUID(), reviewerName: 'Reviewer', reviewedAt: new Date().toISOString(), note: 'Verified' } };
  await assert.rejects(submit(moved, { ...operation, warehouseId: 'b' }), { statusCode: 403 });
  await assert.rejects(submit(moved, { ...reviewed, warehouseId: 'b' }), { statusCode: 403 });
  assert.equal(snapshot().count, 0);
  const applied = await submit(site, reviewed);
  assert.equal(applied.state, 'applied');
  assert.deepEqual(await submit(site, reviewed), applied);
  assert.deepEqual(snapshot(), { total: 10, balances: [0, 10], movements: ['a'], count: 1 });
});

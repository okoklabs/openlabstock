import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { checkEquipment } from './contracts/equipment.mjs';
import { equipmentRequest } from '../src/server/equipment.mjs';
import { openStorage } from '../storage.mjs';

function makeStore() {
  const groupId = 'group-1';
  return {
    settings: {
      appName: 'OpenLabStock',
      labName: '测试实验室',
      brandIcon: '',
      alertPreferences: { showOutOfStock: true, showLowStock: true, showExpiry: true },
    },
    groups: [{ id: groupId, name: '默认组', isDefault: true }],
    tags: [],
    users: [{
      id: 'owner-1', username: 'owner', name: '系统所有者', note: '', role: 'admin', groupId,
      tagIds: [], active: true, salt: 'salt', passwordHash: 'hash', lastLoginAt: null,
    }],
    materials: [],
    transactions: [],
    inventoryStatuses: [],
    inventoryUnits: [],
    inventoryUnitBalances: [],
    inventoryEvents: [],
  };
}

function open(dataDir) {
  return openStorage({
    dataDir,
    createDefaultStore: makeStore,
    normalizeStore: (store) => store,
    busyTimeoutMs: 1000,
  });
}

test('storage rolls back failed writes and closes an active transaction safely', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-storage-lifecycle-'));
  try {
    const storage = await open(dataDir);
    assert.equal(storage.readView.readStoreSnapshot().store.users.length, 1);

    storage.beginWrite();
    storage.writeView.readStore();
    assert.throws(() => storage.writeView.writeStore({ operation: 'unsupported' }), /Unsupported write command/);
    storage.rollbackWrite();

    storage.beginWrite();
    storage.close();
    storage.close();

    const reopened = await open(dataDir);
    assert.equal(reopened.readView.readStoreSnapshot().store.users.length, 1);
    reopened.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('read snapshots expose one consistent, timestamped SQLite view', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-storage-snapshot-'));
  try {
    const storage = await open(dataDir);
    const first = storage.readView.readStoreSnapshot();
    assert.ok(first.exportedAt);
    assert.equal(first.store.users.length, 1);
    assert.equal(first.store.materials.length, 0);

    storage.beginWrite();
    const current = storage.writeView.readStore();
    current.materials.push({
      id: 'material-snapshot', name: '快照测试耗材', category: '测试', quantity: 2, safetyStock: 0,
      expiryWarningDays: 30, unit: '件', spec: '', trackingMode: 'quantity', active: true,
      positionCodeHelp: '', usageContextHelp: '', updatedAt: new Date().toISOString(),
    });
    storage.writeView.writeStore({ operation: 'syncStore', store: current });
    storage.commitWrite();

    const second = storage.readView.readStoreSnapshot();
    assert.ok(new Date(second.exportedAt).valueOf() >= new Date(first.exportedAt).valueOf());
    assert.equal(second.store.materials.some((material) => material.id === 'material-snapshot'), true);
    storage.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('deactivating a member from the current inventory snapshot preserves omitted history', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-inactive-'));
  const storage = await open(dataDir);
  t.after(async () => {
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  storage.beginWrite();
  const current = storage.writeView.readStore();
  current.users.push({ ...current.users[0], id: 'former', username: 'former', name: '原成员', role: 'member', isOwner: false });
  current.transactions.push({
    id: 'prior', type: 'out', materialId: 'test', materialName: '样品瓶', quantity: 1, unit: '盒',
    userId: 'former', userName: '原成员', groupId: 'group-1', groupName: '默认组',
    sourceType: 'manual', counterparty: '测试', note: '', occurredAt: '2026-01-01T12:00:00.000Z',
  });
  storage.writeView.writeStore({ operation: 'syncStore', store: current });
  storage.commitWrite();
  const original = storage.readView.readStoreSnapshot().store.transactions;
  assert.equal(original.length, 1);
  storage.beginWrite();
  const store = storage.writeView.readCurrentInventoryStore();
  assert.deepEqual(store.transactions, []);
  store.users.find(user => user.id === 'former').active = false;
  storage.writeView.writeStore({ operation: 'syncStore', store });
  storage.commitWrite();
  const after = storage.readView.readStoreSnapshot().store;
  assert.equal(after.users.find(user => user.id === 'former').active, false);
  assert.deepEqual(after.transactions, original);
});

test('record search keeps tied rows ordered across the page boundary, including a literal wildcard', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-search-'));
  const storage = await open(dataDir);
  t.after(async () => {
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  storage.beginWrite();
  const store = storage.writeView.readStore();
  store.transactions = ['a', 'd', 'b', 'c'].map(id => ({
    id, type: 'in', materialId: 'test', materialName: '样品瓶', quantity: 1, unit: '盒',
    userId: 'owner-1', userName: '系统所有者', groupId: 'group-1', groupName: '默认组',
    sourceType: 'manual', counterparty: '测试', note: id === 'd' ? '10x' : '10%', occurredAt: '2026-01-01T12:00:00.000Z',
  }));
  storage.writeView.writeStore({ operation: 'syncStore', store });
  storage.commitWrite();
  const page = (query, cursor) => storage.readView.queryRecordPage({ query, pageSize: 2, cursor });
  const ids = p => p.items.map(item => item.record.id);
  assert.deepEqual(ids(page('样品瓶')), ['d', 'c']);
  const first = page('10%');
  assert.deepEqual(ids(first), ['c', 'b']);
  assert.equal(first.total, 3);
  assert.ok(first.hasMore);
  const last = page('10%', first.nextCursor);
  assert.deepEqual(ids(last), ['a']);
  assert.equal(last.total, 3);
  assert.equal(last.hasMore, false);
  assert.deepEqual(page('无匹配'), { items: [], total: 0, hasMore: false, nextCursor: null });
});

test('a torn restore, orphaned journal or zero-byte database cannot silently start a new ledger', async t => {
  for (const file of ['.restore-rollback-test.sqlite', 'labstock.sqlite-wal', 'labstock.sqlite-shm', 'labstock.sqlite-journal', 'labstock.sqlite']) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-guard-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const marker = file === 'labstock.sqlite' ? '' : 'do not overwrite';
    await writeFile(path.join(dir, file), marker);
    await assert.rejects(open(dir), /主数据库缺失|主数据库为零字节/);
    assert.deepEqual(await readdir(dir), [file]);
    assert.equal(await readFile(path.join(dir, file), 'utf8'), marker);
  }
});

test('bootstrap keeps detail only for the latest rows and summarizes history at tied timestamps', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-bootstrap-'));
  const storage = await open(dataDir);
  t.after(async () => {
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  storage.beginWrite();
  const current = storage.writeView.readStore();
  current.transactions = ['a', 'c', 'b'].map((id) => ({
    id, type: 'in', materialId: 'test', materialName: '试剂', quantity: 1, unit: '盒',
    userId: 'owner-1', userName: '系统所有者', groupId: 'group-1', groupName: '默认组',
    sourceType: 'manual', counterparty: '测试', note: id, occurredAt: '2026-01-01T12:00:00.000Z',
  }));
  storage.writeView.writeStore({ operation: 'syncStore', store: current });
  storage.commitWrite();
  const { store, activity } = storage.readView.readBootstrapSnapshot(2, () => '', 'owner-1');
  assert.deepEqual(storage.readView.readBootstrapSnapshot(2, () => 'other', 'other').store.transactions, []);
  assert.deepEqual(store.transactions.map(({ note }) => note), ['c', 'b']);
  assert.equal(activity.transactionTotal, 3);
  assert.equal(storage.readView.readBootstrapSnapshot(2, () => 'other', 'other').activity.transactionTotal, 0);
  assert.equal('transactions' in activity, false);
  assert.equal(storage.readView.readStoreSnapshot().store.transactions.length, 3);
});

test('failed initialization closes its database before reporting the original error', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-storage-init-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(dataDir, 'store.json'), '{not-json');
    await assert.rejects(open(dataDir), /JSON|Unexpected token/);
    await rm(path.join(dataDir, 'store.json'));

    const storage = await open(dataDir);
    assert.equal(storage.readView.healthCheck().integrity, 'ok');
    storage.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('equipment upgrades v21, keeps its own history and cannot affect quantities', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(),'openlabstock-locator-'));
  t.after(() => rm(dataDir, { recursive:true, force:true }));
  const initial = await open(dataDir);
  initial.close();
  const db = new DatabaseSync(path.join(dataDir,'labstock.sqlite'));
  db.exec("DROP TABLE equipment_events; DROP TABLE equipment; UPDATE metadata SET value='21' WHERE key='schema_version'");
  db.close();
  const storage = await open(dataDir);
  try {
    const run = async (role, method, input) => {
      storage.beginWrite();
      const view = storage.writeView;
      try {
        const result = await equipmentRequest({ ...view.equipment,
          save: payload => view.writeStore({ operation:'equipment', payload }) },
        { role, id:role, name:role }, method,input);
        storage.commitWrite();
        return result;
      } catch (error) { storage.rollbackWrite(); throw error; }
    };
    const id = await checkEquipment(run);
    assert.equal(storage.readView.equipment.get(id).state,'active');
    assert.deepEqual(storage.readView.readStore().transactions,[]);
  } finally { storage.close(); }
});

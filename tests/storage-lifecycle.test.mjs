import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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

test('bootstrap keeps detail only for the latest rows and preserves slim history at tied timestamps', async (t) => {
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
  const { store, history } = storage.readView.readBootstrapSnapshot(2, () => '');
  assert.deepEqual(storage.readView.readBootstrapSnapshot(2, () => 'other').store.transactions, []);
  assert.deepEqual(store.transactions.map(({ note }) => note), ['c', 'b']);
  assert.equal(history.transactions.length, 3);
  assert.ok(history.transactions.every((row) => !('note' in row) && !('userName' in row)));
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

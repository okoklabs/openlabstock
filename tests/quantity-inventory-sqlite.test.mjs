import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openStorage } from '../storage.mjs';
import { executeQuantityRegistration } from '../packages/core/src/application/inventory/quantity-registration.mjs';
import { createSqliteMutations, quantityRepository } from '../src/server/sqlite-mutations.mjs';
import { quantityInventoryContract } from './contracts/quantity-inventory.mjs';

async function openFixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-quantity-contract-'));
  let storage;
  t.after(async () => {
    storage?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const groups = [
    { id: randomUUID(), name: '成员组', isDefault: true },
    { id: randomUUID(), name: '管理员组', isDefault: false },
  ];
  const users = [
    { id: randomUUID(), username: 'member', name: '登记成员', role: 'member', groupId: groups[0].id },
    { id: randomUUID(), username: 'admin', name: '系统所有者', role: 'admin', groupId: groups[1].id },
  ].map((user) => ({ ...user, active: true, note: '', tagIds: [], salt: 'test', passwordHash: 'test', lastLoginAt: null }));
  storage = await openStorage({
    dataDir,
    createDefaultStore: () => ({
      settings: { appName: 'OpenLabStock', labName: '测试实验室', brandIcon: '' },
      groups, users, tags: [], materials: [], transactions: [], inventoryStatuses: [], inventoryUnits: [], inventoryUnitBalances: [], inventoryEvents: [],
    }),
    normalizeStore: (store) => store,
    busyTimeoutMs: 1000,
  });

  const context = new AsyncLocalStorage();
  const { withStorageMutation } = createSqliteMutations(() => storage, context);
  return {
    actor: users[0],
    other: users[1],
    run(operation, afterCommit) {
      return withStorageMutation((view) => operation(quantityRepository(view, (command) => context.getStore().writeStore(command))), afterCommit);
    },
    read: {
      balance: (id) => storage.readView.readMaterial(id)?.quantity,
      transaction: (id) => storage.readView.readTransaction(id),
      transactionCount: () => storage.readView.readStoreSnapshot().store.transactions.length,
    },
    duplicateLedgerError: /UNIQUE constraint failed: transactions\.id/,
  };
}

quantityInventoryContract(test, openFixture);

test('SQLite resolves the current database after an earlier queued restore', async () => {
  const calls = [];
  const database = (name) => ({
    writeView: { name },
    beginWrite: () => calls.push(`begin:${name}`),
    commitWrite: () => calls.push(`commit:${name}`),
    rollbackWrite: () => calls.push(`rollback:${name}`),
  });
  let current = database('old');
  const { enqueueMutation, withStorageMutation } = createSqliteMutations(() => current);
  const restore = enqueueMutation(async () => {
    await Promise.resolve();
    current = database('new');
    calls.push('restored');
  });
  const write = withStorageMutation((view) => calls.push(`write:${view.name}`));
  await Promise.all([restore, write]);
  assert.deepEqual(calls, ['restored', 'begin:new', 'write:new', 'commit:new']);
});

test('SQLite keeps committed data and the original callback error, then processes the next write', async (t) => {
  const { run, actor, read } = await openFixture(t);
  const register = (repository) => executeQuantityRegistration({
    input: { type: 'in', materialName: '回调测试', quantity: 1 }, repository, user: actor, now: new Date(), createId: randomUUID,
  });
  const failure = new Error('after commit failed');
  await assert.rejects(run(register, () => { throw failure; }), (error) => error === failure);
  assert.equal(await read.transactionCount(), 1);
  const next = await run(register);
  assert.equal(await read.balance(next.material.id), 2);
  assert.equal(await read.transactionCount(), 2);
});

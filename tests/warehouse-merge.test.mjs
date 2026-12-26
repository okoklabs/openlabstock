import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { makeStore } from './contracts/warehouse-store.mjs';
import { openStorage } from '../storage.mjs';
import { createSqliteMutations, quantityRepository } from '../src/server/sqlite-mutations.mjs';
import { createPairingReview } from '../src/server/warehouse-sync.mjs';
import { commitReviewedMerge, recoverReviewedMerge, sendReviewedMerge } from '../src/server/warehouse-merge.mjs';
import { executeQuantityRegistration } from '../packages/core/src/application/inventory/quantity-registration.mjs';

async function instance(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ols-merge-'));
  const store = makeStore(false);
  store.groups[0].id = randomUUID();
  for (const user of store.users) Object.assign(user, { id: randomUUID(), groupId: store.groups[0].id });
  const [owner, member] = store.users;
  const open = () => openStorage({ dataDir, createDefaultStore: () => store, normalizeStore: value => value });
  let db = await open();
  t.after(async () => {
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const mutations = createSqliteMutations(() => db);
  const backupDir = path.join(dataDir, 'backups');
  async function backups() {
    return (await readdir(backupDir).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })).map(file => path.join(backupDir, file));
  }
  const register = (quantity, type = 'in', materialName = '吸头') => mutations.withStorageMutation(async view => {
    const result = await executeQuantityRegistration({
      input: { materialName, unit: '盒', quantity, type, counterparty: '测试', note: '原始备注' },
      repository: quantityRepository(view, view.writeStore), user: member, now: new Date(), createId: randomUUID,
    });
    assert.equal(result.ok, true, result.error);
    return result.transaction;
  });
  return { get db() { return db; }, get sync() { return db.readView.warehouseSync; },
    async restart() { db.close(); db = await open(); },
    register, owner, member, backups, backupDir, mutations, getStorage: () => db,
    state() { const { materials, transactions } = db.readView.readStoreSnapshot().store;
      return [materials[0].quantity, transactions.length]; },
  };
}

async function setup(t, recordedOnly = false) {
  const from = await instance(t), to = await instance(t);
  if (recordedOnly) for (const site of [from, to]) await site.register(7, 'in', '全部已登记');
  await to.register(7);
  await from.register(7);
  const first = await from.register(0.2);
  const second = await from.register(0.1, 'out');
  const review = createPairingReview();
  const scope = 'fixture-a';
  function fresh() {
    const { historyIndex: index, historyProof: proof } = to.sync.historyEvidence();
    return { sync: from.sync, baseline: to.sync.readBaseline('', '', true), index, proof, scope };
  }
  const preview = review.preview({ history: 'different', examples: [] }, 'owner', fresh());
  const { planId, examples } = preview.mapping;
  const actions = { planId, confirmed: examples.map(x => x.key),
    include: preview.ledger.examples.filter(x => x.quantity < 1).map(x => x.localIndex),
    recorded: preview.ledger.examples.filter(x => x.quantity === 7).map(x => x.localIndex) };
  const { estimateId } = review.estimate(actions, 'owner', from.sync);
  assert.ok(estimateId);
  function prepare(session = 'owner', history = fresh()) {
    return review.prepare({ planId, estimateId }, session, history);
  }
  const { batch, digest } = prepare();
  const grant = { digest, ownerId: to.owner.id, expires: Date.now() + 60000, scope };
  const commit = (options = {}, payload = batch) => commitReviewedMerge(payload, {
    getStorage: to.getStorage, mutations: to.mutations, authorize: () => grant, backupDir: to.backupDir, ...options,
  });
  const transmit = (options = {}) => sendReviewedMerge({
    review, selection: { planId, estimateId }, session: 'owner', confirmation: digest,
  }, { mutations: from.mutations, getStorage: from.getStorage, authorize: () => from.owner.id,
    backupDir: from.backupDir, readRemote: fresh, send: payload => commit({}, payload), ...options });
  return { from, to, first, second, fresh, prepare, batch, grant, commit, review, actions, transmit };
}

test('两个独立 SQLite 实例只追加确认过的流水，备份完整，重启重试只读回执', async t => {
  const { from, to, first, second, batch, grant, commit, transmit } = await setup(t);
  assert.deepEqual(to.state(), [7, 1]);
  const result = await transmit();
  assert.equal((await from.backups()).length, 1);
  assert.equal(result.count, 2);
  assert.equal(result.digest, grant.digest);
  assert.deepEqual(to.state(), [7.1, 3]);
  assert.deepEqual(from.state(), [7.1, 3]);
  assert.doesNotMatch(JSON.stringify(batch), /password|username|role|salt/);
  for (const original of [first, second]) {
    const stored = to.db.readView.readTransaction(original.id);
    assert.equal(stored.userId, to.member.id);
    assert.equal(stored.groupId, to.member.groupId);
    for (const key of ['groupName', 'userName', 'materialName', 'quantity', 'type', 'occurredAt', 'note', 'sourceType']) {
      assert.equal(stored[key], original[key]);
    }
  }
  const backup = new DatabaseSync((await to.backups())[0], { readOnly: true });
  try {
    assert.equal(backup.prepare('SELECT count(*) AS n FROM transactions').get().n, 1);
    assert.equal(backup.prepare('SELECT quantity FROM materials').get().quantity, 7);
  } finally { backup.close(); }
  await to.restart();
  assert.deepEqual(await commit(), result);
  assert.deepEqual(to.state(), [7.1, 3]);
  assert.equal((await to.backups()).length, 1);
  const audit = new DatabaseSync(to.db.databasePath, { readOnly: true });
  try {
    assert.equal(audit.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'warehouse.merge'").get().n, 1);
  } finally { audit.close(); }
});

test('某耗材所有流水均已登记时只接续旧码，不再计入库存', async t => {
  const { from, to, commit, batch } = await setup(t, true);
  const material = site => site.sync.readBaseline('', '', true).inventory.materials.find(item => item.name === '全部已登记');
  const oldId = material(from).id;
  const currentId = material(to).id;
  assert.equal(batch.transactions.some(row => row.materialId === currentId), false);
  assert.deepEqual(to.sync.materialLabels(), []);
  await commit();
  assert.equal(material(to).quantity, 7);
  assert.equal(new Map(to.sync.materialLabels()).get(oldId), currentId);
});

test('第二笔、回执或审计写入中断时整批回滚', async t => {
  const { to, grant, commit } = await setup(t);
  const write = to.db.writeView.writeStore;
  for (const interrupted of ['quantityTransaction', 'warehouseMergeReceipt', 'auditLog']) {
    let written = 0;
    to.db.writeView.writeStore = command => {
      if (command.operation === interrupted && written > 0) throw new Error('模拟写入中断');
      write(command);
      written++;
    };
    await assert.rejects(commit(), /模拟写入中断/);
    assert.ok(written >= 1);
    assert.deepEqual(to.state(), [7, 1]);
    assert.equal(to.sync.mergeReceipt(grant.digest), null);
    assert.deepEqual(to.sync.materialLabels(), []);
  }
  to.db.writeView.writeStore = write;
  const [a, b] = await Promise.all([commit(), commit()]);
  assert.deepEqual(a, b);
  assert.deepEqual(to.state(), [7.1, 3]);
});

test('原会话和最后一次完整试算才可生成清单；本机有新流水后必须重新核对', async t => {
  const { from, prepare, fresh, review, actions } = await setup(t);
  assert.throws(() => prepare('other'), { statusCode: 409 });
  assert.throws(() => prepare('owner', { ...fresh(), scope: 'other' }), { statusCode: 409 });
  await from.register(1);
  await from.register(1, 'out');
  assert.deepEqual(from.state(), [7.1, 5]);
  assert.throws(() => prepare(), { statusCode: 409 });
  assert.throws(() => review.estimate(actions, 'owner', from.sync), /本机库存/);
  assert.throws(() => prepare(), { statusCode: 409 });
});

test('服务器余额恢复原值也不能提交旧试算', async t => {
  const { to, prepare, commit } = await setup(t);
  await to.register(1, 'out');
  await to.register(1);
  assert.throws(() => prepare(), { statusCode: 409 });
  await assert.rejects(commit(), { statusCode: 409 });
  assert.deepEqual(to.state(), [7, 3]);
  assert.equal((await to.backups()).length, 0);
});

test('清单、所有者、设备或授权有效期不匹配时拒绝写入，备份失败不写入', async t => {
  const { to, grant, batch, commit } = await setup(t);
  for (const overrides of [{ ownerId: to.member.id }, { scope: 'other' }, { expires: Date.now() }, { digest: 'other' }]) {
    await assert.rejects(commit({ authorize: () => ({ ...grant, ...overrides }) }), { statusCode: 403 });
  }
  const changed = structuredClone(batch);
  changed.transactions[0].quantity = 100;
  await assert.rejects(commit({}, changed), { statusCode: 403 });
  changed.transactions[0].role = 'admin';
  await assert.rejects(commit({}, changed), { statusCode: 400 });
  await assert.rejects(commit({ backupDir: to.db.databasePath }), { statusCode: 503, message: /备份文件夹/ });
  assert.deepEqual(to.state(), [7, 1]);
  assert.equal((await to.backups()).length, 0);
  let checks = 0;
  await assert.rejects(commit({ authorize() { if (++checks > 1) grant.expires = 0; return grant; } }), { statusCode: 403 });
  assert.deepEqual(to.state(), [7, 1]);
  grant.expires = Date.now() + 60000;
  await commit();
  assert.deepEqual(to.state(), [7.1, 3]);
});

test('与业务无关的数据库写入不影响离线试算，重新试算或撤销选择废弃旧确认', async t => {
  const { from, actions, prepare, review, commit, to } = await setup(t);
  const version = from.sync.dataVersion();
  await from.mutations.withStorageMutation(view => view.updateUserLastLogin(from.owner.id, new Date().toISOString()));
  assert.notEqual(from.sync.dataVersion(), version);
  const result = review.estimate(actions, 'owner', from.sync);
  assert.ok(result.estimateId);
  assert.throws(() => prepare(), { statusCode: 409 });
  const pending = review.estimate({ ...actions, include: [] }, 'owner', from.sync);
  assert.equal(pending.estimateId, undefined);
  assert.equal(pending.pending, 2);
  assert.throws(() => review.prepare({ planId: actions.planId, estimateId: result.estimateId }, 'owner'), { statusCode: 409 });
  assert.deepEqual(to.state(), [7, 1]);
});

test('接收方可以在传输后独立校验清单', async t => {
  const { to, batch, commit } = await setup(t);
  const copy = JSON.parse(JSON.stringify(batch));
  copy.transactions.push(copy.transactions[0]);
  await assert.rejects(commit({}, copy), { statusCode: 400 });
  await commit();
  assert.deepEqual(to.state(), [7.1, 3]);
});

test('备份与提交间插队的服务器出库不会被旧试算覆盖', async t => {
  const { to, grant, commit } = await setup(t);
  const transfer = commit();
  const sale = to.register(1, 'out');
  await assert.rejects(transfer, { statusCode: 409 });
  await sale;
  assert.deepEqual(to.state(), [6, 2]);
  assert.equal(to.sync.mergeReceipt(grant.digest), null);
  assert.equal((await to.backups()).length, 1);
});

test('本机所有者和备份不可跳过，回执丢失后同一份清单不会重复写入', async t => {
  const { from, to, grant, transmit, commit } = await setup(t);
  await assert.rejects(transmit({ authorize: () => from.member.id }), { statusCode: 403 });
  await assert.rejects(transmit({ backupDir: from.db.databasePath }), { statusCode: 503, message: /备份文件夹/ });
  assert.deepEqual(to.state(), [7, 1]);
  assert.equal((await to.backups()).length, 0);
  await assert.rejects(transmit({ send: async input => {
    await commit({}, input);
    return null;
  } }), /合并回执/);
  assert.equal(to.sync.mergeReceipt(grant.digest).count, 2);
  await from.restart();
  await to.restart();
  const pending = from.sync.pendingMerge();
  assert.deepEqual(Object.keys(pending).sort(), ['count', 'digest', 'ownerId', 'scope']);
  assert.equal(pending.digest, grant.digest);
  await assert.rejects(transmit(), { statusCode: 409 });
  const recover = options => recoverReviewedMerge({ mutations: from.mutations, getStorage: from.getStorage,
    authorize: () => from.owner.id, scope: grant.scope, lookup: digest => to.sync.mergeReceipt(digest), ...options });
  await assert.rejects(recover({ scope: 'other' }), { statusCode: 403 });
  await assert.rejects(recover({ lookup: () => null }), { statusCode: 409 });
  await assert.rejects(recover({ lookup: () => ({ ...to.sync.mergeReceipt(grant.digest), count: 999 }) }), { statusCode: 409 });
  assert.deepEqual(from.sync.pendingMerge(), pending);
  assert.deepEqual(await recover(), to.sync.mergeReceipt(grant.digest));
  assert.equal(from.sync.pendingMerge(), null);
  assert.equal(await recover(), null);
  assert.deepEqual(to.state(), [7.1, 3]);
});

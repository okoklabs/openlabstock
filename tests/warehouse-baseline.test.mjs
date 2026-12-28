import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import fc from 'fast-check';
import { openStorage } from '../storage.mjs';
import { makeStore } from './contracts/warehouse-store.mjs';
import { diffBaseline, restoreBaseline } from '../packages/contracts/src/warehouse/baseline.mjs';
import { getWarehouseBaseline, serveWarehouseBaseline, commitWarehouseBaseline, createWarehousePull, pullWarehouseBaseline, warehouseBaselineEnvelope } from '../src/server/warehouse-sync.mjs';
import { createSqliteMutations } from '../src/server/sqlite-mutations.mjs';
import { createWarehouseScheduler } from '../src/server/warehouse-scheduler.mjs';

const pairing = () => ({ warehouseId: 'a', deviceId: 'desk' });
const sample = (quantity = 1) => ({
  groups: [{ id: 'group', name: 'A', is_default: 1 }],
  members: [{ id: 'student', name: 'A', group_id: 'group', active: 1 }],
  inventory: {
    materials: Array.from({ length: 1000 }, (_, id) => ({ id, name: 'material-' + id, quantity: id === 500 ? quantity : 1 })),
    inventory_units: [], inventory_statuses: [], inventory_unit_balances: [],
  },
});

test('changed ranges preserve ordering, deletions and composite balances without mutating the base', () => {
  const collection = fc.array(fc.record({ id: fc.nat(), quantity: fc.nat() }), { maxLength: 15 });
  const snapshot = fc.record({ groups: collection, members: collection, inventory: fc.record({
    materials: collection, inventory_statuses: collection, inventory_units: collection, inventory_unit_balances: collection,
  }) });
  fc.assert(fc.property(snapshot, snapshot, (base, next) => {
    const original = JSON.stringify(base);
    const changes = diffBaseline(base, next);
    assert.equal(JSON.stringify(restoreBaseline(base, JSON.parse(JSON.stringify(changes)))), JSON.stringify(next));
    assert.equal(JSON.stringify(base), original);
  }));
  const base = sample();
  const next = sample();
  next.inventory.materials.splice(500, 1);
  assert.deepEqual(diffBaseline(base, next), { materials: { start: 500, remove: 1, rows: [] } });
  for (const edit of [{ start: -1, remove: 1, rows: [] }, { start: 999, remove: 2, rows: [] },
    { start: 1.5, remove: 0, rows: [] }, { start: 0, remove: 0, rows: {} }]) {
    assert.equal(restoreBaseline(base, { materials: edit }), null);
  }
  assert.equal(restoreBaseline(base, { transactions: {} }), null);
});

test('sparse directory changes require negotiation, retain order and recover after a rejected update', async t => {
  const base = sample();
  base.members = Array.from({ length: 100 }, (_, i) => ({
    id: 'member-' + i, name: '成员' + i, group_id: 'group', active: 1, username: 'user' + i,
  }));
  const next = structuredClone(base);
  next.members[0].name = '新名字';
  next.members[99].active = 0;
  const sparse = diffBaseline(base, next, { sparseMembers: true });
  assert.deepEqual(sparse.members.byId, [next.members[0], next.members[99]]);
  assert.deepEqual(restoreBaseline(base, sparse), next);
  assert.equal(base.members[99].active, 1);
  const changed = next.members[0];
  for (const edit of [{ byId: [] }, { byId: [null] }, { byId: [changed, changed] },
    { byId: [{ ...changed, id: 'unknown' }] }, { byId: [changed], rows: [] }]) {
    assert.equal(restoreBaseline(base, { members: edit }), null);
  }
  const inserted = structuredClone(next);
  inserted.members.splice(5, 0, { ...changed, id: 'new', username: 'new' });
  assert.deepEqual(restoreBaseline(base, diffBaseline(base, inserted, { sparseMembers: true })), inserted);
  const legacy = pairing();
  const { revision: old } = warehouseBaselineEnvelope(legacy, new URLSearchParams(), '', base);
  const query = new URLSearchParams({ revision: old, delta: '1' });
  assert.deepEqual(warehouseBaselineEnvelope(legacy, query, '', next).delta.changes.members.rows, next.members);

  const server = pairing();
  const client = { ...pairing(), destination: 'http://127.0.0.1/' };
  let revision = '', incoming = base, sent;
  const view = { warehouseSync: {
    lastOperation: () => '', baselineRevision: () => revision, needsMemberDirectoryRefresh: () => false,
  } };
  t.mock.method(globalThis, 'fetch', async url => {
    sent = structuredClone(warehouseBaselineEnvelope(server, url.searchParams, '', incoming));
    if (sent.delta) sent.delta.changes.members.byId[0].name = '不匹配';
    return Response.json(sent);
  });
  const apply = update => {
    assert.deepEqual(update.baseline, incoming);
    revision = update.revision;
    return true;
  };
  assert.equal(await pullWarehouseBaseline(view, client, apply), 'online');
  incoming = next;
  assert.equal(await pullWarehouseBaseline(view, client, assert.fail), 'attention');
  assert.equal(sent.delta.changes.members.byId.length, 2);
  assert.equal(revision, old);
  assert.equal(await pullWarehouseBaseline(view, client, apply), 'online');
  assert.deepEqual(sent.baseline, next);
});

test('negotiation excludes initialization and falls back after restart, missed responses or large changes', (t) => {
  const server = pairing();
  const full = warehouseBaselineEnvelope(server, new URLSearchParams(), '', sample());
  assert.equal(full.reviewVersion, 1);
  const query = new URLSearchParams({ revision: full.revision, delta: '1', reviewVersion: '2' });
  assert.equal(warehouseBaselineEnvelope(server, query, '', sample()).reviewVersion, 2);
  const setup = sample();
  setup.members[0].username = 'only-at-setup';
  const init = new URLSearchParams(query);
  init.set('initialize', '1');
  assert.deepEqual(warehouseBaselineEnvelope(server, init, '', setup).baseline, setup);
  assert.equal(warehouseBaselineEnvelope(server, query, '', sample()).baseline, null);
  const next = sample(2);
  const update = warehouseBaselineEnvelope(server, query, '', next);
  assert.deepEqual(Object.keys(update.delta.changes), ['materials']);
  assert.equal(update.delta.baseRevision, full.revision);
  assert.equal(JSON.stringify(update).includes('only-at-setup'), false);
  const bytes = (data) => Buffer.byteLength(JSON.stringify(data));
  t.diagnostic('1000 materials, JSON bytes: full=' + bytes(full) + ', delta=' + bytes(update));
  assert.ok(bytes(update) < bytes(full) / 20);
  assert.deepEqual(warehouseBaselineEnvelope(pairing(), query, '', next).baseline, next);
  assert.deepEqual(warehouseBaselineEnvelope(server, query, '', next).baseline, next);
  const changed = sample();
  changed.inventory.materials.reverse();
  query.set('revision', update.revision);
  for (const row of changed.inventory.materials) row.quantity = 3;
  changed.members[0].name = 'new';
  changed.groups[0].name = 'new';
  assert.deepEqual(warehouseBaselineEnvelope(server, query, '', changed).baseline, changed);
  assert.deepEqual(warehouseBaselineEnvelope(server, new URLSearchParams({ revision: update.revision }), '', sample()).baseline, sample());
});

test('terminal validates changes before committing and recovers from a bad patch with a full pull', async (t) => {
  const server = pairing();
  let client = { ...pairing(), destination: 'http://127.0.0.1/' };
  let revision = '';
  let quantity = 1;
  let mutate;
  let payload;
  let negotiated;
  const view = { warehouseSync: { lastOperation: () => '', baselineRevision: () => revision, needsMemberDirectoryRefresh: () => false } };
  t.mock.method(globalThis, 'fetch', async (url) => {
    negotiated = url.searchParams.get('delta');
    payload = structuredClone(warehouseBaselineEnvelope(server, url.searchParams, '', sample(quantity)));
    mutate?.(payload);
    return Response.json(payload);
  });
  const pull = async () => {
    let committed = false;
    assert.equal(await pullWarehouseBaseline(view, client, ({ afterOperation: cursor, revision: target, baseline: rows, expectedRevision: expected }) => {
      assert.equal(expected, revision);
      assert.equal(cursor, '');
      assert.deepEqual(rows, target === revision ? null : sample(quantity));
      revision = target;
      committed = true;
      return true;
    }), 'online');
    assert.ok(committed);
  };
  await pull();
  assert.equal(negotiated, null);
  await pull();
  assert.equal(payload.baseline, null);
  quantity++;
  await pull();
  assert.ok(payload.delta);
  for (const damage of [
    (data) => { data.delta.baseRevision = 'unknown'; },
    (data) => { data.delta.changes.materials.rows[0].quantity++; },
    (data) => { data.delta.version++; },
    (data) => { data.baseline = null; },
    (data) => { data.delta.changes.materials.remove = -1; },
  ]) {
    quantity++;
    mutate = damage;
    assert.equal(await pullWarehouseBaseline(view, client, assert.fail), 'attention');
    assert.equal(negotiated, '1');
    assert.ok(payload.delta);
    mutate = undefined;
    await pull();
    assert.equal(negotiated, null);
    assert.ok(payload.baseline);
  }
  for (const field of ['warehouseId', 'deviceId', 'afterOperation']) {
    mutate = (data) => { data[field] = 'other'; };
    assert.equal(await pullWarehouseBaseline(view, client, assert.fail), 'attention');
  }
  mutate = undefined;
  client = { ...client };
  quantity++;
  await pull();
  assert.equal(negotiated, null);
  assert.ok(payload.baseline);
});

test('a previously paired terminal refreshes the directory and scope at the same revision', async (t) => {
  const server = pairing();
  const config = { ...pairing(), destination: 'http://127.0.0.1/' };
  const full = warehouseBaselineEnvelope(server, new URLSearchParams(), '', sample());
  let needsRefresh = true;
  let inventoryUnitSync = false;
  let query;
  const view = { warehouseSync: {
    lastOperation: () => '', baselineRevision: () => full.revision, needsMemberDirectoryRefresh: () => needsRefresh,
  } };
  t.mock.method(globalThis, 'fetch', async (url) => {
    query = url.searchParams;
    return Response.json(warehouseBaselineEnvelope(server, query, '', sample(), { inventoryUnitSync }));
  });
  assert.equal(await pullWarehouseBaseline(view, config, ({ revision, baseline, expectedRevision, inventoryUnitSync: scope }) => {
    assert.equal(expectedRevision, full.revision);
    assert.equal(revision, expectedRevision);
    assert.deepEqual(baseline, sample());
    assert.equal(scope, false);
    needsRefresh = false;
    return true;
  }), 'online');
  assert.equal(query.has('revision'), false);
  assert.equal(query.has('initialize'), false);
  inventoryUnitSync = true;
  assert.equal(await pullWarehouseBaseline(view, config, ({ baseline, inventoryUnitSync: scope }) => {
    assert.equal(baseline, null);
    assert.equal(scope, true);
    return true;
  }), 'online');
  assert.equal(query.get('revision'), full.revision);
});

for (const changed of [false, true]) test(`reconnect supersedes a queued pull (changed: ${changed})`, async (t) => {
  const config = { ...pairing(), mode: 'terminal', destination: 'http://127.0.0.1/' };
  const initial = warehouseBaselineEnvelope(pairing(), new URLSearchParams(), '', sample());
  const view = { warehouseSync: {
    head: () => null, lastOperation: () => '', baselineRevision: () => initial.revision,
    needsMemberDirectoryRefresh: () => false,
  } };
  const writes = [];
  const write = { warehouseSync: {
    applyBaseline: (update) => { writes.push(update.revision); return true; },
    saveBadgeDirectory: directory => writes.push(directory),
    saveCapabilities: ({ reviewVersion, inventoryUnitSync }) => writes.push(reviewVersion, inventoryUnitSync),
    markSyncSuccess: () => writes.push('success'),
  } };
  const queued = Promise.withResolvers();
  const release = Promise.withResolvers();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const current = ++requests > 1;
    const query = url.searchParams;
    if (!current) query.delete('reviewVersion');
    const data = sample(changed && !current ? 2 : 1);
    return Response.json(warehouseBaselineEnvelope(pairing(), query, '', data, { inventoryUnitSync: current }));
  });
  const worker = createWarehouseScheduler({ pull: createWarehousePull(async (task) => {
    queued.resolve();
    await release.promise;
    return task(write);
  }) });
  const first = worker.tick(view, config);
  await Promise.race([queued.promise, first.then(() => { throw new Error('pull ended before reaching the writer'); })]);
  worker.resume();
  release.resolve();
  await first;
  assert.deepEqual(writes, []);
  assert.equal(worker.snapshot().connection, 'checking');
  await worker.tick(view, config);
  assert.deepEqual(writes, [initial.revision, {}, 2, true, 'success']);
  assert.equal(worker.snapshot().connection, 'online');
});

test('a duplicate member or a raw badge in the directory cannot authorize the terminal', async t => {
  const config = { ...pairing(), mode: 'terminal', destination: 'http://127.0.0.1/' };
  const base = warehouseBaselineEnvelope(pairing(), new URLSearchParams(), '', sample());
  const view = { warehouseSync: {
    lastOperation: () => '', baselineRevision: () => '', needsMemberDirectoryRefresh: () => true,
  } };
  const member = '0c98a059-e5bd-4831-bd70-e0c75a602e56';
  let directory;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...base, memberBadges: directory }));
  for (directory of [null, [], { ['OLS2' + 'A'.repeat(32)]: member }, { ['a'.repeat(64)]: member, ['b'.repeat(64)]: member }]) {
    assert.equal(await pullWarehouseBaseline(view, config, () => assert.fail('invalid badge directory was applied')), 'attention');
  }
});

test('inventory-unit support is explicit even when the snapshot has not changed', async (t) => {
  const server = pairing();
  const config = { ...pairing(), destination: 'http://127.0.0.1/' };
  const initial = warehouseBaselineEnvelope(server, new URLSearchParams(), '', sample());
  const view = { warehouseSync: {
    lastOperation: () => '', baselineRevision: () => initial.revision, needsMemberDirectoryRefresh: () => false,
  } };
  let declared;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const payload = warehouseBaselineEnvelope(server, url.searchParams, '', sample(), { inventoryUnitSync: declared });
    assert.equal(payload.revision, initial.revision);
    assert.equal(payload.baseline, null);
    assert.equal(payload.inventoryUnitSync, declared);
    assert.equal(payload.mixedBatchSync, true);
    if (declared === undefined) delete payload.mixedBatchSync;
    return Response.json(payload);
  });
  for (declared of [false, true, undefined]) {
    let applied = false;
    assert.equal(await pullWarehouseBaseline(view, config, ({ inventoryUnitSync, mixedBatchSync }) => {
      assert.equal(inventoryUnitSync, declared ?? null);
      assert.equal(mixedBatchSync, declared !== undefined);
      applied = true;
      return true;
    }), 'online');
    assert.equal(applied, true);
  }
});

test('a blocked terminal applies member revocation without overwriting stock, then reconciles after review', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ols-directory-pending-'));
  const storage = await openStorage({ dataDir, createDefaultStore: () => makeStore(false), normalizeStore: s => s });
  const db = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'));
  t.after(async () => {
    db.close();
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { withStorageMutation } = createSqliteMutations(() => storage);
  const server = pairing();
  const client = { ...server, destination: 'http://127.0.0.1/' };
  db.exec(`INSERT INTO materials(id,name,category,quantity,safety_stock,unit,updated_at)
    VALUES ('m','Item','Test',7,0,'pcs','2026-01-01T00:00:00.000Z');
    INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ('active','member-1',9999999999)`);
  const view = storage.readView;
  const remote = view.warehouseSync.readBaseline('desk', '', true);
  const quantity = () => db.prepare("SELECT quantity FROM materials WHERE id='m'").get().quantity;
  t.mock.method(globalThis, 'fetch', async url => Response.json(warehouseBaselineEnvelope(server,
    url.searchParams, url.searchParams.get('afterOperation'), structuredClone(remote))));
  const run = createWarehousePull(withStorageMutation);
  const pull = () => run(view, client, () => true);
  assert.equal(await pull(), 'online');
  const op = crypto.randomUUID();
  await withStorageMutation(({ warehouseSync: sync }) => {
    sync.enqueue({ operationId: op }, []);
    sync.acknowledge(op, { state: 'conflict' });
  });
  const head = view.warehouseSync.head();
  const lastSuccess = view.warehouseSync.lastSyncAt();
  remote.members.find(member => member.id === 'member-1').active = 0;
  remote.inventory.materials[0].quantity = 2;
  assert.equal(await pull(), 'online');
  assert.equal(db.prepare("SELECT active FROM users WHERE id='member-1'").get().active, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
  assert.equal(quantity(), 7);
  assert.deepEqual(view.warehouseSync.head(), head);
  assert.equal(view.warehouseSync.lastSyncAt(), lastSuccess);
  assert.ok(view.warehouseSync.directoryRevision());
  assert.equal(await pull(), 'online');
  await withStorageMutation(({ warehouseSync: sync }) => {
    sync.retryConflict(op);
    sync.acknowledge(op, { state: 'applied' });
  });
  assert.equal(await pull(), 'online');
  assert.equal(quantity(), 2);
  assert.equal(view.warehouseSync.directoryRevision(), '');
});

test('restoring the terminal database alone cannot revive an old badge after revocation', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ols-terminal-badges-'));
  const storage = await openStorage({ dataDir, createDefaultStore: () => makeStore(false), normalizeStore: s => s });
  const db = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'));
  t.after(async () => {
    db.close();
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { withStorageMutation } = createSqliteMutations(() => storage);
  const save = directory => withStorageMutation(write => write.warehouseSync.saveBadgeDirectory(directory));
  const restart = () => withStorageMutation(write => write.warehouseSync.checkBadgeDirectory());
  const marker = path.join(dataDir, 'warehouse-badges.sha256');
  const hash = 'a'.repeat(64);
  const owner = () => storage.readView.warehouseSync.badgeMember(hash);
  const directory = { [hash]: 'member-1' };
  await save(directory);
  await restart();
  assert.equal(owner(), 'member-1');
  const stamp = await readFile(marker, 'utf8');
  assert.match(stamp, /^[a-f0-9]{64}$/);
  assert.notEqual(stamp, hash);
  await save({});
  db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify(directory), 'warehouse_badge_directory');
  await restart();
  assert.equal(owner(), undefined);
  await save(directory);
  await rm(marker);
  await restart();
  assert.equal(owner(), undefined);
  await save(directory);
  await restart();
  assert.equal(owner(), 'member-1');
});

test('receiver restart uses a matching checkpoint only, falling back on missing or corrupt data', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ols-checkpoint-'));
  const storage = await openStorage({ dataDir, createDefaultStore: () => makeStore(false), normalizeStore: s => s });
  const db = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'));
  t.after(async () => {
    db.close();
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { withStorageMutation } = createSqliteMutations(() => storage);
  const poll = (revision = '') => serveWarehouseBaseline(storage.readView, pairing(),
    new URLSearchParams({ ...pairing(), accounts: '1', delta: '1', revision }), withStorageMutation);
  const first = await poll();
  assert.ok(first.baseline);
  const saved = storage.readView.warehouseSync.checkpoint();
  assert.doesNotMatch(saved, /password|salt|token|sessions|role/);
  db.exec("UPDATE users SET name='Updated' WHERE id='member-1'");
  const next = await poll(first.revision);
  assert.equal(next.delta.changes.members.rows[0].name, 'Updated');
  for (const invalid of [saved, 'corrupt', '']) {
    await withStorageMutation(write => write.warehouseSync.saveCheckpoint(invalid));
    db.exec("UPDATE users SET name=name||'2' WHERE id='member-1'");
    assert.ok((await poll(next.revision)).baseline);
  }
});

test('idle receiver skips unchanged inventory reads but respects commits, receipt cursors and initialization', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-poll-'));
  const open = () => openStorage({ dataDir, createDefaultStore: () => makeStore(false), normalizeStore: s => s });
  let storage = await open();
  const writer = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'));
  t.after(async () => {
    writer.close();
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const config = pairing();
  const poll = (options = {}) => getWarehouseBaseline(storage.readView, config, new URLSearchParams({ ...config, ...options }));
  const spy = t.mock.method(storage.readView.warehouseSync, 'readBaseline');
  const { revision } = poll();
  const idle = poll({ revision, reviewVersion: '2' });
  assert.equal(idle.baseline, null);
  assert.equal(idle.reviewVersion, 2);
  assert.equal(idle.inventoryUnitSync, true);
  assert.equal(idle.mixedBatchSync, true);
  assert.equal(spy.mock.callCount(), 1);
  assert.ok(poll({ revision, initialize: '1' }).baseline.members[0].username);
  assert.equal(spy.mock.callCount(), 2);
  assert.throws(() => poll({ revision, afterOperation: crypto.randomUUID() }), { statusCode: 409 });
  assert.throws(() => poll({ revision, deviceId: 'other' }), { statusCode: 403 });
  writer.exec("UPDATE users SET name='Updated' WHERE id='member-1'");
  const changed = poll({ revision });
  assert.notEqual(changed.revision, revision);
  assert.equal(changed.baseline.members.find(member => member.id === 'member-1').name, 'Updated');
  assert.equal(poll({ revision: changed.revision }).baseline, null);
  assert.equal(spy.mock.callCount(), 4);
  storage.close();
  storage = await open();
  const reopened = t.mock.method(storage.readView.warehouseSync, 'readBaseline');
  assert.equal(poll({ revision: changed.revision }).baseline, null);
  assert.equal(reopened.mock.callCount(), 1);
  writer.exec("INSERT INTO materials(id,name,category,quantity,safety_stock,unit,updated_at) VALUES ('m','Item','Test',7,0,'pcs','2026-01-01T00:00:00.000Z')");
  const full = poll();
  writer.exec("UPDATE materials SET quantity=5 WHERE id='m'");
  const patch = poll({ revision: full.revision, delta: '1' });
  assert.equal(patch.delta.changes.materials.rows[0].quantity, 5);
  writer.exec("BEGIN IMMEDIATE; UPDATE materials SET quantity=0 WHERE id='m'; ROLLBACK");
  assert.equal(poll({ revision: patch.revision }).baseline, null);
  assert.equal(reopened.mock.callCount(), 3);

  const afterOperation = crypto.randomUUID();
  writer.prepare('INSERT INTO warehouse_sync_receipts(device_id,operation_id,input_hash,result) VALUES (?,?,?,?)')
    .run(config.deviceId, afterOperation, 'hash', JSON.stringify({ state: 'applied' }));
  const cursor = poll({ afterOperation });
  const request = { afterOperation, revision: cursor.revision };
  assert.equal(poll(request).baseline, null);
  assert.equal(reopened.mock.callCount(), 4);
  writer.prepare('DELETE FROM warehouse_sync_receipts WHERE operation_id=?').run(afterOperation);
  assert.throws(() => poll(request), { statusCode: 409 });
});

for (const paired of [true, false]) test(`SQLite quantity deltas preserve sessions and card bindings (${paired ? 'graphical pairing' : 'seeded warehouse'})`, async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-baseline-delta-'));
  let storage;
  let observer;
  try {
    storage = await openStorage({ dataDir, createDefaultStore: () => makeStore(paired), normalizeStore: (store) => store });
    // Graphical pairing retains the local setup owner, which the receiver never lists.
    const base = storage.readView.warehouseSync.readBaseline('device', '', false);
    if (paired) base.members = [{ id: 'member-1', name: 'Member', group_id: 'group-1', active: 1 }];
    base.inventory.materials.push({ id: 'material-1', name: 'Material', category: 'Test', quantity: 4, safety_stock: 0,
      expiry_warning_days: 30, unit: 'pcs', spec: '', tracking_mode: 'quantity', position_code_help: '', usage_context_help: '', active: 1, updated_at: '2026-01-01T00:00:00.000Z' });
    const first = base.inventory.materials[0];
    if (paired) Object.assign(first, { storage_location: '302 室', material_note: '整盒取用' });
    base.inventory.materials.push({ ...first, id: 'material-2', name: 'Middle' }, { ...first, id: 'material-3', name: 'Last' });
    storage.beginWrite();
    if (paired) {
      const setup = { ...base, members: [{ ...base.members[0], username: 'member' }] };
      storage.writeView.warehouseSync.initialize('revision-1', setup, 'owner-1', { salt: 'salt', passwordHash: 'hash' });
    } else {
      assert.equal(storage.writeView.warehouseSync.applyBaseline({
        afterOperation: '', revision: 'revision-1', baseline: base, expectedRevision: '',
      }), true);
    }
    storage.commitWrite();

    observer = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'));
    assert.equal(storage.readView.readMaterial(first.id).storageLocation, paired ? '302 室' : '');
    assert.equal(storage.readView.readMaterial(first.id).materialNote, paired ? '整盒取用' : '');
    observer.exec(`CREATE TRIGGER refuse_unchanged_write BEFORE UPDATE ON materials WHEN OLD.id = 'material-2'
      BEGIN SELECT RAISE(ABORT, 'unchanged material updated'); END`);
    observer.exec("CREATE TRIGGER refuse_material_rebuild BEFORE DELETE ON materials BEGIN SELECT RAISE(ABORT, 'full material rebuild attempted'); END; INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('local-session', 'member-1', 9999999999); INSERT INTO warehouse_badges (user_id, token_hash) VALUES ('member-1', 'local-card');");
    const next = structuredClone(base);
    next.inventory.materials[0].quantity = 3;
    next.inventory.materials[2].quantity = 9;
    next.inventory.materials[0].updated_at = '2026-01-02T00:00:00.000Z';
    const changes = diffBaseline(base, next);
    storage.beginWrite();
    const update = {
      afterOperation: '', revision: 'revision-2', baseline: next, expectedRevision: 'revision-1',
      deltaChanges: changes, baseBaseline: base, reviewVersion: 2, inventoryUnitSync: true,
    };
    assert.equal(commitWarehouseBaseline(storage.writeView.warehouseSync, update), true);
    storage.commitWrite();

    const metadata = observer.prepare("SELECT key, value FROM metadata WHERE key LIKE 'warehouse_sync_%' ORDER BY key");
    const committed = metadata.all();
    assert.ok(committed.some(row => row.key === 'warehouse_sync_last_success' && Date.parse(row.value)));
    storage.beginWrite();
    assert.equal(commitWarehouseBaseline(storage.writeView.warehouseSync, {
      ...update, reviewVersion: 1, inventoryUnitSync: false,
    }), false);
    storage.commitWrite();
    assert.deepEqual(metadata.all(), committed);
    assert.equal(observer.prepare('SELECT quantity FROM materials WHERE id = ?').get('material-1').quantity, 3);
    assert.equal(observer.prepare('SELECT quantity FROM materials WHERE id = ?').get('material-3').quantity, 9);
    assert.equal(observer.prepare('SELECT name FROM users WHERE id = ?').get('owner-1').name, 'Owner');
    assert.equal(observer.prepare('SELECT count(*) AS count FROM sessions WHERE token_hash = ?').get('local-session').count, 1);
    assert.equal(observer.prepare('SELECT count(*) AS count FROM warehouse_badges WHERE user_id = ?').get('member-1').count, 1);

    observer.exec('DROP TRIGGER refuse_material_rebuild');
    // A local change to a mirrored field must force the regular reconciliation path.
    observer.prepare('UPDATE users SET name = ? WHERE id = ?').run('Local edit', 'member-1');
    const corrected = structuredClone(next);
    corrected.inventory.materials[0].quantity = 2;
    storage.beginWrite();
    assert.equal(storage.writeView.warehouseSync.applyBaseline({
      afterOperation: '', revision: 'revision-2b', baseline: corrected, expectedRevision: 'revision-2',
      deltaChanges: diffBaseline(next, corrected), baseBaseline: next,
    }), true);
    storage.commitWrite();
    assert.equal(observer.prepare('SELECT name FROM users WHERE id = ?').get('member-1').name, 'Member');
    assert.equal(observer.prepare('SELECT active FROM users WHERE id = ?').get('owner-1').active, 1);
    const changedMetadata = structuredClone(corrected);
    changedMetadata.inventory.materials[0].name = 'Renamed';
    const fallbackChanges = diffBaseline(corrected, changedMetadata);
    storage.beginWrite();
    assert.equal(storage.writeView.warehouseSync.applyBaseline({
      afterOperation: '', revision: 'revision-3', baseline: changedMetadata, expectedRevision: 'revision-2b',
      deltaChanges: fallbackChanges, baseBaseline: corrected,
    }), true);
    storage.commitWrite();
    assert.equal(observer.prepare('SELECT name FROM materials WHERE id = ?').get('material-1').name, 'Renamed');
    assert.equal(observer.prepare('SELECT count(*) AS count FROM sessions WHERE token_hash = ?').get('local-session').count, 1);
    assert.equal(observer.prepare('SELECT count(*) AS count FROM warehouse_badges WHERE user_id = ?').get('member-1').count, 1);
    observer.exec("CREATE TRIGGER guard_directory_sync BEFORE DELETE ON materials BEGIN SELECT RAISE(ABORT, 'directory change rebuilt inventory'); END");
    observer.exec(`
      CREATE TRIGGER guard_owner BEFORE UPDATE ON users WHEN OLD.id = 'owner-1'
        BEGIN SELECT RAISE(ABORT, 'unchanged owner updated'); END;
      CREATE TRIGGER guard_groups BEFORE UPDATE ON groups
        BEGIN SELECT RAISE(ABORT, 'unchanged groups updated'); END;
    `);
    const disabled = structuredClone(changedMetadata);
    disabled.members[0].active = 0;
    storage.beginWrite();
    assert.equal(storage.writeView.warehouseSync.applyBaseline({
      afterOperation: '', revision: 'revision-4', baseline: disabled, expectedRevision: 'revision-3',
      deltaChanges: diffBaseline(changedMetadata, disabled), baseBaseline: changedMetadata,
    }), true);
    storage.commitWrite();
    assert.equal(observer.prepare('SELECT active FROM users WHERE id = ?').get('member-1').active, 0);
    assert.equal(observer.prepare('SELECT count(*) AS count FROM sessions WHERE token_hash = ?').get('local-session').count, 0);

    // Simulate updating a terminal that already cached the server revision but
    // did not create accounts for members added after pairing.
    const newId = '12345678-0000-4000-8000-000000000001';
    const legacy = structuredClone(disabled);
    legacy.members.push({ id: newId, name: 'New member', group_id: 'group-1', active: 1 });
    observer.exec("DELETE FROM metadata WHERE key = 'warehouse_sync_member_directory'");
    assert.equal(storage.readView.warehouseSync.needsMemberDirectoryRefresh(), true);
    storage.beginWrite();
    assert.equal(storage.writeView.warehouseSync.applyBaseline({
      afterOperation: '', revision: 'revision-4', baseline: legacy, expectedRevision: 'revision-4',
    }), true);
    storage.commitWrite();
    assert.equal(storage.readView.warehouseSync.needsMemberDirectoryRefresh(), false);
    const newcomer = observer.prepare('SELECT username, role, active, length(password_hash) AS hash_length FROM users WHERE id = ?').get(newId);
    assert.deepEqual({ ...newcomer }, { username: 'member-12345678', role: 'member', active: 1, hash_length: 128 });
    observer.exec('DROP TRIGGER guard_directory_sync');
    // A directory-only server patch must still repair a locally divergent balance.
    observer.prepare('UPDATE materials SET quantity = ? WHERE id = ?').run(99, 'material-1');
    const renamed = structuredClone(legacy);
    renamed.members[0].name = 'Updated member';
    storage.beginWrite();
    assert.equal(storage.writeView.warehouseSync.applyBaseline({
      afterOperation: '', revision: 'revision-5', baseline: renamed, expectedRevision: 'revision-4',
      deltaChanges: diffBaseline(legacy, renamed), baseBaseline: legacy,
    }), true);
    storage.commitWrite();
    assert.equal(observer.prepare('SELECT name FROM users WHERE id = ?').get('member-1').name, 'Updated member');
    const accounts = structuredClone(renamed);
    const syncNames = (first, second, revision) => {
      accounts.members[0].username = first;
      accounts.members.find(row => row.id === newId).username = second;
      storage.beginWrite();
      assert.equal(storage.writeView.warehouseSync.applyBaseline({
        afterOperation: '', revision: 'revision-' + revision, baseline: accounts, expectedRevision: 'revision-' + (revision - 1),
      }), true);
      storage.commitWrite();
      return observer.prepare('SELECT username FROM users WHERE id = ?');
    };
    let names = syncNames('alice', 'bob', 6);
    assert.equal(names.get(newId).username, 'bob');
    names = syncNames('bob', 'alice', 7);
    assert.equal(names.get(newId).username, 'alice');
    assert.equal(names.get('member-1').username, 'bob');
    names = syncNames('OWNER', 'alice', 8);
    assert.equal(names.get('owner-1').username, 'owner');
    assert.match(names.get('member-1').username, /^member-/);
    assert.equal(observer.prepare('SELECT quantity FROM materials WHERE id = ?').get('material-1').quantity, 2);
    assert.equal(observer.prepare('SELECT count(*) AS count FROM warehouse_badges WHERE user_id = ?').get('member-1').count, 1);
    assert.equal(observer.prepare('SELECT active FROM users WHERE id = ?').get('owner-1').active, 1);
  } finally {
    observer?.close();
    storage?.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

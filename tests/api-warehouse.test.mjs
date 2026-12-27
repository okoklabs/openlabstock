import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { freePort, listenForTest } from '../scripts/test-http-port.mjs';
import { hashPassword } from '../password.mjs';
import { openStorage } from '../storage.mjs';
import { checkWarehouseConnection, readWarehousePairingCode } from '../src/server/warehouse-sync.mjs';
import { fetchForTest, request, login, startServer, stopServer } from './api-server.mjs';
import { makeStore } from './contracts/warehouse-store.mjs';
import { warehouseBalanceContract } from './contracts/warehouse-balance.mjs';
import { withTerminal } from './contracts/warehouse-terminal.mjs';

// These scenarios own their servers, ports and databases. Keep shared-fixture tests in api.test.mjs.
async function scopedLab(t, { withHistory = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-scoped-api-'));
  let instance;
  t.after(async () => {
    await stopServer(instance);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const seed = makeStore(false);
  const password = randomUUID();
  const groupId = seed.groups[0].id = randomUUID();
  for (const user of seed.users) Object.assign(user, hashPassword(password), { id: randomUUID(), groupId });
  const item = randomUUID();
  seed.materials.push({ id: item, name: 'Filters', category: 'Lab', quantity: 11, safetyStock: 0,
    unit: 'box', spec: '', active: true, trackingMode: 'quantity', updatedAt: new Date().toISOString() });
  if (withHistory) seed.transactions.push({
    id: randomUUID(), materialId: item, materialName: 'Filters', type: 'in', quantity: 11, unit: 'box',
    userId: seed.users[0].id, userName: seed.users[0].name, groupId, groupName: seed.groups[0].name,
    occurredAt: new Date().toISOString(), sourceType: 'manual', counterparty: 'Original', note: '',
  });
  const storage = await openStorage({ dataDir: dir, createDefaultStore: () => seed, normalizeStore: s => s });
  storage.close();
  const origin = 'http://127.0.0.1:' + await freePort();
  const launch = () => startServer(origin, dir, { OPENLABSTOCK_WAREHOUSE_BALANCE_PILOT: '1' });
  instance = await launch();
  let owner = await login('owner', password, origin);
  const member = await login('member', password, origin);
  const settings = (body, session = owner) => request('/api/warehouse-sync/settings', {
    origin, session, method: body ? 'POST' : 'GET', body,
  });
  const pair = { action: 'pair-device', warehouseId: 'a', name: 'Desk A' };
  const warehouses = [{ id: 'a', name: 'A 仓', items: [{ materialId: item, quantity: 1 }] },
    { id: 'b', name: 'B 仓', items: [{ materialId: item, quantity: 10 }] }];
  const restart = async () => {
    await stopServer(instance);
    instance = await launch();
    owner = await login('owner', password, origin);
    return owner;
  };
  return { dir, origin, seed, groupId, item, owner, member, settings, pair, warehouses, restart, password };
}

test('分仓流水：分页、本人筛选与完整导出一致，旧流水保持未分仓', async t => {
  const { origin, owner, member, settings, warehouses, item, seed } = await scopedLab(t, { withHistory: true });
  const query = (params, session = member) => request('/api/transactions?' + params, { origin, session });
  assert.equal((await query('mode=page&warehouseId=a')).response.status, 400);
  const preview = await settings({ action: 'preview-allocation', warehouses });
  assert.equal((await settings({ action: 'confirm-allocation', warehouses, confirmation: preview.payload.digest })).response.status, 200);
  const record = async (warehouseId, session) => {
    const result = await request('/api/transactions', { origin, session, method: 'POST', requestHeaders: { 'x-request-id': randomUUID() },
      body: { type: 'in', materialId: item, quantity: 1, warehouseId, counterparty: 'Refill' } });
    assert.equal(result.response.status, 201);
    return result.payload.transaction.id;
  };
  const ids = [await record('a', member), await record('a', member)];
  await record('b', member);
  await record('a', owner);
  const filter = '&warehouseId=a&type=in&q=Refill&scope=mine';
  const first = (await query('mode=page&pageSize=1' + filter)).payload;
  assert.equal(first.total, 2);
  assert.ok(first.nextCursor);
  const second = (await query('mode=page&pageSize=1' + filter + '&cursor=' + first.nextCursor)).payload;
  assert.equal(second.hasMore, false);
  const rows = [first.items[0].record, second.items[0].record];
  assert.deepEqual(rows.map(row => row.id).sort(), ids.sort());
  assert.ok(rows.every(row => row.warehouseId === 'a'));
  const exported = (await query('mode=export' + filter)).payload;
  assert.deepEqual(exported.transactions.map(row => row.id), rows.map(row => row.id));
  assert.equal(exported.eventTotal, 0);
  assert.equal((await query('mode=page')).payload.total, 5);
  assert.equal((await query('mode=page&warehouseId=~')).payload.items[0].record.id, seed.transactions[0].id);
  assert.deepEqual((await query('mode=export&warehouseId=~')).payload.transactions.map(row => row.id), [seed.transactions[0].id]);
  assert.equal((await query('mode=export&warehouseId=missing')).response.status, 400);
  assert.equal((await query('mode=page&warehouseId=a&warehouseId=b')).response.status, 400);
  assert.equal((await query('warehouseId=b')).response.status, 400);
});

test('分仓接收端：所有者配对、重复补传、重启与停用只影响指定设备', async t => {
  const lab = await scopedLab(t);
  const { dir, origin, seed, groupId, item, member, settings, pair, warehouses } = lab;
  let owner = lab.owner;
  assert.equal((await settings()).payload.allocationRequired, true);
  assert.equal((await settings({ action: 'preview-allocation', warehouses }, member)).response.status, 403);
  assert.equal((await settings({ action: 'preview-allocation', warehouses: warehouses.slice(0, 1) })).response.status, 409);
  const preview = (await settings({ action: 'preview-allocation', warehouses })).payload;
  assert.equal(preview.materialCount, 1);
  const confirm = { action: 'confirm-allocation', warehouses, confirmation: preview.digest };
  assert.equal((await settings({ ...confirm, warehouses: warehouses.toReversed() })).response.status, 409);
  const attempts = await Promise.all([settings(confirm), settings(confirm)]);
  assert.deepEqual(attempts.map(r => r.response.status).sort(), [200,409]);
  assert.equal((await settings()).payload.warehouseNames.a, 'A 仓');
  const copies = (await readdir(path.join(dir, 'backups'))).filter(name => name.startsWith('pre-sync-'));
  assert.equal(copies.length, 1);
  const original = new DatabaseSync(path.join(dir, 'backups', copies[0]), { readOnly: true });
  try {
    assert.equal(original.prepare('SELECT quantity FROM materials').get().quantity, 11);
    assert.equal(original.prepare("SELECT 1 FROM sqlite_master WHERE name='warehouse_balances'").get(), undefined);
  } finally { original.close(); }
  assert.equal((await settings(pair, member)).response.status, 403);
  assert.equal((await settings({ action: 'pairing-code' })).response.status, 400);
  assert.deepEqual((await settings()).payload.warehouses, ['a', 'b']);
  const device = readWarehousePairingCode((await settings(pair)).payload.code);
  const other = readWarehousePairingCode((await settings({ ...pair, warehouseId: 'b', name: 'Desk B' })).payload.code);
  assert.equal((await settings(pair)).response.status, 409);
  const quantity = async config => (await checkWarehouseConnection(config, { initialize: true })).baseline.inventory.materials[0].quantity;
  assert.equal(await quantity(device), 1);
  assert.equal(await quantity(other), 10);
  const transferId = randomUUID();
  const move = (session, id = transferId, amount = 0.3, fromId = 'a', toId = 'b') =>
    request('/api/warehouse-transfers', { origin, session, method: 'POST', requestHeaders: { 'x-request-id': id },
      body: { materialId: item, fromId, toId, quantity: amount } });
  assert.equal((await move(member)).response.status, 403);
  assert.equal((await move(owner, randomUUID(), 2)).response.status, 409);
  assert.equal((await move(owner, randomUUID(), 1, 'a', 'a')).response.status, 409);
  const moves = await Promise.all([move(owner), move(owner)]);
  assert.deepEqual(moves.map(r => r.response.status).sort(), [200,201]);
  assert.deepEqual(moves[0].payload, moves[1].payload);
  assert.equal(moves[0].payload.transfer.groupId, groupId);
  assert.equal(moves[0].payload.transfer.fromName, 'A 仓');
  assert.equal((await move(owner, transferId, 0.2)).response.status, 409);
  assert.equal(await quantity(device), 0.7);
  assert.equal(await quantity(other), 10.3);
  assert.equal((await move(owner, randomUUID(), 0.3, 'b', 'a')).response.status, 201);
  const history = query => request('/api/warehouse-transfers?' + query, { origin, session: member });
  const latest = (await history('warehouseId=a&limit=1')).payload;
  assert.equal(latest.items[0].toId, 'a');
  const older = await history('warehouseId=a&limit=1&before=' + latest.next);
  assert.deepEqual(older.payload, { items: [moves[0].payload.transfer], next: null, warehouseNames: { a: 'A 仓', b: 'B 仓' } });
  assert.equal((await history('warehouseId=unknown')).payload.items.length, 0);
  assert.equal((await history('limit=0')).response.status, 400);
  const input = { type: 'out', quantity: 1, counterparty: 'Room' };
  const direct = (warehouseId, id = randomUUID(), type = 'out') => request('/api/transactions', {
    origin, session: member, method: 'POST', requestHeaders: { 'x-request-id': id },
    body: { ...input, type, warehouseId, materialId: item },
  });
  const catalog = (await request('/api/bootstrap', { origin, session: member })).payload;
  assert.equal(catalog.warehouseSelection, true);
  assert.deepEqual(catalog.warehouseNames, { a: 'A 仓', b: 'B 仓' });
  const warehouseStock = id => request('/api/warehouse-balances?warehouseId=' + id, { origin, session: member });
  assert.equal((await warehouseStock('unknown')).response.status, 400);
  assert.equal((await warehouseStock('a&materialId=' + item)).response.status, 400);
  assert.deepEqual((await warehouseStock('b')).payload, [{ materialId: item, quantity: 10, total: 11 }]);
  const balances = () => request('/api/warehouse-balances?materialId=' + item, { origin, session: member });
  assert.deepEqual((await balances()).payload, [{ id: 'a', name: 'A 仓', quantity: 1 }, { id: 'b', name: 'B 仓', quantity: 10 }]);
  assert.equal((await direct('unknown')).response.status, 409);
  const key = randomUUID();
  const received = await direct('b', key, 'in');
  assert.equal(received.response.status, 201, JSON.stringify(received.payload));
  assert.equal(received.payload.balance.quantity, 11);
  assert.deepEqual((await direct('b', key, 'in')).payload, received.payload);
  assert.equal((await direct('a', key, 'in')).response.status, 409);
  assert.equal((await direct('b')).payload.balance.quantity, 10);
  const body = { operationId: randomUUID(), groupId, memberId: seed.users[1].id, occurredAt: new Date().toISOString(),
    deviceId: device.deviceId, warehouseId: 'a', registration: { kind: 'quantity', id: item, input } };
  const upload = () => request('/api/warehouse-sync/receive', { origin, method: 'POST', body,
    requestHeaders: { Authorization: 'Bearer ' + device.token } });
  const receipt = (await upload()).payload;
  assert.equal(receipt.state, 'applied');
  assert.equal((await direct('a')).response.status, 409);
  assert.deepEqual((await warehouseStock('a')).payload, [{ materialId: item, quantity: 0, total: 10 }]);
  assert.equal((await direct('a', randomUUID(), 'in')).payload.balance.quantity, 1);
  const firstOperation = body.operationId;
  body.operationId = randomUUID();
  const [desk, online] = await Promise.all([upload(), direct('a')]);
  assert.equal(Number(desk.payload.state === 'applied') + Number(online.response.status === 201), 1);
  assert.equal((await balances()).payload[0].quantity, 0);
  body.operationId = firstOperation;
  assert.equal((await request('/api/transactions', { origin, session: owner, method: 'POST',
    body: { ...input, materialId: item } })).response.status, 409);
  owner = await lab.restart();
  assert.deepEqual((await move(owner)).payload, moves[0].payload);
  assert.deepEqual((await upload()).payload, receipt);
  assert.equal(await quantity(device), 0);
  const disable = { action: 'disable-device', deviceId: device.deviceId };
  assert.equal((await settings(disable)).response.status, 400);
  assert.equal((await settings({ ...disable, confirmation: device.deviceId })).response.status, 200);
  assert.equal((await upload()).response.status, 401);
  await assert.rejects(quantity(device), { statusCode: 400 });
  assert.equal(await quantity(other), 10);
});

async function allocatedLab(t) {
  const { origin, owner, member, item, settings, warehouses, seed, password } = await scopedLab(t);
  const preview = await settings({ action: 'preview-allocation', warehouses });
  assert.equal((await settings({ action: 'confirm-allocation', warehouses, confirmation: preview.payload.digest })).response.status, 200);
  const site = async warehouseId => {
    const paired = await settings({ action: 'pair-device', warehouseId, name: 'Desk ' + warehouseId });
    assert.ok(paired.response.ok, JSON.stringify(paired.payload.error));
    return {
      pairing: readWarehousePairingCode(paired.payload.code),
      async deviceRequest(pathname, { method, body, token }) {
        const result = await request(pathname, { origin, method, body, requestHeaders: { Authorization: 'Bearer ' + token } });
        return { status: result.response.status, body: result.payload };
      },
    };
  };
  return {
    a: 'a', b: 'b', item, site, member: seed.users[1], memberPassword: password,
    async myBadge(action, revision) {
      const result = await request('/api/member-badge', { origin, session: member, method: 'POST',
        body: { action, revision, currentPassword: action === 'view' ? undefined : password } });
      assert.equal(result.response.status, 200);
      return result.payload;
    },
    async transfer(fromId, toId, quantity, id) {
      const result = await request('/api/warehouse-transfers', { origin, session: owner, method: 'POST',
        requestHeaders: { 'x-request-id': id }, body: { materialId: item, fromId, toId, quantity } });
      return result.response.status;
    },
    async onlineWithdrawal(warehouseId, id) {
      const result = await request('/api/transactions', {
        origin, session: member, method: 'POST', requestHeaders: { 'x-request-id': id },
        body: { materialId: item, type: 'out', warehouseId, quantity: 1, counterparty: 'Lab' },
      });
      return result.response.status;
    },
    async balances() {
      const central = (await request('/api/bootstrap', { origin, session: member })).payload;
      const rows = (await request('/api/warehouse-balances?materialId=' + item, { origin, session: member })).payload;
      assert.equal(rows.length, 2);
      return { total: central.materials.find(m => m.id === item).quantity, transactions: central.transactionTotal,
        byWarehouse: Object.fromEntries(rows.map(row => [row.id, row.quantity])) };
    },
  };
}

warehouseBalanceContract(test, allocatedLab);

test('同一成员跨两仓用一张码，一台断网时换发，重连后两台都只认新码', { timeout: 60000 }, async t => {
  const { site, a, b, member, myBadge } = await allocatedLab(t);
  const original = await myBadge('view');
  const first = await site(a);
  const second = await site(b);
  const scan = (desk, badge, status = 200) => desk.request('/api/warehouse/identify', { code: badge.code }, '', status);
  const refresh = async desk => {
    await desk.request('/api/warehouse-sync/settings', { action: 'test' });
    await desk.until('updated directory', async () => (await desk.status()).connection === 'online');
  };
  await withTerminal(first, one => withTerminal(second, async two => {
    for (const desk of [one, two]) assert.equal((await scan(desk, original)).name, member.name);
    two.link.offline = true;
    await two.restart();
    const next = await myBadge('replace', original.revision);
    await refresh(one);
    await scan(one, original, 401);
    assert.equal((await scan(one, next)).name, member.name);
    assert.equal((await scan(two, original)).name, member.name);
    await scan(two, next, 401);
    two.link.offline = false;
    await refresh(two);
    await scan(two, original, 401);
    assert.equal((await scan(two, next)).name, member.name);
    await myBadge('revoke', next.revision);
    await Promise.all([one, two].map(refresh));
    for (const desk of [one, two]) await scan(desk, next, 401);
  }));
});

test('两仓补传隔离余额，断线重启、丢回执防重及冲突复核保留原单', async () => {
  const children = [];
  const directories = [];
  let relay;
  const directory = async () => {
    const value = await mkdtemp(path.join(os.tmpdir(), 'ols-sync-test-'));
    directories.push(value);
    return value;
  };
  const launch = async (origin, dir, env) => {
    const child = await startServer(origin, dir, env);
    children.push(child);
    return child;
  };
  const getOrigin = async () => `http://127.0.0.1:${await freePort()}`;
  const poll = async (probe, expectation, attempts = 100) => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (expectation(await probe())) return;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.fail(`Unexpected sync status: ${JSON.stringify(await probe())}`);
  };
  try {
    const templateDir = await directory();
    const templateOrigin = await getOrigin();
    const template = await launch(templateOrigin, templateDir, {});
    const templateOwner = await login('admin', 'admin123', templateOrigin);
    const setup = (pathname, body) => request(pathname, { origin: templateOrigin, session: templateOwner, method: body ? 'POST' : 'GET', body });
    const tracked = await setup('/api/materials', { name: '补传测试库存批次', category: '测试', unit: '盒', trackingMode: 'tracked' });
    assert.equal(tracked.response.status, 201);
    const trackedId = tracked.payload.material.id;
    const statuses = (await setup(`/api/inventory-units?materialId=${trackedId}`)).payload.statuses;
    const statusId = statuses.find((item) => item.code === 'new').id;
    const unit = await setup('/api/inventory-units', {
      materialId: trackedId, unitType: 'lot', label: '补传批次一', balances: [{ statusId, accessScope: 'shared', quantity: 1 }],
    });
    assert.equal(unit.response.status, 201);
    await stopServer(template);
    const fixture = new DatabaseSync(path.join(templateDir, 'labstock.sqlite'), { readOnly: true });
    const student = fixture.prepare("SELECT id, group_id FROM users WHERE username = 'student'").get();
    const reviewer = fixture.prepare(`SELECT users.id, groups.id AS groupId, groups.name AS groupName
      FROM users JOIN groups ON groups.id = users.group_id WHERE users.username = 'admin'`).get();
    const [first, second] = fixture.prepare('SELECT id, quantity FROM materials WHERE active = 1 AND quantity > 3 LIMIT 2').all();
    const seeded = [];
    try {
      for (let index = 0; index < 4; index += 1) {
        const dir = await directory();
        await backup(fixture, path.join(dir, 'labstock.sqlite'));
        seeded.push(dir);
      }
    } finally { fixture.close(); }

    const [receiverA, receiverB, terminalA, terminalB] = await Promise.all(seeded.map(getOrigin));
    let droppedReceipt;
    const delivered = [];
    let allowBaseline = false;
    let allowProbe = false;
    let legacyReceiver = true;
    let unitSupport = true;
    let pauseUploads = true;
    let firstLogin = true;
    const failuresAt = [0, 0, 21];
    let holdBaseline;
    const pulls = [];
    let dropReviewReceipt = false;
    let droppedReviewReceipts = 0;
    const transmittedReviews = [];
    relay = createHttpServer(async (incoming, outgoing) => {
      try {
        if (incoming.url === '/api/warehouse-sync/member-login') {
          if (pauseUploads && !firstLogin) return outgoing.destroy();
          firstLogin = false;
          const chunks = [];
          for await (const chunk of incoming) chunks.push(chunk);
          const result = await fetchForTest(receiverA + incoming.url, { method: 'POST', body: Buffer.concat(chunks),
            headers: { 'Content-Type': 'application/json', Authorization: incoming.headers.authorization } });
          return outgoing.writeHead(result.status, { 'Content-Type': 'application/json' }).end(await result.text());
        }
        const upload = incoming.method === 'POST';
        if (upload ? pauseUploads : !allowBaseline && (!allowProbe || incoming.url.includes('accounts=1'))) return outgoing.writeHead(503).end();
        if (upload && failuresAt[0] === delivered.length) {
          failuresAt.shift();
          return outgoing.writeHead(503).end();
        }
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        if (incoming.url === '/api/warehouse-sync/resolve') transmittedReviews.push(JSON.parse(Buffer.concat(chunks)).review);
        const destination = new URL(incoming.url, receiverA);
        if (!upload && legacyReceiver) destination.searchParams.delete('reviewVersion');
        const upstream = await fetchForTest(destination.href, {
          method: incoming.method, body: upload ? Buffer.concat(chunks) : undefined,
          headers: { 'Content-Type': 'application/json', Authorization: incoming.headers.authorization },
        });
        let body = await upstream.text();
        if (!upload && upstream.ok) {
          const snapshot = JSON.parse(body);
          snapshot.inventoryUnitSync = unitSupport;
          if (unitSupport !== true) snapshot.mixedBatchSync = unitSupport;
          body = JSON.stringify(snapshot);
          pulls.push(snapshot);
        }
        if (!upload && upstream.ok && holdBaseline) await holdBaseline();
        if (upload && upstream.ok && delivered.length === 12 && !droppedReceipt) {
          droppedReceipt = JSON.parse(body);
          return outgoing.destroy();
        }
        if (incoming.url === '/api/warehouse-sync/resolve' && upstream.ok && dropReviewReceipt
          && JSON.parse(body).state === 'applied') {
          dropReviewReceipt = false;
          droppedReviewReceipts += 1;
          return outgoing.destroy();
        }
        if (upload && upstream.ok) delivered.push(JSON.parse(body));
        outgoing.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        outgoing.end(body);
      } catch { outgoing.writeHead(503).end(); }
    });
    const relayOrigin = `http://127.0.0.1:${await listenForTest(relay)}`;
    const scope = (id) => ({ WAREHOUSE_SYNC_WAREHOUSE_ID: `warehouse-${id}`, WAREHOUSE_SYNC_DEVICE_ID: `terminal-${id}`, WAREHOUSE_SYNC_TOKEN: randomBytes(32).toString('hex') });
    const a = scope('a');
    const b = scope('b');
    const terminalEnv = (settings, origin) => ({ ...settings, WAREHOUSE_TERMINAL: '1', WAREHOUSE_SYNC_MODE: 'terminal', WAREHOUSE_SYNC_URL: origin });
    const receiverEnv = (settings) => ({ ...settings, WAREHOUSE_SYNC_MODE: 'receiver' });
    await launch(receiverA, seeded[0], receiverEnv(a));
    const firstTerminal = await launch(terminalA, seeded[2], terminalEnv(a, relayOrigin));
    await launch(terminalB, seeded[3], { ...terminalEnv(b, receiverB), WAREHOUSE_TERMINAL: '0' });
    const ownerA = await login('admin', 'admin123', terminalA);
    const ownerB = await login('admin', 'admin123', terminalB);
    const status = async (origin, session) => (await request('/api/warehouse/sync-status', { origin, session })).payload;
    const register = async (origin) => {
      const session = { cookie: '' };
      const identity = await request('/api/warehouse/identify', { origin, session, method: 'POST', body: { username: 'student', password: 'demo123' } });
      assert.equal(identity.response.status, 200);
      const requestHeaders = { 'X-Warehouse-Session': identity.payload.sessionId };
      const submit = (batch) => request('/api/warehouse/register', { origin, session, method: 'POST', body: batch, requestHeaders });
      submit.items = (query) => request('/api/warehouse/items?' + query, { origin, session, requestHeaders });
      submit.receipt = async ({ requestId }) => (await request('/api/warehouse/receipt?requestId=' + requestId,
        { origin, session, requestHeaders })).payload.state;
      return submit;
    };
    const batch = (...lines) => ({ requestId: randomUUID(), type: 'out', counterparty: '补传测试', note: '', lines });
    const material = ({ id }, quantity) => ({ id, kind: 'material', quantity });
    let putA = await register(terminalA);
    const firstBatch = batch(material(first, 1));
    assert.equal((await putA(batch(material(first, 1), material(second, second.quantity + 1)))).response.status, 409);
    assert.equal((await putA(firstBatch)).response.status, 201);
    assert.equal((await putA(firstBatch)).response.status, 200);
    assert.equal(await putA.receipt(firstBatch), 'pending');
    const direct = (origin, session, pathname, body, id = randomUUID()) => request(pathname, {
      origin, session, method: 'POST', body, requestHeaders: { 'X-Request-Id': id },
    });
    const ordinary = (origin, session, body, id) => direct(origin, session, '/api/transactions', { materialId: first.id, ...body }, id);
    assert.equal((await ordinary(terminalB, ownerB, { type: 'out', quantity: 2 })).response.status, 201);
    assert.equal((await request('/api/warehouse/status', { origin: terminalB })).response.status, 404);
    const adminInbound = { type: 'in', quantity: 3, note: '管理员手填单' };
    const inboundId = randomUUID();
    const inbound = await ordinary(terminalA, ownerA, adminInbound, inboundId);
    assert.equal(inbound.response.status, 201, JSON.stringify(inbound.payload));
    assert.equal((await ordinary(terminalA, ownerA, { ...adminInbound, quantity: 2 }, inboundId)).response.status, 409);
    assert.equal((await ordinary(terminalA, ownerA, { type: 'out', quantity: 2 })).response.status, 201);
    assert.equal((await direct(terminalA, ownerA, '/api/transactions', { type: 'in', quantity: 1, materialName: '离线新建档案' })).response.status, 400);
    assert.equal((await direct(terminalA, ownerA, '/api/materials', { name: '离线新建档案' })).response.status, 403);
    const unitPath = `/api/inventory-units/${unit.payload.unit.id}/operation`;
    const unitOut = { operation: 'out', quantity: 1, fromStatusId: statusId, fromAccessScope: 'shared' };
    const unitOutId = randomUUID();
    const checkedOut = await direct(terminalA, ownerA, unitPath, unitOut, unitOutId);
    assert.equal(checkedOut.response.status, 200, JSON.stringify(checkedOut.payload));
    const repeated = await direct(terminalA, ownerA, unitPath, unitOut, unitOutId);
    assert.equal(repeated.payload.transaction.id, checkedOut.payload.transaction.id);
    assert.equal((await direct(terminalA, ownerA, unitPath, unitOut)).response.status, 409);
    assert.equal((await direct(terminalA, ownerA, unitPath, { operation: 'in', quantity: 1, toStatusId: statusId, toAccessScope: 'shared' })).response.status, 200);
    const used = await direct(terminalA, ownerA, unitPath, { ...unitOut, operation: 'use' });
    assert.equal(used.response.status, 200, JSON.stringify(used.payload));
    assert.equal(used.payload.inventoryEvent.eventType, 'use');
    assert.equal((await status(terminalA, ownerA)).pending, 6);
    assert.equal((await status(terminalB, ownerB)).pending, 1);
    assert.equal((await request('/api/warehouse/sync-status', { origin: terminalA })).response.status, 403);
    await stopServer(firstTerminal);
    const offlineTerminal = await launch(terminalA, seeded[2], terminalEnv(a, relayOrigin));
    assert.equal((await putA(firstBatch)).response.status, 401);
    putA = await register(terminalA);
    assert.equal((await ordinary(terminalA, ownerA, adminInbound, inboundId)).payload.transaction.id, inbound.payload.transaction.id);
    assert.equal((await status(terminalA, ownerA)).pending, 6);

    // Keep the relay offline while building a durable queue, then restart the terminal
    // before allowing delivery. Balanced movements preserve the expected final balance.
    const backlog = [];
    for (let index = 0; index < 12; index += 1) {
      for (const type of ['out', 'in']) {
        const note = `断网积压-${index}-${type}`;
        const entry = await putA({ ...batch(material(first, 1)), type, note });
        assert.equal(entry.response.status, 201, JSON.stringify(entry.payload));
        assert.equal(entry.payload.syncQueued, true);
        backlog.push({ note, type, localId: entry.payload.transactionIds[0] });
      }
    }
    const queued = 6 + backlog.length;
    assert.equal((await status(terminalA, ownerA)).pending, queued);
    await stopServer(offlineTerminal);

    await launch(receiverB, seeded[1], receiverEnv(b));
    await launch(terminalA, seeded[2], terminalEnv(a, relayOrigin));
    assert.equal((await status(terminalA, ownerA)).pending, queued);
    pauseUploads = false;
    await poll(() => status(terminalA, ownerA), (value) => value.applied === queued && !value.pending && !value.conflict, 320);
    await poll(() => status(terminalB, ownerB), (value) => value.applied === 1);
    assert.equal(failuresAt.length, 0);
    assert.equal(droppedReceipt.state, 'applied');
    assert.deepEqual(delivered[12], droppedReceipt);
    assert.equal(delivered.length, queued);
    assert.equal(new Set(delivered.map((receipt) => receipt.operationId)).size, queued);

    const centerA = await login('admin', 'admin123', receiverA);
    const centerB = await login('admin', 'admin123', receiverB);
    const read = async (origin, session, item) => (await request('/api/bootstrap', { origin, session })).payload.materials.find(({ id }) => id === item.id).quantity;
    assert.equal(await read(receiverA, centerA, first), first.quantity);
    const centerMovements = (await request('/api/transactions?mode=export', { origin: receiverA, session: centerA })).payload.transactions;
    assert.deepEqual(centerMovements.filter((entry) => entry.note === adminInbound.note).map((entry) => entry.userId), [inbound.payload.transaction.userId]);
    assert.equal(await read(terminalA, ownerA, first), first.quantity);
    const localMovements = (await request('/api/transactions?mode=export', { origin: terminalA, session: ownerA })).payload.transactions;
    for (const [records, ids] of [[localMovements, backlog.map((item) => item.localId)],
      [centerMovements, delivered.slice(6).flatMap((receipt) => receipt.transactionIds)]]) {
      const entries = records.filter((entry) => entry.note?.startsWith('断网积压-'));
      assert.equal(entries.length, backlog.length);
      assert.deepEqual(ids.map((id) => {
        const { note, type, quantity, materialId, userId } = entries.find((entry) => entry.id === id);
        return [note, type, quantity, materialId, userId];
      }), backlog.map(({ note, type }) => [note, type, 1, first.id, student.id]));
    }
    const centerUnit = (await request(`/api/inventory-units?materialId=${trackedId}`, { origin: receiverA, session: centerA })).payload.units[0];
    assert.deepEqual(centerUnit.balances.map(({ statusId, quantity }) => [statusId, quantity]), [[used.payload.inventoryEvent.toStatusId, 1]]);
    const centerEvents = (await request(`/api/inventory-events?materialId=${trackedId}`, { origin: receiverA, session: centerA })).payload.events;
    const useIds = centerEvents.filter((event) => event.eventType === 'use' && event.inventoryUnitId === centerUnit.id).map((event) => event.id);
    assert.equal(useIds.length, 1);
    assert.deepEqual(delivered[5].recordIds, useIds, '使用登记的回执应指向服务器事件，而不是虚构出库流水');
    assert.equal(await read(receiverB, centerB, first), first.quantity - 2);

    const uploaded = { operationId: randomUUID(), warehouseId: a.WAREHOUSE_SYNC_WAREHOUSE_ID, deviceId: a.WAREHOUSE_SYNC_DEVICE_ID,
      memberId: student.id, groupId: student.group_id, occurredAt: new Date().toISOString(), batch: batch(material(first, 1)) };
    const receive = (body, token) => request('/api/warehouse-sync/receive', { origin: receiverA, method: 'POST', body, requestHeaders: { Authorization: `Bearer ${token}` } });
    assert.equal((await receive(uploaded, b.WAREHOUSE_SYNC_TOKEN)).response.status, 401);
    assert.equal((await receive({ ...uploaded, warehouseId: b.WAREHOUSE_SYNC_WAREHOUSE_ID }, a.WAREHOUSE_SYNC_TOKEN)).response.status, 403);
    assert.equal((await receive({ ...uploaded, groupId: randomUUID() }, a.WAREHOUSE_SYNC_TOKEN)).payload.state, 'conflict');
    assert.equal((await receive(uploaded, a.WAREHOUSE_SYNC_TOKEN)).response.status, 409);

    assert.equal((await request('/api/transactions', { origin: receiverA, session: centerA, method: 'POST', body: { materialId: second.id, quantity: second.quantity, type: 'out' } })).response.status, 201);
    putA = await register(terminalA);
    const mixed = { ...batch(material(first, 1), { ...material(second, 1), counterparty: ' B305 ' }),
      note: '多去向补传', counterparty: 'A302' };
    for (const invalid of ['', '   ', '房'.repeat(121), 42, null]) {
      assert.equal((await putA(batch({ ...material(first, 1), counterparty: invalid }))).response.status, 400);
    }
    assert.equal((await putA({ ...mixed, counterparty: null })).response.status, 400);
    const initial = await status(terminalA, ownerA);
    assert.equal(initial.mixedBatchSync, false);
    const balance = await read(terminalA, ownerA, first);
    const rejected = await putA(mixed);
    assert.equal(rejected.response.status, 409);
    assert.match(rejected.payload.error, /分单/);
    assert.equal(await read(terminalA, ownerA, first), balance);
    assert.equal((await status(terminalA, ownerA)).pending, initial.pending);
    allowProbe = true;
    const probe = await direct(terminalA, ownerA, '/api/warehouse-sync/settings', { action: 'test' });
    allowProbe = false;
    assert.equal(probe.payload.mixedBatchSync, true, JSON.stringify(probe.payload));
    assert.equal((await putA(mixed)).response.status, 201);
    assert.equal((await putA(mixed)).response.status, 200);
    assert.equal((await putA({ ...mixed, counterparty: 'A303' })).response.status, 409);
    assert.equal((await putA(batch(material(first, 1)))).response.status, 201);
    await poll(() => status(terminalA, ownerA), (value) => value.conflict === 1 && value.pending === 1);
    assert.equal(await putA.receipt(mixed), 'conflict');
    assert.match((await status(terminalA, ownerA)).blocked.reason, /库存不足/);
    assert.equal(await read(receiverA, centerA, first), first.quantity);
    assert.equal(await read(receiverA, centerA, second), 0);
    assert.equal(await read(receiverB, centerB, first), first.quantity - 2);

    const blocked = (await status(terminalA, ownerA)).blocked;
    assert.equal(blocked.lines.length, 2);
    assert.equal(blocked.lines[1].balance, 0);
    const retry = (session, body) => request('/api/warehouse/sync-retry', { origin: terminalA, session, method: 'POST', body });
    const retryInput = { operationId: blocked.operationId, attempt: blocked.attempt, note: '中心补货后核对原单' };
    assert.equal((await retry(await login('student', 'demo123', terminalA), retryInput)).response.status, 403);
    assert.equal((await retry(ownerA, { ...retryInput, attempt: blocked.attempt + 1 })).response.status, 409);
    assert.equal((await retry(ownerA, { ...retryInput, note: '' })).response.status, 400);
    const centerTransaction = (body) => request('/api/transactions', { origin: receiverA, session: centerA, method: 'POST', body });
    assert.equal((await centerTransaction({ materialId: second.id, quantity: 2, type: 'in' })).response.status, 201);
    assert.equal((await retry(ownerA, retryInput)).response.status, 200);
    assert.equal((await retry(ownerA, retryInput)).response.status, 409);
    await poll(() => status(terminalA, ownerA), (value) => value.applied === queued + 2 && !value.conflict && !value.pending);
    assert.equal(await putA.receipt(mixed), 'applied');
    assert.equal(await read(receiverA, centerA, first), first.quantity - 2);
    assert.equal(await read(receiverA, centerA, second), 1);
    for (const [origin, session] of [[terminalA, ownerA], [receiverA, centerA]]) {
      const { payload } = await request('/api/transactions?mode=export', { origin, session });
      const records = payload.transactions.filter(record => record.note === mixed.note);
      assert.equal(records.length, 2);
      assert.equal(records.find(record => record.materialId === first.id).counterparty, 'A302');
      assert.equal(records.find(record => record.materialId === second.id).counterparty, 'B305');
    }
    const audit = await request('/api/audit-logs?mode=export', { origin: terminalA, session: ownerA });
    assert.match(JSON.stringify(audit.payload), /warehouse\.sync_retry/);
    assert.match(JSON.stringify(audit.payload), /中心补货后核对原单/);

    const baselineUrl = `/api/warehouse-sync/baseline?warehouseId=${a.WAREHOUSE_SYNC_WAREHOUSE_ID}&deviceId=${a.WAREHOUSE_SYNC_DEVICE_ID}`;
    const readBaseline = (query, token) => request(query, { origin: receiverA, requestHeaders: { Authorization: `Bearer ${token}` } });
    assert.equal((await readBaseline(baselineUrl, b.WAREHOUSE_SYNC_TOKEN)).response.status, 401);
    assert.equal((await readBaseline(baselineUrl.replace('warehouse-a', 'warehouse-b'), a.WAREHOUSE_SYNC_TOKEN)).response.status, 403);
    assert.equal((await readBaseline(`${baselineUrl}&afterOperation=${randomUUID()}`, a.WAREHOUSE_SYNC_TOKEN)).response.status, 409);
    const baseline = await readBaseline(baselineUrl, a.WAREHOUSE_SYNC_TOKEN);
    assert.equal(baseline.response.status, 200);
    assert.deepEqual(Object.keys(baseline.payload.baseline.members[0]).sort(), ['active', 'group_id', 'id', 'name']);

    const created = await request('/api/materials', { origin: receiverA, session: centerA, method: 'POST', body: { name: '中心新耗材', category: '测试', unit: '个' } });
    assert.equal(created.response.status, 201);
    const localRecordsBeforePull = (await request('/api/bootstrap', { origin: terminalA, session: ownerA })).payload.transactionTotal;
    assert.equal((await request('/api/warehouse/card', { origin: terminalA, session: ownerA, method: 'POST', body: { action: 'bind', userId: student.id, card: '0004152' } })).response.status, 200);
    const centerGroup = await request('/api/groups', { origin: receiverA, session: centerA, method: 'POST', body: { name: '中心更新组' } });
    assert.equal(centerGroup.response.status, 201);
    let releaseBaseline;
    let capturedBaseline = false;
    holdBaseline = () => {
      capturedBaseline = true;
      return new Promise((resolve) => { releaseBaseline = resolve; });
    };
    allowBaseline = true;
    await poll(async () => capturedBaseline, Boolean);
    pauseUploads = true;
    const beforeConcurrent = await read(terminalA, ownerA, first);
    const lastSuccess = (await status(terminalA, ownerA)).lastSyncAt;
    assert.equal((await putA(batch(material(first, 1)))).response.status, 201);
    allowBaseline = false;
    holdBaseline = undefined;
    releaseBaseline();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(await read(terminalA, ownerA, first), beforeConcurrent - 1);
    assert.equal((await status(terminalA, ownerA)).lastSyncAt, lastSuccess);
    assert.equal((await status(terminalA, ownerA)).pending, 1);
    pauseUploads = false;
    await poll(() => status(terminalA, ownerA), (value) => value.applied === queued + 3);
    const memberUpdate = await request(`/api/users/${student.id}`, { origin: receiverA, session: centerA, method: 'PATCH',
      body: { username: 'student', name: '本地同步成员', groupId: centerGroup.payload.group.id, role: 'member' } });
    assert.equal(memberUpdate.response.status, 200);
    allowBaseline = true;
    await poll(() => read(terminalA, ownerA, second), (quantity) => quantity === 1);
    assert.equal(await read(terminalA, ownerA, created.payload.material), 0);
    assert.equal(await read(terminalA, ownerA, first), first.quantity - 3);
    assert.equal(await read(receiverB, centerB, first), first.quantity - 2);
    assert.equal((await request('/api/bootstrap', { origin: terminalA, session: ownerA })).payload.transactionTotal, localRecordsBeforePull + 1);
    assert.equal((await putA(batch(material(first, 1)))).response.status, 401);
    const identityAfterPull = await request('/api/warehouse/identify', { origin: terminalA, session: { cookie: '' }, method: 'POST', body: { code: '0004152' } });
    assert.equal(identityAfterPull.response.status, 200);
    assert.equal(identityAfterPull.payload.name, '本地同步成员');
    assert.equal(identityAfterPull.payload.group, '中心更新组');

    putA = await register(terminalA);
    assert.equal((await centerTransaction({ materialId: second.id, quantity: 3, type: 'in' })).response.status, 201);
    await poll(() => read(terminalA, ownerA, second), (quantity) => quantity === 4);
    const delta = pulls.findLast((response) => response.delta);
    assert.ok(delta && !('baseline' in delta));
    assert.deepEqual(Object.keys(delta.delta.changes), ['materials']);
    assert.deepEqual(delta.delta.changes.materials.rows.map(({ id, quantity }) => [id, quantity]), [[second.id, 4]]);
    allowBaseline = false;
    assert.equal((await centerTransaction({ materialId: second.id, quantity: 3, type: 'out' })).response.status, 201);

    const movements = async (origin, session) => {
      const { response, payload } = await request('/api/transactions?mode=export', { origin, session });
      assert.equal(response.status, 200);
      return payload.transactions;
    };
    const assertCorrection = async (id, originalQuantity, correctedQuantity, counterparty) => {
      const records = await movements(terminalA, ownerA);
      const original = records.find((record) => record.id === id);
      assert.equal(original?.type, 'out');
      assert.equal(original.quantity, originalQuantity);
      const corrections = records.filter((record) => record.correctionOfId === id);
      assert.deepEqual(corrections.map((record) => [record.materialId, record.type, record.quantity, record.counterparty]),
        [[second.id, 'in', correctedQuantity, counterparty]]);
      const [correction] = corrections;
      assert.equal(correction.userId, reviewer.id);
      assert.equal(correction.groupId, reviewer.groupId);
      assert.equal(correction.groupName, reviewer.groupName);
      assert.equal(correction.sourceType, 'manual');
      assert.equal(original.groupId, centerGroup.payload.group.id);
      assert.notEqual(original.groupId, correction.groupId);
    };
    const reduceBatch = { ...batch(material(second, 2.3)), note: '调减补传原单' };
    const reduceOriginal = await putA(reduceBatch);
    assert.equal(reduceOriginal.response.status, 201);
    await poll(() => status(terminalA, ownerA), (value) => value.blocked?.canReduce && value.blocked.lines[0].balance === 1);
    const reduceConflict = (await status(terminalA, ownerA)).blocked;
    assert.equal(reduceConflict.decimalReview, false);
    const reduceInput = { operationId: reduceConflict.operationId, attempt: reduceConflict.attempt,
      action: 'reduce', quantity: 0.9001, note: '按实物数量调减' };
    assert.equal((await retry(ownerA, reduceInput)).response.status, 400);
    legacyReceiver = false;
    allowBaseline = true;
    const beforeRefresh = await status(terminalA, ownerA);
    for (unitSupport of [false, undefined, true]) {
      const refreshed = await direct(terminalA, ownerA, '/api/warehouse-sync/settings', { action: 'test' });
      assert.equal(refreshed.response.status, 200, JSON.stringify(refreshed.payload));
      const saved = await status(terminalA, ownerA);
      assert.equal(saved.inventoryUnitSync, unitSupport ?? null);
      assert.equal(saved.mixedBatchSync, unitSupport === true);
      assert.equal(saved.lastSyncAt, beforeRefresh.lastSyncAt);
      assert.equal(saved.blocked.operationId, reduceConflict.operationId);
      assert.equal(saved.blocked.attempt, reduceConflict.attempt);
      if (unitSupport === false) {
        const before = (await request('/api/bootstrap', { origin: terminalA, session: ownerA })).payload;
        const search = await putA.items('q=' + encodeURIComponent('补传测试库存批次'));
        assert.deepEqual(search.payload.items, []);
        for (const label of ['unit=' + unit.payload.unit.id, 'material=' + trackedId]) {
          const scan = await putA.items('code=' + encodeURIComponent('https://example.test/?' + label));
          assert.equal(scan.response.status, 409);
          assert.match(scan.payload.error, /不支持库存单元/);
        }
        const replay = await direct(terminalA, ownerA, unitPath, unitOut, unitOutId);
        assert.equal(replay.payload.transaction.id, checkedOut.payload.transaction.id);
        const unitIn = { operation: 'in', quantity: 1, toStatusId: statusId, toAccessScope: 'shared' };
        const blockedUnit = await direct(terminalA, ownerA, unitPath, unitIn);
        assert.equal(blockedUnit.response.status, 409, JSON.stringify(blockedUnit.payload));
        assert.match(blockedUnit.payload.error, /不支持库存单元/);
        const mixed = await putA({ ...batch(material(first, 1), {
          id: unit.payload.unit.id, kind: 'unit', quantity: 1, statusId, accessScope: 'shared', positionCode: '',
        }), type: 'in' });
        assert.equal(mixed.response.status, 409, JSON.stringify(mixed.payload));
        assert.match(mixed.payload.error, /不支持库存单元/);
        const after = (await request('/api/bootstrap', { origin: terminalA, session: ownerA })).payload;
        assert.equal(after.transactionTotal, before.transactionTotal);
        assert.deepEqual(after.materials, before.materials);
        assert.deepEqual(after.inventorySummaries, before.inventorySummaries);
        assert.equal((await status(terminalA, ownerA)).pending, saved.pending);
      }
    }
    allowBaseline = false;
    const updatedConflict = (await status(terminalA, ownerA)).blocked;
    assert.equal(updatedConflict.operationId, reduceConflict.operationId);
    assert.equal(updatedConflict.decimalReview, true);
    assert.equal(await read(terminalA, ownerA, second), 1.7);
    assert.equal(await read(receiverA, centerA, second), 1);
    dropReviewReceipt = true;
    assert.equal((await retry(ownerA, reduceInput)).response.status, 200);
    await poll(() => status(terminalA, ownerA), (value) => value.applied === queued + 4 && !value.pending);
    assert.equal(droppedReviewReceipts, 1);
    assert.equal(await read(receiverA, centerA, second), 0.0999);
    assert.equal(await read(terminalA, ownerA, second), 3.0999);
    await assertCorrection(reduceOriginal.payload.transactionIds[0], 2.3, 1.3999, '调减仓库登记');
    assert.deepEqual((await movements(receiverA, centerA)).filter((record) => record.note === reduceBatch.note)
      .map((record) => [record.materialId, record.type, record.quantity]), [[second.id, 'out', 0.9001]]);

    const voidBatch = { ...batch(material(second, 2)), note: '作废补传原单' };
    const voidOriginal = await putA(voidBatch);
    assert.equal(voidOriginal.response.status, 201);
    const nextBatch = { ...batch(material(first, 1)), note: '作废后继续补传' };
    assert.equal((await putA(nextBatch)).response.status, 201);
    await poll(() => status(terminalA, ownerA), (value) => value.blocked?.canVoid && !value.pending && value.applied === queued + 5);
    const voidConflict = (await status(terminalA, ownerA)).blocked;
    assert.equal(await putA.receipt(firstBatch), 'applied');
    assert.equal(await putA.receipt(reduceBatch), 'reduced');
    assert.equal(await putA.receipt(voidBatch), 'conflict');
    const centerBeforeVoid = await movements(receiverA, centerA);
    assert.equal(centerBeforeVoid.filter(record => record.note === nextBatch.note).length, 1);
    dropReviewReceipt = true;
    assert.equal((await retry(ownerA, { operationId: voidConflict.operationId, attempt: voidConflict.attempt,
      action: 'void', note: '实物未领用，作废原单' })).response.status, 200);
    await poll(() => status(terminalA, ownerA), (value) => value.voided === 1 && value.applied === queued + 5 && !value.pending);
    assert.equal(droppedReviewReceipts, 2);
    assert.equal(await putA.receipt(voidBatch), 'voided');
    assert.ok(transmittedReviews.length >= 4);
    assert.ok(transmittedReviews.every((review) => !('localGroup' in review)));
    const knownCenterRecords = new Set(centerBeforeVoid.map((record) => record.id));
    assert.deepEqual((await movements(receiverA, centerA)).filter((record) => !knownCenterRecords.has(record.id))
      .map((record) => [record.note, record.materialId, record.quantity]), []);
    assert.equal(await read(terminalA, ownerA, second), 3.0999);
    assert.equal(await read(receiverA, centerA, second), 0.0999);
    assert.equal(await read(receiverB, centerB, first), first.quantity - 2);
    await assertCorrection(voidOriginal.payload.transactionIds[0], 2, 2, '作废仓库登记');

    allowBaseline = true;
    await poll(() => read(terminalA, ownerA, second), (quantity) => quantity === 0.0999);
    await assertCorrection(reduceOriginal.payload.transactionIds[0], 2.3, 1.3999, '调减仓库登记');
    await assertCorrection(voidOriginal.payload.transactionIds[0], 2, 2, '作废仓库登记');
  } finally {
    await Promise.all(children.map(stopServer));
    if (relay) await new Promise((resolve) => { relay.close(resolve); relay.closeAllConnections(); });
    for (const dir of directories) await rm(dir, { recursive: true, force: true });
  }
});

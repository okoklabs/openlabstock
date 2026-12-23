import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { freePort, listenForTest } from '../scripts/test-http-port.mjs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { backup, DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import fc from 'fast-check';
import { hashPassword } from '../password.mjs';
import { CURRENT_SCHEMA_VERSION, openStorage } from '../storage.mjs';
import { makeStore } from './contracts/warehouse-store.mjs';
import { checkWarehouseConnection, readWarehousePairingCode } from '../src/server/warehouse-sync.mjs';
import {
  createInventoryUnitQrPayload,
  createMaterialQrPayload,
  inventoryTargetFromQrText,
  inventoryUnitIdFromQrText,
  materialIdFromQrText,
} from '../src/scripts/material-qr.mjs';
import { detectMobileKeyboard, measureMobileViewport } from '../src/scripts/mobile-viewport.mjs';
import { paginateRecords } from '../src/scripts/record-pagination.mjs';
import { terminalStateConfirmation } from '../src/scripts/inventory-operation.mjs';
import { inventoryExpiryInfo, normalizeExpiryDate, normalizeExpiryWarningDays } from '@openlabstock/core/domain/inventory/expiry';
import { warehouseReceiverContract } from './contracts/warehouse-receiver.mjs';
import { withTerminal } from './contracts/warehouse-terminal.mjs';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packageMetadata = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'));
const expectedVersion = packageMetadata.version;
let child;
let secondChild;
let dataDir;
let baseUrl;
let secondBaseUrl;
const requestTimeoutMs = 10_000;

async function fetchForTest(url, options = {}, timeoutMs = requestTimeoutMs) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new Error(`${options.method ?? 'GET'} ${url} failed: ${error.message}`, { cause: error });
  }
}

async function request(pathname, { method = 'GET', body, session, origin = baseUrl, requestHeaders = {} } = {}) {
  const response = await fetchForTest(`${origin}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(session?.cookie ? { Cookie: session.cookie } : {}),
      ...requestHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = response.headers.get('set-cookie');
  if (session && setCookie) session.cookie = setCookie.split(';')[0];
  const payload = await response.json();
  return { response, payload };
}

async function login(username, password, origin = baseUrl) {
  const session = { cookie: '' };
  const result = await request('/api/login', { method: 'POST', body: { username, password }, session, origin });
  assert.equal(result.response.status, 200, JSON.stringify(result.payload));
  return session;
}

async function startServer(origin, serverDataDir = dataDir, extraEnv = {}, nodeArgs = []) {
  const port = new URL(origin).port;
  const processHandle = spawn(process.execPath, [...nodeArgs, 'server.mjs'], {
    cwd: rootDir,
    env: {
      ...process.env,
      DATA_DIR: serverDataDir,
      PORT: String(port),
      HOST: '127.0.0.1',
      SQLITE_BUSY_TIMEOUT_MS: '2000',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let listening = false;
  processHandle.stdout.on('data', (chunk) => {
    output = (output + chunk).slice(-4000);
    listening ||= output.includes(`OpenLabStock is running at ${origin}`);
  });
  processHandle.stderr.on('data', (chunk) => { output = (output + chunk).slice(-4000); });
  processHandle.on('error', (error) => { output = (output + error.message).slice(-4000); });
  let lastError;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (!processHandle.pid || processHandle.exitCode !== null || processHandle.signalCode !== null) break;
    if (listening) {
      try {
        const response = await fetchForTest(`${origin}/api/health`, {}, 1_000);
        await response.arrayBuffer();
        if (response.ok) return processHandle;
      } catch (error) {
        lastError = error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await stopServer(processHandle);
  throw new Error(`测试服务器未启动 ${origin}${output ? `\n${output}` : ''}`, {
    cause: lastError?.cause?.cause ?? lastError,
  });
}

async function stopServer(processHandle) {
  if (!processHandle?.pid || processHandle.exitCode !== null || processHandle.signalCode !== null) return;
  const exited = new Promise((resolve) => processHandle.once('exit', resolve));
  processHandle.kill();
  await exited;
}

warehouseReceiverContract(test, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-warehouse-contract-'));
  let instance;
  t.after(async () => {
    await stopServer(instance);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const origin = `http://127.0.0.1:${await freePort()}`;
  instance = await startServer(origin, dir);
  const session = await login('admin', 'admin123', origin);
  const admin = (pathname, body) => request(pathname, { origin, session, method: body ? 'POST' : 'GET', body });
  const settings = await admin('/api/warehouse-sync/settings', { action: 'pairing-code', origin });
  assert.equal(settings.response.status, 200, JSON.stringify(settings.payload));
  assert.match(settings.payload.code, /^OLS1\./);
  const pairing = JSON.parse(Buffer.from(settings.payload.code.slice(5), 'base64url').toString());
  const member = (await admin('/api/bootstrap')).payload.members.find(({ username }) => username === 'student');
  assert.ok(member);
  return {
    pairing, member,
    async updateMember({ name, active }) {
      const statusChange = active !== undefined;
      const body = statusChange ? { active } : { username: member.username, role: 'member', name, groupId: member.groupId };
      const { response } = await request('/api/users/' + member.id + (statusChange ? '/status' : ''), {
        origin, session, method: 'PATCH', body,
      });
      assert.equal(response.status, 200);
    },
    async deviceRequest(pathname, { method, body, token = pairing.token }) {
      const { response, payload } = await request(pathname, { origin, method, body, requestHeaders: { Authorization: `Bearer ${token}` } });
      return { status: response.status, body: payload };
    },
    async seedMaterial(quantity) {
      const { response, payload } = await admin('/api/transactions', { type: 'in', materialName: `契约 ${randomUUID()}`, quantity });
      assert.equal(response.status, 201, JSON.stringify(payload));
      return payload.transaction.materialId;
    },
    async moveStock(materialId, type, quantity) {
      const { response } = await admin('/api/transactions', { type, materialId, quantity });
      return { status: response.status };
    },
    async readBalance(id) {
      const { response, payload } = await admin('/api/bootstrap');
      assert.equal(response.status, 200);
      return payload.materials.find((item) => item.id === id)?.quantity;
    },
    async readLedger(id) {
      const { response, payload } = await admin('/api/transactions?mode=export');
      assert.equal(response.status, 200);
      return payload.transactions.filter((entry) => entry.materialId === id);
    },
  };
});

test('团队工作台在登录前后使用同一托管配置，只为授权接收端显示配对', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-profile-'));
  let instance;
  t.after(async () => {
    await stopServer(instance);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const origin = `http://127.0.0.1:${await freePort()}`;
  instance = await startServer(origin, dir, {}, ['--import', './tests/fixtures/profile-runtime.mjs']);
  assert.equal((await request('/api/warehouse-sync/migrate', { origin, method: 'POST', body: {} })).response.status, 404);
  assert.deepEqual((await request('/api/warehouse-sync/baseline', { origin })).payload,
    { migrationAvailable: false, migrationReady: false });
  for (const path of ['/api/warehouse-sync/settings', '/api/shared/warehouse-sync/settings']) {
    const options = { origin, requestHeaders: { 'x-test-role': 'receiver' } };
    assert.equal((await request(path, options)).payload.canMigrate, false);
    const issue = action => request(path, { ...options, method: 'POST', body: { action } });
    assert.equal((await issue('migration-code')).response.status, 404);
    assert.equal((await issue('pairing-code')).payload.code, 'pairing-code');
  }
  const health = await request('/api/health', { origin });
  const settings = await request('/api/public-settings', { origin });
  assert.equal(settings.response.status, 200);
  assert.equal(settings.response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(settings.payload).sort(), ['build', 'settings', 'version']);
  assert.deepEqual(settings.payload.build, health.payload.build);
  assert.deepEqual(health.payload.build.deployment, { mode: 'hosted', auth: 'fine', storage: 'postgres' });
  assert.equal(health.payload.build.capabilities.backupRestore, false);
  assert.equal(health.payload.build.capabilities.warehouseTerminal, false);
  assert.equal((await request('/api/bootstrap', { origin })).response.status, 401);
  for (const role of ['member', 'receiver']) {
    const { payload, response } = await request('/api/bootstrap', { origin, requestHeaders: { 'x-test-role': role } });
    assert.equal(response.status, 200);
    assert.equal(payload.version, expectedVersion);
    assert.deepEqual(payload.build.deployment, health.payload.build.deployment);
    assert.equal(payload.build.capabilities.warehouseSync, role === 'receiver');
    assert.equal(payload.warehouseSettings, role === 'receiver' ? 'receiver' : undefined);
  }
});

test('托管迁入先授权后读包，拒绝指定团队、非业务字段和错误回执', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-profile-migration-'));
  const origin = 'http://127.0.0.1:' + await freePort();
  const instance = await startServer(origin, dir, { TEST_HOSTED_MIGRATION: '1' }, ['--import', './tests/fixtures/profile-runtime.mjs']);
  t.after(async () => {
    await stopServer(instance);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const settings = '/api/warehouse-sync/settings';
  const options = { origin, requestHeaders: { 'x-test-role': 'receiver' } };
  assert.equal((await request(settings, options)).payload.canMigrate, true);
  const issue = role => request(settings, { origin, requestHeaders: { 'x-test-role': role },
    method: 'POST', body: { action: 'migration-code' } });
  assert.equal((await issue('member')).response.status, 403);
  assert.equal((await issue('receiver')).payload.code, 'migration-code');
  const group = randomUUID();
  const baseline = {
    groups: [{ id: group, name: 'group', is_default: 1 }],
    members: [{ id: randomUUID(), name: 'user', group_id: group, active: 1, username: 'operator' }],
    inventory: { materials: [], inventory_units: [], inventory_statuses: [], inventory_unit_balances: [] },
  };
  const history = { transactions: [], inventory_events: [] };
  const pack = () => ({ baseline, history,
    digest: createHash('sha256').update(JSON.stringify([baseline, history])).digest('hex') });
  const pathName = '/api/warehouse-sync/migrate';
  const headers = { Authorization: 'Bearer fixture', 'X-Migration-Ticket': 'fixture' };
  const post = (body, extra = {}, suffix = '') => request(pathName + suffix, {
    origin, method: 'POST', requestHeaders: { ...headers, ...extra }, body,
  });
  assert.equal((await request(pathName, { origin, method: 'POST', body: {} })).response.status, 401);
  assert.equal((await post({}, { 'X-Migration-Ticket': 'other' })).response.status, 403);
  assert.equal((await post(pack(), { 'X-OKK-Team-Id': 'elsewhere' })).response.status, 400);
  assert.equal((await post(pack(), {}, '?teamSlug=elsewhere')).response.status, 400);
  baseline.members[0].role = 'admin';
  assert.equal((await post(pack())).response.status, 400);
  delete baseline.members[0].role;
  assert.equal((await post(pack(), { 'X-Migration-Ticket': 'mismatch' })).response.status, 409);
  const { gzipSync } = await import('node:zlib');
  const result = await fetchForTest(origin + pathName, {
    method: 'POST', headers: { ...headers, 'Content-Encoding': 'gzip', 'Content-Type': 'application/json' },
    body: gzipSync(JSON.stringify(pack())),
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await result.json(), { digest: pack().digest });
});

async function runNodeScript(script, env = {}, args = []) {
  const processHandle = spawn(process.execPath, [script, ...args], {
    cwd: rootDir,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  processHandle.stdout.on('data', (chunk) => { stdout += chunk; });
  processHandle.stderr.on('data', (chunk) => { stderr += chunk; });
  const exitCode = await new Promise((resolve) => processHandle.once('exit', resolve));
  return { exitCode, stdout, stderr };
}

before(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-api-'));
  baseUrl = `http://127.0.0.1:${await freePort()}`;
  secondBaseUrl = `http://127.0.0.1:${await freePort()}`;
  child = await startServer(baseUrl);
  secondChild = await startServer(secondBaseUrl);
});

after(async () => {
  await Promise.all([stopServer(child), stopServer(secondChild)]);
  await rm(dataDir, { recursive: true, force: true });
});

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
  return { dir, origin, seed, groupId, item, owner, member, settings, pair, warehouses, restart };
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

test('分仓联验：双机断网领用与调拨冲突，重启后复核原单并恢复两仓余额', { timeout: 75000 }, async t => {
  const { origin, owner, item, settings, warehouses, seed } = await scopedLab(t);
  const preview = await settings({ action: 'preview-allocation', warehouses });
  assert.equal((await settings({ action: 'confirm-allocation', warehouses, confirmation: preview.payload.digest })).response.status, 200);
  const site = async warehouseId => {
    const paired = await settings({ action: 'pair-device', warehouseId, name: 'Desk ' + warehouseId });
    return {
      pairing: readWarehousePairingCode(paired.payload.code),
      async deviceRequest(pathname, { method, body, token }) {
        const result = await request(pathname, { origin, method, body, requestHeaders: { Authorization: 'Bearer ' + token } });
        return { status: result.response.status, body: result.payload };
      },
    };
  };
  const transfer = async (fromId, toId) => {
    const result = await request('/api/warehouse-transfers', { origin, session: owner, method: 'POST',
      requestHeaders: { 'x-request-id': randomUUID() }, body: { materialId: item, fromId, toId, quantity: 0.5 } });
    assert.equal(result.response.status, 201);
  };
  const stock = async desk => (await desk.request('/api/bootstrap')).materials.find(m => m.id === item).quantity;
  const withdraw = async (desk, quantity) => {
    const member = seed.users[1];
    const password = randomUUID();
    await desk.request('/api/users/' + member.id + '/reset-password', { newPassword: password });
    const session = await desk.request('/api/login', { username: member.username, password }, '');
    await desk.request('/api/transactions', { type: 'out', materialId: item, quantity, counterparty: 'Lab' }, session, 201);
    assert.equal((await desk.status()).pending, 1);
  };
  const a = await site('a');
  const b = await site('b');
  await withTerminal(a, first => withTerminal(b, async second => {
    first.link.offline = second.link.offline = true;
    await Promise.all([withdraw(first, 1), withdraw(second, 2)]);
    await transfer('a', 'b');
    assert.deepEqual(await Promise.all([stock(first), stock(second)]), [0, 8]);
    second.link.dropNextApplied = true;
    first.link.offline = second.link.offline = false;
    const blocked = await first.until('first warehouse conflict', async () => (await first.status()).blocked);
    await second.until('second warehouse applied, reply lost', () => second.link.offline);
    assert.equal(first.link.receipts[0].balances[0].quantity, 0.5);
    await Promise.all([first.restart(), second.restart()]);
    assert.equal((await first.status()).blocked.operationId, blocked.operationId);
    assert.equal((await second.status()).pending, 1);
    second.link.offline = false;
    await second.until('second warehouse catches up', async () => (await second.status()).applied === 1 && await stock(second) === 8.5);
    assert.deepEqual(second.link.receipts[1], second.link.receipts[0]);
    assert.equal(await stock(first), 0);
    await transfer('b', 'a');
    await second.until('transfer alone refreshes other warehouse', async () => await stock(second) === 8);
    assert.equal(await stock(first), 0);
    await first.request('/api/warehouse/sync-retry', { operationId: blocked.operationId, attempt: blocked.attempt,
      action: 'retry', note: '已核对调拨退回和实际领用数量' });
    await first.until('original movement accepted', async () => (await first.status()).applied === 1);
    assert.equal(first.link.receipts.at(-1).operationId, blocked.operationId);
    const central = (await request('/api/bootstrap', { origin, session: owner })).payload;
    assert.equal(central.transactionTotal, 2);
    assert.equal(central.materials.find(m => m.id === item).quantity, 8);
    assert.deepEqual((await request('/api/warehouse-balances?materialId=' + item, { origin, session: owner })).payload.map(r => r.quantity), [0, 8]);
    assert.deepEqual(await Promise.all([stock(first), stock(second)]), [0, 8]);
  }));
});

test('手机可视视口平移时保持弹窗贴合输入法', () => {
  assert.deepEqual(measureMobileViewport(null, 844), { height: 844, offsetTop: 0 });
  assert.deepEqual(measureMobileViewport({ height: 320.2, offsetTop: 84.8 }, 844), { height: 321, offsetTop: 84 });
  assert.equal(detectMobileKeyboard({ mobile: true, focusedInsideModal: true, baselineHeight: 844, height: 321, offsetTop: 84 }), true);
  assert.equal(detectMobileKeyboard({ mobile: true, focusedInsideModal: true, baselineHeight: 844, height: 520, offsetTop: 0 }), true);
  assert.equal(detectMobileKeyboard({ mobile: true, focusedInsideModal: true, baselineHeight: 844, height: 844, offsetTop: 0 }), false);
  assert.equal(detectMobileKeyboard({ mobile: true, focusedInsideModal: false, baselineHeight: 844, height: 321, offsetTop: 84 }), false);
});

test('畸形 Cookie 不会把受保护 API 变成 500', async () => {
  const response = await fetch(`${baseUrl}/api/bootstrap`, { headers: { Cookie: 'labstock_session=%E0%A4%A' } });
  assert.equal(response.status, 401);
  const payload = await response.json();
  assert.equal(payload.error, '请先登录');
});

test('损坏的静态路径编码返回可行动的 400，而不是服务器错误', async () => {
  const response = await fetch(`${baseUrl}/%E0%A4%A`);
  assert.equal(response.status, 400);
  const payload = await response.json();
  assert.equal(payload.error, '请求路径无效');
});

test('静态路径中的控制字符不会进入文件系统', async () => {
  const response = await fetch(`${baseUrl}/%00`);
  assert.equal(response.status, 400);
  const payload = await response.json();
  assert.equal(payload.error, '请求路径无效');
});

test('已登录 API 路径片段的损坏编码返回 400，而不是 500', async () => {
  const admin = await login('admin', 'admin123');
  const response = await fetch(`${baseUrl}/api/stocktakes/%E0%A4%A`, { headers: { Cookie: admin.cookie } });
  assert.equal(response.status, 400);
  const payload = await response.json();
  assert.equal(payload.error, '请求路径无效');
});

test('健康接口不因损坏的 Host 头返回 500', async () => {
  const response = await fetch(`${baseUrl}/api/health`, { headers: { Host: '[' } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
});

test('JSON Content-Length 超限会在进入业务处理前返回 413', async () => {
  const response = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(5_000_001) },
    body: Buffer.alloc(5_000_001, 97),
  });
  assert.equal(response.status, 413);
  const payload = await response.json();
  assert.equal(payload.error, '请求内容过大');
});

test('记录分页按每页数量切分并修正越界页码', () => {
  const records = Array.from({ length: 125 }, (_, index) => ({ id: index + 1 }));
  const firstPage = paginateRecords(records, 1);
  assert.deepEqual(
    { page: firstPage.page, totalPages: firstPage.totalPages, from: firstPage.from, to: firstPage.to, length: firstPage.records.length },
    { page: 1, totalPages: 3, from: 1, to: 60, length: 60 },
  );

  const lastPage = paginateRecords(records, 99);
  assert.deepEqual(
    { page: lastPage.page, totalPages: lastPage.totalPages, from: lastPage.from, to: lastPage.to, length: lastPage.records.length },
    { page: 3, totalPages: 3, from: 121, to: 125, length: 5 },
  );

  const emptyPage = paginateRecords([], 2);
  assert.deepEqual(
    { page: emptyPage.page, totalPages: emptyPage.totalPages, from: emptyPage.from, to: emptyPage.to, records: emptyPage.records },
    { page: 1, totalPages: 1, from: 0, to: 0, records: [] },
  );
});

test('只有变更为终止不可用状态时要求二次确认', () => {
  const balance = { displayCode: '260807-2-3' };
  const unavailable = { name: '不可用', terminal: true };
  const pending = { name: '待清洁', terminal: false };
  const confirmation = terminalStateConfirmation('state_change', unavailable, balance);
  assert.deepEqual(confirmation, {
    title: '将库存标记为不可用？',
    message: '“260807-2-3”将变更为“不可用”。不可用库存不能继续登记使用；如需恢复，须由库存管理员修正状态。',
    confirmLabel: '确认标记不可用',
  });
  assert.equal(terminalStateConfirmation('state_change', pending, balance), null);
  assert.equal(terminalStateConfirmation('access_change', unavailable, balance), null);
  assert.equal(terminalStateConfirmation('state_change', unavailable, null), null);
});

test('库存有效期按日期校验并区分正常、临期和过期边界', () => {
  assert.equal(normalizeExpiryDate(''), '');
  assert.equal(normalizeExpiryDate('2026-08-31'), '2026-08-31');
  assert.throws(() => normalizeExpiryDate('2026-2-1'), /YYYY-MM-DD/);
  assert.throws(() => normalizeExpiryDate('2026-02-30'), /日期无效/);
  const noon = Date.UTC(2026, 7, 31, 12);
  assert.deepEqual(inventoryExpiryInfo('2026-08-31', noon), { status: 'expiring', daysRemaining: 0, expiryDate: '2026-08-31' });
  assert.equal(inventoryExpiryInfo('2026-09-30', noon).status, 'expiring');
  assert.equal(inventoryExpiryInfo('2026-10-01', noon).status, 'normal');
  assert.equal(inventoryExpiryInfo('2026-09-08', noon, 7).status, 'normal');
  assert.equal(inventoryExpiryInfo('2026-09-07', noon, 7).status, 'expiring');
  assert.equal(inventoryExpiryInfo('2026-11-29', noon, 90).status, 'expiring');
  assert.equal(inventoryExpiryInfo('', noon, 90).status, 'none');
  assert.equal(inventoryExpiryInfo('2026-08-30', noon).status, 'expired');
  assert.equal(inventoryExpiryInfo('2026-08-31', Date.UTC(2026, 8, 1)).status, 'expired');
  assert.equal(normalizeExpiryWarningDays(undefined), 30);
  assert.equal(normalizeExpiryWarningDays('7'), 7);
  assert.throws(() => normalizeExpiryWarningDays(7.5), /整数/);
  assert.throws(() => normalizeExpiryWarningDays(3651), /0-3650/);
});

test('完整流水响应保留成员 UUID，供“我的记录”稳定筛选', async () => {
  const session = await login('student', 'demo123');
  const bootstrap = await request('/api/bootstrap', { session });
  const records = await request('/api/transactions?includeInventoryEvents=1', { session });
  assert.equal(records.response.status, 200);
  assert.equal(records.payload.total, records.payload.transactions.length);
  assert.equal(records.payload.eventTotal, records.payload.inventoryEvents.length);
  assert.ok(records.payload.transactions.every((record) => typeof record.userId === 'string' && record.userId.length > 0));
  assert.ok(records.payload.transactions.some((record) => record.userId === bootstrap.payload.user.id));
  assert.ok((records.payload.inventoryEvents ?? []).every((event) => typeof event.userId === 'string' && event.userId.length > 0));
  assert.ok(records.payload.transactions.every((record, index, all) => index === 0 || all[index - 1].occurredAt >= record.occurredAt));
  assert.ok(records.payload.inventoryEvents.every((event, index, all) => index === 0 || all[index - 1].occurredAt >= event.occurredAt));
});

test('完整导出在同一数据库快照中返回库存、统计和流水', async () => {
  const session = await login('student', 'demo123');
  const exported = await request('/api/transactions?mode=export', { session });
  assert.equal(exported.response.status, 200, JSON.stringify(exported.payload));
  assert.ok(!Number.isNaN(new Date(exported.payload.exportedAt).valueOf()));
  assert.equal(exported.payload.total, exported.payload.transactions.length);
  assert.equal(exported.payload.eventTotal, exported.payload.inventoryEvents.length);
  assert.ok(Array.isArray(exported.payload.materials));
  assert.ok(Array.isArray(exported.payload.materialStats));
  assert.ok(Array.isArray(exported.payload.inventorySummaries));
  assert.ok(Array.isArray(exported.payload.inventoryUnits));
  assert.ok(Array.isArray(exported.payload.expiryAlerts));
  assert.ok(Array.isArray(exported.payload.groups));
  assert.ok(Array.isArray(exported.payload.directory));
  assert.ok(exported.payload.transactions.every((record, index, all) => (
    index === 0 || all[index - 1].occurredAt > record.occurredAt
      || (all[index - 1].occurredAt === record.occurredAt && all[index - 1].id > record.id)
  )));
});

test('记录导出按起止时间、类型和本人范围筛选', async () => {
  const exportDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-export-range-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  let exportServer;
  try {
    exportServer = await startServer(origin, exportDataDir);
    const owner = await login('admin', 'admin123', origin);
    const member = await login('student', 'demo123', origin);
    const material = await request('/api/transactions', {
      method: 'POST', session: owner, origin,
      body: { type: 'in', materialName: '时间范围导出耗材', category: '测试', unit: '盒', quantity: 5, occurredAt: '2026-01-10T12:00:00.000Z' },
    });
    assert.equal(material.response.status, 201, JSON.stringify(material.payload));
    const materialId = material.payload.material.id;
    const boundedInbound = await request('/api/transactions', {
      method: 'POST', session: owner, origin,
      body: { type: 'in', materialId, quantity: 4, occurredAt: '2026-08-10T12:00:00.000Z' },
    });
    assert.equal(boundedInbound.response.status, 201, JSON.stringify(boundedInbound.payload));
    const boundedOutbound = await request('/api/transactions', {
      method: 'POST', session: owner, origin,
      body: { type: 'out', materialId, quantity: 1, occurredAt: '2026-08-11T12:00:00.000Z' },
    });
    assert.equal(boundedOutbound.response.status, 201, JSON.stringify(boundedOutbound.payload));
    const memberInbound = await request('/api/transactions', {
      method: 'POST', session: member, origin,
      body: { type: 'in', materialId, quantity: 2, occurredAt: '2026-08-12T12:00:00.000Z' },
    });
    assert.equal(memberInbound.response.status, 201, JSON.stringify(memberInbound.payload));

    const range = 'from=2026-08-10T00:00:00.000Z&to=2026-08-12T23:59:59.999Z';
    const all = await request(`/api/transactions?mode=export&${range}`, { session: owner, origin });
    assert.equal(all.response.status, 200, JSON.stringify(all.payload));
    assert.equal(all.payload.transactions.length, 3);
    assert.ok(all.payload.transactions.every((record) => record.occurredAt >= '2026-08-10T00:00:00.000Z' && record.occurredAt <= '2026-08-12T23:59:59.999Z'));

    const outbound = await request(`/api/transactions?mode=export&${range}&type=out`, { session: owner, origin });
    assert.equal(outbound.response.status, 200, JSON.stringify(outbound.payload));
    assert.equal(outbound.payload.transactions.length, 1);
    assert.equal(outbound.payload.transactions[0].type, 'out');
    assert.equal((await request(`/api/transactions?mode=export&${range}&type=inventory_event`, { session: owner, origin })).payload.transactions.length, 0);

    const mine = await request(`/api/transactions?mode=export&${range}&scope=mine`, { session: member, origin });
    assert.equal(mine.response.status, 200, JSON.stringify(mine.payload));
    assert.equal(mine.payload.transactions.length, 1);
    assert.equal(mine.payload.transactions[0].userName, '周子涵');
    const invalid = await request('/api/transactions?mode=export&from=2026-08-12T00:00:00.000Z&to=2026-08-10T00:00:00.000Z', { session: owner, origin });
    assert.equal(invalid.response.status, 400);
    assert.match(invalid.payload.error, /不能晚于/);
  } finally {
    await stopServer(exportServer);
    await rm(exportDataDir, { recursive: true, force: true });
  }
});

test('数量账本：小数分次出库、超量冲销和单位变更', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'labstock-decimal-'));
  const origin = 'http://127.0.0.1:' + await freePort();
  const instance = await startServer(origin, dir);
  t.after(async () => {
    await stopServer(instance);
    await rm(dir, { recursive: true, force: true });
  });
  const session = await login('admin', 'admin123', origin);
  const post = (body) => request('/api/transactions', { origin, session, method: 'POST', body });
  const correct = (id, quantity) => request(`/api/transactions/${id}/correction`, {
    origin, session, method: 'POST', body: { reason: '核对实物', quantity },
  });
  await t.test('登记以选中的 UUID 为准，不会因同名或失效引用记到其他耗材', async () => {
    const first = await post({ type: 'in', materialName: '甲库存', quantity: 5 });
    const second = await post({ type: 'in', materialName: '乙库存', quantity: 5 });
    assert.equal(first.response.status, 201);
    assert.equal(second.response.status, 201);
    const materialId = second.payload.material.id;
    const receipt = await post({ type: 'out', materialId, materialName: '甲库存', quantity: 1 });
    assert.equal(receipt.response.status, 201);
    assert.equal(receipt.payload.transaction.materialId, materialId);
    const staleId = randomUUID();
    for (const [type, materialName] of [['out', '甲库存'], ['in', '甲库存'], ['in', '不应创建的档案']]) {
      const rejected = await post({ type, materialId: staleId, materialName, quantity: 1 });
      assert.equal(rejected.response.status, 404);
    }
    const { payload } = await request('/api/bootstrap', { origin, session });
    assert.equal(payload.materials.find((item) => item.id === first.payload.material.id).quantity, 5);
    assert.equal(payload.materials.find((item) => item.id === materialId).quantity, 4);
    assert.equal(payload.materials.some((item) => item.name === '不应创建的档案'), false);
  });
  await t.test('0.3 分两次扣完后可以冲销并恢复余额', async () => {
    const initial = await post({ type: 'in', materialName: '分装用量', quantity: 0.3 });
    const materialId = initial.payload.material.id;
    assert.equal((await post({ type: 'out', materialId, quantity: 0.1 })).response.status, 201);
    const last = await post({ type: 'out', materialId, quantity: 0.2 });
    assert.equal(last.response.status, 201, last.payload.error);
    assert.equal(last.payload.material.quantity, 0);
    assert.equal((await correct(last.payload.transaction.id)).payload.material.quantity, 0.2);
  });
  await t.test('不允许冲销超过原单的小数数量', async () => {
    const initial = await post({ type: 'in', materialName: '耗材计量', quantity: 2 });
    const out = await post({ type: 'out', materialId: initial.payload.material.id, quantity: 1 });
    assert.equal((await correct(out.payload.transaction.id, 1.0000000001)).response.status, 400);
    assert.equal((await correct(out.payload.transaction.id, 1)).payload.material.quantity, 2);
  });
  await t.test('微量盘差需要原因且列表、详情、调整流水一致', async () => {
    const initial = await post({ type: 'in', materialName: '微量盘差', quantity: 1 });
    const materialId = initial.payload.material.id;
    const { payload: { stocktake } } = await request('/api/stocktakes', {
      origin, session, method: 'POST', body: { title: '微量差异', materialId },
    });
    const url = `/api/stocktakes/${stocktake.id}`;
    const count = (reason) => request(`${url}/items/${stocktake.items[0].id}`, {
      origin, session, method: 'PATCH', body: { countedQuantity: 0.9999999999, reason },
    });
    assert.equal((await count('')).response.status, 400);
    assert.equal((await count('复核')).payload.stocktake.differenceCount, 1);
    const list = await request('/api/stocktakes', { origin, session });
    assert.equal(list.payload.stocktakes.find((item) => item.id === stocktake.id).differenceCount, 1);
    assert.equal((await request(`${url}/complete`, { origin, session, method: 'POST', body: {} })).response.status, 200);
    const { payload } = await request('/api/bootstrap', { origin, session });
    assert.equal(payload.materials.find((item) => item.id === materialId).quantity, 0.9999999999);
    const adjustments = payload.transactions.filter((item) => item.materialId === materialId && item.type === 'out');
    assert.deepEqual(adjustments.map((item) => item.quantity), [1e-10]);
  });
  await t.test('盘点期间即使只有微量出库也不能覆盖新余额', async () => {
    const initial = await post({ type: 'in', materialName: '微量称重', quantity: 1 });
    const materialId = initial.payload.material.id;
    const { payload: { stocktake } } = await request('/api/stocktakes', {
      origin, session, method: 'POST', body: { title: '微量盘点', materialId },
    });
    const url = `/api/stocktakes/${stocktake.id}`;
    const count = await request(`${url}/items/${stocktake.items[0].id}`, {
      origin, session, method: 'PATCH', body: { countedQuantity: 0.8, reason: '实盘' },
    });
    assert.equal(count.response.status, 200);
    assert.equal((await post({ type: 'out', materialId, quantity: 1e-10 })).response.status, 201);
    const complete = await request(`${url}/complete`, { origin, session, method: 'POST', body: {} });
    assert.equal(complete.response.status, 409);
    assert.match(complete.payload.error, /盘点期间库存/);
    const { payload } = await request('/api/bootstrap', { origin, session });
    assert.equal(payload.materials.find((item) => item.id === materialId).quantity, 0.9999999999);
    assert.equal(payload.transactions.filter((item) => item.materialId === materialId).length, 2);
  });
  await t.test('单位变更后不把旧单位的出库加回新库存', async () => {
    const name = '盒装试纸';
    const initial = await post({ type: 'in', materialName: name, quantity: 1, unit: '盒' });
    const materialId = initial.payload.material.id;
    const out = await post({ type: 'out', materialId, quantity: 1 });
    const { payload: { stocktake } } = await request('/api/stocktakes', {
      origin, session, method: 'POST', body: { title: '按盒清点', materialId },
    });
    const url = `/api/stocktakes/${stocktake.id}`;
    assert.equal((await request(`${url}/items/${stocktake.items[0].id}`, {
      origin, session, method: 'PATCH', body: { countedQuantity: 2, reason: '实盘' },
    })).response.status, 200);
    const edit = await request(`/api/materials/${materialId}`, { origin, session, method: 'PATCH',
      body: { name, category: '未分类', unit: '片', safetyStock: 0 } });
    assert.equal(edit.response.status, 200, edit.payload.error);
    const result = await correct(out.payload.transaction.id);
    assert.equal(result.response.status, 409);
    assert.match(result.payload.error, /单位/);
    const complete = await request(`${url}/complete`, { origin, session, method: 'POST', body: {} });
    assert.equal(complete.response.status, 409);
    assert.match(complete.payload.error, /单位/);
    const { payload } = await request('/api/bootstrap', { origin, session });
    assert.equal(payload.materials.find((item) => item.id === materialId).quantity, 0);
    assert.equal(payload.transactions.filter((item) => item.materialId === materialId).length, 2);
  });
});

test('随机混合登记、导入和盘点逐步核对余额、整批回滚和历史流水', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'labstock-ledger-'));
  const origin = 'http://127.0.0.1:' + await freePort();
  let instance;
  try {
    instance = await startServer(origin, dir, { WAREHOUSE_TERMINAL: '1' });
    const session = await login('admin', 'admin123', origin);
    const kiosk = { cookie: '' };
    const call = async (url, body, status = 200, method = body ? 'POST' : 'GET', requestHeaders) => {
      const actor = ['warehouse/identify', 'warehouse/register'].includes(url) ? kiosk : session;
      const result = await request('/api/' + url, { origin, session: actor, method, body, requestHeaders });
      assert.equal(result.response.status, status, url + ': ' + result.payload.error);
      return result.payload;
    };
    const badge = await call('warehouse/badge', { action: 'view' });
    const operation = fc.record({ kind: fc.constantFrom('in', 'out', 'batch', 'import', 'stocktake'),
      index: fc.integer({ min: 0, max: 1 }), quantity: fc.integer({ min: 1, max: 12 }) });
    let run = 0;
    await fc.assert(fc.asyncProperty(fc.array(operation, { minLength: 6, maxLength: 10 }), async (steps) => {
      const ids = [];
      const names = ['甲', '乙'].map((suffix) => '守恒测试' + run + suffix);
      run++;
      for (const name of names) {
        ids.push((await call('materials', { name, category: '测试', unit: '盒', trackingMode: 'quantity' }, 201)).material.id);
      }
      const balances = [0, 0];
      const history = new Map();
      for (const { kind, index, quantity } of steps) {
        const materialId = ids[index];
        const delta = [0, 0];
        const adjustment = kind === 'import' || kind === 'stocktake';
        if (kind === 'batch') {
          const { sessionId } = await call('warehouse/identify', { code: badge.code });
          const lines = ids.map((id, i) => ({ id, kind: 'material', quantity: i === index ? quantity : 1 }));
          const valid = lines.every((line, i) => balances[i] >= line.quantity);
          await call('warehouse/register', { requestId: randomUUID(), type: 'out', counterparty: '实验室', lines },
            valid ? 201 : 409, 'POST', { 'X-Warehouse-Session': sessionId });
          if (valid) lines.forEach((line, i) => { delta[i] = -line.quantity; });
        } else if (adjustment) {
          const target = quantity - 1;
          delta[index] = target - balances[index];
          if (kind === 'import') {
            await call('import', { rows: [{ name: names[index], category: '测试', quantity: target, unit: '盒', safetyStock: 0 }] });
          } else {
            const { stocktake } = await call('stocktakes', { title: '随机盘点', materialId }, 201);
            const url = 'stocktakes/' + stocktake.id;
            await call(url + '/items/' + stocktake.items[0].id, { countedQuantity: target, reason: '实盘', resolutionNote: '已复核' }, 200, 'PATCH');
            await call(url + '/complete', {});
          }
        } else {
          const valid = kind === 'in' || quantity <= balances[index];
          await call('transactions', { materialId, type: kind, quantity, counterparty: '实验室' }, valid ? 201 : 409);
          if (valid) delta[index] = kind === 'in' ? quantity : -quantity;
        }
        const { materials } = await call('bootstrap');
        const { transactions } = await call('transactions?mode=export');
        for (const [i, id] of ids.entries()) {
          balances[i] += delta[i];
          assert.ok(balances[i] >= 0);
          assert.equal(materials.find((m) => m.id === id).quantity, balances[i]);
          const rows = transactions.filter((row) => row.materialId === id);
          const fresh = rows.filter((row) => !history.has(row.id));
          assert.deepEqual(fresh.map((row) => [row.type, row.quantity, row.sourceType]), delta[i] === 0 ? [] :
            [[delta[i] > 0 ? 'in' : 'out', Math.abs(delta[i]), adjustment ? 'inventory_adjustment' : 'manual']]);
          for (const row of fresh) history.set(row.id, row);
        }
        const byId = new Map(transactions.filter((row) => ids.includes(row.materialId)).map((row) => [row.id, row]));
        assert.deepEqual(byId, history);
      }
    }), { numRuns: 8, examples: [[[
      { kind: 'in', index: 0, quantity: 2 },
      { kind: 'batch', index: 1, quantity: 1 }, // 第二行库存不足，首行也不能扣减
      { kind: 'import', index: 1, quantity: 3 },
      { kind: 'batch', index: 1, quantity: 2 },
      { kind: 'stocktake', index: 0, quantity: 2 }, // 实盘与账面相同
      { kind: 'out', index: 0, quantity: 2 },
    ]]] });
  } finally {
    if (instance) await stopServer(instance);
    await rm(dir, { recursive: true, force: true });
  }
});

test('仓库登记隔离身份、复用旧标签、整批回滚并在重启后防重', async () => {
  const warehouseDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-warehouse-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  let process;
  const kiosk = { cookie: '' };
  let kioskSessionId = '';
  const call = (pathname, body, sessionId = kioskSessionId) => request(`/api/warehouse/${pathname}`, {
    session: kiosk, origin, requestHeaders: { 'X-Warehouse-Session': sessionId },
    body, method: body ? 'POST' : 'GET',
  });
  try {
    assert.equal((await request('/api/warehouse/status')).response.status, 404);
    process = await startServer(origin, warehouseDataDir, { WAREHOUSE_TERMINAL: '1' });
    assert.equal((await request('/api/warehouse/status', { origin, requestHeaders: { Forwarded: 'host=example.test' } })).response.status, 404);
    const owner = await login('admin', 'admin123', origin);
    const member = await login('student', 'demo123', origin);
    const user = (await request('/api/bootstrap', { session: member, origin })).payload.user;
    const ownerId = (await request('/api/bootstrap', { session: owner, origin })).payload.user.id;
    const card = '0001280475';
    const manageCard = (body, session = owner) => request('/api/warehouse/card', { body, session, origin, method: 'POST' });
    const bind = { userId: user.id, action: 'bind', card };
    assert.equal((await manageCard(bind, member)).response.status, 403);
    assert.equal((await manageCard({ ...bind, card: Number(card) })).response.status, 400);
    assert.deepEqual((await manageCard(bind)).payload, { cardBound: true });
    assert.equal((await manageCard({ ...bind, userId: ownerId })).response.status, 409);
    assert.equal((await call('identify', { code: card.slice(3) })).response.status, 401);
    const setup = { userId: user.id, action: 'view' };
    const manage = (body, session = owner) => request('/api/warehouse/badge', { body, session, origin, method: 'POST' });
    assert.equal((await manage(setup, member)).response.status, 403);
    assert.equal((await manage({ action: 'view' }, {})).response.status, 403);
    const initialStatus = await request('/api/warehouse/credentials', { session: member, origin });
    assert.deepEqual(initialStatus.payload, { name: user.name, badgeStatus: 'ready', cardBound: true });
    const [issued, concurrent] = await Promise.all([manage({ action: 'view' }, member), manage(setup)]);
    assert.equal(issued.response.status, 200, JSON.stringify(issued.payload));
    assert.match(issued.payload.code, /^OLS1[A-F0-9]{32}$/);
    assert.deepEqual(concurrent.payload, issued.payload);
    assert.equal(issued.response.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await manage({ action: 'view' }, member)).payload, issued.payload);
    assert.equal((await request('/api/warehouse/credentials', { session: member, origin, requestHeaders: { Forwarded: 'host=example.test' } })).response.status, 404);
    assert.equal((await request(`/api/warehouse/credentials?userId=${ownerId}`, { session: member, origin })).response.status, 403);
    const groupId = (await request('/api/bootstrap', { session: owner, origin })).payload.groups[0].id;
    for (const [username, role] of [['warehouse_admin', 'admin'], ['warehouse_inventory', 'inventory']]) {
      const created = await request('/api/users', { session: owner, origin, method: 'POST',
        body: { username, name: username, groupId, role, password: 'fixture-password' } });
      assert.equal(created.response.status, 201, JSON.stringify(created.payload));
    }
    const peer = await login('warehouse_admin', 'fixture-password', origin);
    const inventoryAdmin = await login('warehouse_inventory', 'fixture-password', origin);
    assert.equal((await manage({ ...setup, userId: ownerId }, peer)).response.status, 403);
    assert.equal((await manage({ ...setup, action: 'replace', userId: ownerId }, peer)).response.status, 403);
    assert.equal((await manageCard({ ...bind, userId: ownerId }, peer)).response.status, 403);
    assert.equal((await manage(setup, inventoryAdmin)).response.status, 403);
    assert.equal((await manageCard(bind, inventoryAdmin)).response.status, 403);
    assert.equal((await manage({ action: 'view' }, inventoryAdmin)).response.status, 200);
    assert.deepEqual((await manage(setup, peer)).payload, issued.payload);
    const peerDirectory = await request('/api/warehouse/members', { session: peer, origin });
    assert.ok(peerDirectory.payload.members.find((entry) => entry.id === user.id));
    assert.ok(!peerDirectory.payload.members.some((entry) => entry.id === ownerId || entry.username === 'warehouse_admin'));
    const identify = async (body) => {
      const result = await call('identify', body);
      assert.equal(result.response.status, 200, JSON.stringify(result.payload));
      kioskSessionId = result.payload.sessionId;
      assert.equal(result.payload.name, user.name);
      assert.ok(result.payload.group);
    };
    await identify({ code: card });
    assert.equal((await request('/api/bootstrap', { session: kiosk, origin })).response.status, 401);
    assert.equal((await call('members')).response.status, 403);
    const before = (await request('/api/bootstrap', { session: owner, origin })).payload;
    assert.equal(before.warehouseCredentials, true);
    for (const payload of [before, peerDirectory.payload, (await request('/api/warehouse/credentials', { session: member, origin })).payload]) {
      assert.ok(!JSON.stringify(payload).includes(issued.payload.code));
    }
    const basic = before.materials.find((item) => item.trackingMode === 'quantity' && item.quantity > 2);
    const tracked = await request('/api/materials', {
      body: { name: '仓库验收批次', category: '测试', unit: '盒', trackingMode: 'tracked' }, session: owner, origin, method: 'POST',
    });
    assert.equal(tracked.response.status, 201);
    const materialId = tracked.payload.material.id;
    const inventory = await request(`/api/inventory-units?materialId=${materialId}`, { session: owner, origin });
    const statusId = inventory.payload.statuses.find((status) => status.code === 'new').id;
    const unit = await request('/api/inventory-units', {
      body: { materialId, unitType: 'lot', label: '验收盒', balances: [{ statusId, accessScope: 'shared', quantity: 2 }] },
      session: owner, origin, method: 'POST',
    });
    assert.equal(unit.response.status, 201, JSON.stringify(unit.payload));
    const unitId = unit.payload.unit.id;
    const other = await request('/api/inventory-units', {
      body: { materialId, unitType: 'lot', label: '第二盒', balances: [{ statusId, accessScope: 'shared', quantity: 3 }] },
      session: owner, origin, method: 'POST',
    });
    assert.equal(other.response.status, 201);
    const otherId = other.payload.unit.id;
    const label = (target) => `items?code=${encodeURIComponent(`https://former-inventory.example.test/?${target}`)}`;
    assert.equal((await call(label(`material=${basic.id}`))).payload.items[0].id, basic.id);
    assert.equal((await call(label(`unit=${unitId}`))).payload.items[0].choices[0].quantity, 2);
    assert.equal((await call(label(`material=${randomUUID()}`))).response.status, 404);
    const batch = { requestId: randomUUID(), type: 'out', counterparty: '测试仓', note: '', lines: [
      { id: basic.id, quantity: 1, kind: 'material' },
      { id: unitId, kind: 'unit', quantity: 3, statusId, accessScope: 'shared', positionCode: '' },
    ] };
    const rejected = await call('register', batch);
    assert.equal(rejected.response.status, 409, JSON.stringify(rejected.payload));
    assert.equal((await call(label(`material=${basic.id}`))).payload.items[0].quantity, basic.quantity);
    assert.equal((await call('register', { ...batch, lines: [batch.lines[0], batch.lines[0]] })).response.status, 400);
    batch.lines[1].quantity = 1;
    const staleSessionId = kioskSessionId;
    await identify({ username: 'student', password: 'demo123' });
    assert.equal((await call('register', batch, staleSessionId)).response.status, 401);
    const observer = new DatabaseSync(path.join(warehouseDataDir, 'labstock.sqlite'));
    try {
      observer.exec(`
        CREATE TRIGGER guard_unit BEFORE DELETE ON inventory_units BEGIN SELECT RAISE(ABORT, 'unexpected unit rebuild'); END;
        CREATE TRIGGER guard_status BEFORE DELETE ON inventory_statuses BEGIN SELECT RAISE(ABORT, 'unexpected status rebuild'); END;
        CREATE TRIGGER guard_balance BEFORE DELETE ON inventory_unit_balances BEGIN SELECT RAISE(ABORT, 'unexpected balance rebuild'); END;
      `);
    } finally { observer.close(); }
    batch.lines.push({ ...batch.lines[1], id: otherId, quantity: 4 });
    assert.equal((await call('register', batch)).response.status, 409);
    assert.equal((await call(label(`unit=${unitId}`))).payload.items[0].choices[0].quantity, 2);
    batch.lines[2].quantity = 2;
    const results = await Promise.all([call('register', batch), call('register', batch)]);
    assert.deepEqual(results.map(({ response }) => response.status).sort(), [200, 201]);
    assert.deepEqual(results[0].payload, results[1].payload);
    assert.equal(results[0].payload.transactionIds.length, 3);
    assert.equal((await call(label(`unit=${unitId}`))).payload.items[0].choices[0].quantity, 1);
    assert.equal((await call(label(`unit=${otherId}`))).payload.items[0].choices[0].quantity, 1);
    const after = await request('/api/bootstrap', { session: owner, origin });
    assert.equal(after.payload.materials.find(item => item.id === materialId).quantity, 2);

    await stopServer(process);
    process = await startServer(origin, warehouseDataDir, { WAREHOUSE_TERMINAL: '1' });
    assert.equal((await call('register', batch)).response.status, 401);
    await identify({ code: card });
    assert.equal((await call('touch', {})).response.status, 200);
    await identify({ code: issued.payload.code });
    assert.deepEqual((await manage({ action: 'view' }, member)).payload, issued.payload);
    assert.deepEqual((await call('register', batch)).payload, results[0].payload);
    assert.equal((await call(label(`material=${basic.id}`))).payload.items[0].quantity, basic.quantity - 1);
    assert.equal((await call('register', { ...batch, counterparty: '不同去向' })).response.status, 409);
    const replacement = await manage({ ...setup, action: 'replace' });
    assert.equal(replacement.response.status, 200);
    assert.notEqual(replacement.payload.code, issued.payload.code);
    assert.equal((await call('touch', {})).response.status, 401);
    assert.equal((await call('identify', { code: issued.payload.code })).response.status, 401);
    await identify({ code: replacement.payload.code });
    assert.equal((await manage({ ...setup, action: 'revoke' })).response.status, 200);
    assert.equal((await call('touch', {})).response.status, 401);
    assert.deepEqual((await manage({ action: 'view' }, member)).payload, { badgeStatus: 'revoked' });
    assert.equal((await call('identify', { code: replacement.payload.code })).response.status, 401);
    const reactivated = await manage({ ...setup, action: 'replace' });
    assert.equal(reactivated.payload.badgeStatus, 'active');
    assert.notEqual(reactivated.payload.code, replacement.payload.code);

    await identify({ code: card });
    const newCard = '00D2-B3-99';
    assert.deepEqual((await manageCard({ ...bind, card: newCard })).payload, { cardBound: true });
    assert.equal((await call('touch', {})).response.status, 401);
    assert.equal((await call('identify', { code: card })).response.status, 401);
    await identify({ code: newCard });
    assert.deepEqual((await manageCard({ userId: user.id, action: 'unbind' })).payload, { cardBound: false });
    assert.equal((await call('touch', {})).response.status, 401);
    assert.equal((await call('identify', { code: newCard })).response.status, 401);
    assert.equal((await manageCard(bind)).response.status, 200);
    await identify({ code: card });
    const audit = await request('/api/audit-logs?mode=export&type=user', { session: owner, origin });
    assert.match(JSON.stringify(audit.payload), /warehouse\.card_bind/);
    assert.doesNotMatch(JSON.stringify(audit.payload), /0001280475|00D2-B3-99/);
    assert.doesNotMatch(JSON.stringify(audit.payload), /OLS1[A-F0-9]{32}/);
    const disable = await request(`/api/users/${user.id}/status`, { method: 'PATCH', session: owner, origin, body: { active: false } });
    assert.equal(disable.response.status, 200);
    assert.equal((await call('touch', {})).response.status, 401);
    assert.equal((await call('identify', { code: card })).response.status, 401);
  } finally {
    await stopServer(process);
    await rm(warehouseDataDir, { recursive: true, force: true });
  }
});

test('旧版仓库个人码迁移仍可扫描，换机丢失显示密钥不自动更换凭证', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warehouse-badge-schema-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  const start = () => startServer(origin, dir, { WAREHOUSE_TERMINAL: '1' });
  let process;
  let db;
  try {
    process = await start();
    const owner = await login('admin', 'admin123', origin);
    const member = await login('student', 'demo123', origin);
    const { user } = (await request('/api/bootstrap', { origin, session: member })).payload;
    const badgeCall = (action, userId, session = member) => request('/api/warehouse/badge', {
      origin, method: 'POST', session, body: { action, userId },
    });
    const scan = (code) => request('/api/warehouse/identify', { origin, method: 'POST', body: { code } });
    const code = 'OLS1' + randomBytes(16).toString('hex').toUpperCase();
    await stopServer(process);
    process = undefined;
    db = new DatabaseSync(path.join(dir, 'labstock.sqlite'));
    db.exec(`ALTER TABLE warehouse_badges DROP COLUMN nonce;
      ALTER TABLE warehouse_badges DROP COLUMN revoked;
      UPDATE metadata SET value = '20' WHERE key = 'schema_version';`);
    db.prepare('INSERT INTO warehouse_badges VALUES (?, ?)').run(user.id, createHash('sha256').update(code).digest('hex'));
    db.close();
    db = undefined;
    process = await start();
    assert.deepEqual((await badgeCall('view')).payload, { badgeStatus: 'legacy' });
    assert.equal((await scan(code)).response.status, 200);
    const replacement = (await badgeCall('replace', user.id, owner)).payload.code;
    assert.match(replacement, /^OLS1[A-F0-9]{32}$/);
    assert.equal((await scan(code)).response.status, 401);
    assert.equal((await scan(replacement)).response.status, 200);
    await stopServer(process);
    process = undefined;
    await rename(path.join(dir, 'warehouse-badge.key'), path.join(dir, 'fixture-key-away'));
    process = await start();
    assert.deepEqual((await badgeCall('view')).payload, { badgeStatus: 'legacy' });
    assert.equal((await scan(replacement)).response.status, 200);
  } finally {
    db?.close();
    await stopServer(process);
    await rm(dir, { recursive: true, force: true });
  }
});

test('所有者在界面配对并初始化空白登记机，断线登记后自动补传', async () => {
  const centerOrigin = `http://127.0.0.1:${await freePort()}`;
  const terminalOrigin = `http://127.0.0.1:${await freePort()}`;
  const centerDir = await mkdtemp(path.join(os.tmpdir(), 'ols-ui-center-'));
  const terminalDir = await mkdtemp(path.join(os.tmpdir(), 'ols-ui-terminal-'));
  const env = { NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', WAREHOUSE_TERMINAL: '1', INITIAL_ADMIN_PASSWORD: 'test-terminal-password' };
  const settings = '/api/warehouse-sync/settings';
  let center;
  let terminal;
  const send = (origin, session, pathname, body, requestHeaders = {}) => request(pathname, {
    origin, session, requestHeaders, method: body ? 'POST' : 'GET', body,
  });
  try {
    center = await startServer(centerOrigin, centerDir);
    terminal = await startServer(terminalOrigin, terminalDir, env);
    const centerOwner = await login('admin', 'admin123', centerOrigin);
    const centerMember = await login('student', 'demo123', centerOrigin);
    const terminalOwner = await login('warehouse-admin', env.INITIAL_ADMIN_PASSWORD, terminalOrigin);
    assert.equal((await send(centerOrigin, centerMember, settings)).response.status, 403);
    assert.equal((await send(terminalOrigin, terminalOwner, settings, undefined, { 'X-Forwarded-For': '127.0.0.1' })).response.status, 403);
    assert.equal((await send(terminalOrigin, terminalOwner, settings)).payload.canInitialize, true);
    const pairCode = await send(centerOrigin, centerOwner, settings, { action: 'pairing-code', origin: centerOrigin });
    assert.equal(pairCode.response.status, 200, JSON.stringify(pairCode.payload));
    assert.match(pairCode.payload.code, /^OLS1\./);
    const { code } = pairCode.payload;
    assert.equal((await send(terminalOrigin, terminalOwner, settings, { action: 'test', code: 'invalid' })).response.status, 400);
    const invalidToken = JSON.parse(Buffer.from(code.slice(5), 'base64url').toString());
    invalidToken.token = 'f'.repeat(64);
    const invalidCode = `OLS1.${Buffer.from(JSON.stringify(invalidToken)).toString('base64url')}`;
    assert.equal((await send(terminalOrigin, terminalOwner, settings, { action: 'test', code: invalidCode })).response.status, 400);
    assert.equal((await send(terminalOrigin, terminalOwner, settings, { action: 'test', code }, { Origin: 'https://other.example' })).response.status, 403);
    const preview = (await send(terminalOrigin, terminalOwner, settings, { action: 'test', code })).payload;
    assert.ok(preview.materials > 0);
    assert.equal(preview.inventoryUnitSync, true);
    assert.equal((await send(terminalOrigin, terminalOwner, settings)).payload.configured, false);
    assert.equal(preview.plan.mode, 'download');
    assert.equal((await send(terminalOrigin, terminalOwner, settings, { action: 'pair', code, confirmation: 'stale' })).response.status, 409);
    const paired = await send(terminalOrigin, terminalOwner, settings, { action: 'pair', code, confirmation: preview.confirmation });
    assert.equal(paired.response.status, 200, JSON.stringify(paired.payload));
    const centerData = (await send(centerOrigin, centerOwner, '/api/bootstrap')).payload;
    const terminalData = (await send(terminalOrigin, terminalOwner, '/api/bootstrap')).payload;
    assert.equal(terminalData.warehouseSettings, 'terminal');
    assert.equal(terminalData.transactionTotal, 0);
    assert.deepEqual(terminalData.materials.map(({ id }) => id).sort(), centerData.materials.map(({ id }) => id).sort());
    assert.equal((await send(terminalOrigin, {}, '/api/login', { username: 'student', password: 'demo123' })).response.status, 401);
    const member = terminalData.members.find(({ username }) => username === 'student');
    const reset = await send(terminalOrigin, terminalOwner, `/api/users/${member.id}/reset-password`, { newPassword: 'offline-member-password' });
    assert.equal(reset.response.status, 200, JSON.stringify(reset.payload));
    const memberSession = await login('student', 'offline-member-password', terminalOrigin);
    assert.equal((await send(terminalOrigin, memberSession, settings)).response.status, 403);

    await stopServer(center);
    const material = terminalData.materials.find(({ trackingMode, quantity }) => trackingMode === 'quantity' && quantity > 1);
    const added = await send(terminalOrigin, memberSession, '/api/transactions', {
      type: 'out', materialId: material.id, quantity: 1, counterparty: '离线试点',
    }, { 'X-Request-Id': randomUUID() });
    assert.equal(added.response.status, 201, JSON.stringify(added.payload));
    assert.equal((await send(terminalOrigin, terminalOwner, settings, { action: 'pair', code })).response.status, 409);
    const status = (await send(terminalOrigin, terminalOwner, settings)).payload;
    assert.equal(status.pending, 1);
    assert.equal(status.origin, centerOrigin);
    assert.equal(status.inventoryUnitSync, true);
    assert.ok(!JSON.stringify(status).includes(code) && !Object.hasOwn(status, 'token'));
    await stopServer(terminal);
    terminal = await startServer(terminalOrigin, terminalDir, env);
    const restarted = (await send(terminalOrigin, terminalOwner, settings)).payload;
    assert.equal(restarted.pending, 1);
    assert.equal(restarted.inventoryUnitSync, true);
    center = await startServer(centerOrigin, centerDir);
    assert.equal((await send(centerOrigin, centerOwner, settings)).payload.configured, true);
    for (let attempt = 0; attempt < 60; attempt++) {
      if ((await send(terminalOrigin, terminalOwner, settings)).payload.pending === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.equal((await send(terminalOrigin, terminalOwner, settings)).payload.pending, 0);
    const updated = (await send(centerOrigin, centerOwner, '/api/bootstrap')).payload;
    assert.equal(updated.materials.find(({ id }) => id === material.id).quantity, material.quantity - 1);
    assert.equal(updated.transactionTotal, centerData.transactionTotal + 1);

    // Routine sync after pairing brings new server members down without
    // cloning login credentials, admin roles, or terminal security bindings.
    const created = await send(centerOrigin, centerOwner, '/api/users', {
      username: 'late-server-account', name: '配对后加入的成员', password: 'central-password-only', role: 'admin',
    });
    assert.equal(created.response.status, 201, JSON.stringify(created.payload));
    const newMember = created.payload.user;
    const refresh = await send(terminalOrigin, terminalOwner, settings, { action: 'test' });
    assert.equal(refresh.response.status, 200, JSON.stringify(refresh.payload));
    let mirrored;
    for (let attempt = 0; attempt < 45 && !mirrored; attempt++) {
      const state = await send(terminalOrigin, terminalOwner, '/api/bootstrap');
      mirrored = state.payload.members.find(({ id }) => id === newMember.id);
      if (!mirrored) await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.ok(mirrored, 'The member added after pairing did not appear on the terminal.');
    assert.equal(mirrored.name, newMember.name);
    assert.equal(mirrored.groupId, newMember.groupId);
    assert.equal(mirrored.role, 'member');
    assert.equal(mirrored.username, newMember.username);
    assert.equal((await send(terminalOrigin, {}, '/api/login', {
      username: mirrored.username, password: 'central-password-only',
    })).response.status, 401);
    const options = await send(terminalOrigin, terminalOwner, '/api/warehouse/members');
    assert.equal(options.payload.members.find(({ id }) => id === newMember.id)?.cardBound, false);
    const badge = await send(terminalOrigin, terminalOwner, '/api/warehouse/badge', { userId: newMember.id, action: 'view' });
    assert.equal(badge.response.status, 200);
    const identity = await send(terminalOrigin, {}, '/api/warehouse/identify', { code: badge.payload.code });
    assert.equal(identity.response.status, 200, JSON.stringify(identity.payload));
    assert.equal(identity.payload.name, newMember.name);
    const localSetup = await send(terminalOrigin, terminalOwner, '/api/users/' + newMember.id + '/reset-password', {
      newPassword: 'late-local-password',
    });
    assert.equal(localSetup.response.status, 200, JSON.stringify(localSetup.payload));
    await stopServer(center);
    const lateSession = await login(mirrored.username, 'late-local-password', terminalOrigin);
    const lateMove = await send(terminalOrigin, lateSession, '/api/transactions', {
      type: 'out', materialId: material.id, quantity: 1, counterparty: '新成员离线登记',
    }, { 'X-Request-Id': randomUUID() });
    assert.equal(lateMove.response.status, 201, JSON.stringify(lateMove.payload));
    assert.equal((await send(terminalOrigin, terminalOwner, settings)).payload.pending, 1);
  } finally {
    await Promise.all([stopServer(center), stopServer(terminal)]);
    await Promise.all([centerDir, terminalDir].map((dir) => rm(dir, { recursive: true, force: true })));
  }
});

test('已有本机数据时可测试云端配对码，但初始化会安全拒绝且不改动本机数据', async () => {
  const centerOrigin = `http://127.0.0.1:${await freePort()}`;
  const terminalOrigin = `http://127.0.0.1:${await freePort()}`;
  const centerDir = await mkdtemp(path.join(os.tmpdir(), 'ols-existing-center-'));
  const terminalDir = await mkdtemp(path.join(os.tmpdir(), 'ols-existing-terminal-'));
  const { portableWorkspace } = await import('../src/server/portable-workspace.mjs');
  const workspace = portableWorkspace(terminalDir);
  const openSlot = (slot) => startServer(terminalOrigin, workspace.paths(slot).dataDir, { ...env, OPENLABSTOCK_WORKSPACE: slot });
  const env = { NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', WAREHOUSE_TERMINAL: '1', INITIAL_ADMIN_PASSWORD: 'test-terminal-password' };
  const settings = '/api/warehouse-sync/settings';
  let center;
  let terminal;
  try {
    center = await startServer(centerOrigin, centerDir);
    terminal = await openSlot('local');
    const centerOwner = await login('admin', 'admin123', centerOrigin);
    const terminalOwner = await login('warehouse-admin', env.INITIAL_ADMIN_PASSWORD, terminalOrigin);
    const launch = async () => {
      const result = await fetchForTest(terminalOrigin + '/launch', { redirect: 'manual' });
      assert.equal(result.status, 303);
      assert.equal(result.headers.get('cache-control'), 'no-store');
      return result.headers.get('location');
    };
    const preference = (session, page, requestHeaders) => request('/api/admin/startup', {
      origin: terminalOrigin, session, method: 'POST', body: { page }, requestHeaders,
    });
    assert.equal(await launch(), '/');
    assert.equal((await preference(null, 'warehouse')).response.status, 403);
    assert.equal((await preference(terminalOwner, 'warehouse', { 'X-Forwarded-Host': 'localhost' })).response.status, 404);
    assert.equal((await preference(terminalOwner, 'https://example.org')).response.status, 400);
    assert.equal((await preference(terminalOwner, 'warehouse')).response.status, 200);
    assert.equal(await launch(), '/warehouse/?handoff=1');
    assert.equal(workspace.status().next, null);
    const group = await request('/api/groups', { origin: terminalOrigin, session: terminalOwner, method: 'POST',
      body: { name: '本机登记组' } });
    const member = await request('/api/users', { origin: terminalOrigin, session: terminalOwner, method: 'POST',
      body: { username: 'operator', name: '登记成员', groupId: group.payload.group.id, role: 'member', password: 'test-operator' } });
    assert.equal(member.response.status, 201);
    const operator = await login('operator', 'test-operator', terminalOrigin);
    assert.equal((await preference(operator, 'workbench')).response.status, 403);
    assert.equal((await request('/api/bootstrap', { session: operator, origin: terminalOrigin })).payload.startupPage, undefined);
    const localMaterial = await request('/api/materials', {
      origin: terminalOrigin, session: terminalOwner, method: 'POST',
      body: { name: '本机测试耗材', category: '测试', unit: '盒', trackingMode: 'tracked' },
    });
    assert.equal(localMaterial.response.status, 201, JSON.stringify(localMaterial.payload));
    const before = (await request('/api/bootstrap', { origin: terminalOrigin, session: terminalOwner })).payload;
    const pairing = await request(settings, {
      origin: centerOrigin, session: centerOwner, method: 'POST',
      body: { action: 'pairing-code', origin: centerOrigin },
    });
    assert.equal(pairing.response.status, 200, JSON.stringify(pairing.payload));

    const testConnection = await request(settings, {
      origin: terminalOrigin, session: terminalOwner, method: 'POST',
      body: { action: 'test', code: pairing.payload.code },
    });
    assert.equal(testConnection.response.status, 200, JSON.stringify(testConnection.payload));
    assert.equal(testConnection.payload.origin, centerOrigin);
    assert.equal((await request(settings, { origin: terminalOrigin, session: terminalOwner })).payload.canInitialize, false);

    const pair = await request(settings, {
      origin: terminalOrigin, session: terminalOwner, method: 'POST',
      body: { action: 'pair', code: pairing.payload.code },
    });
    assert.equal(pair.response.status, 409);
    assert.equal(testConnection.payload.plan.mode, 'review');
    assert.equal(testConnection.payload.plan.differences.onlyLocal, 1);
    assert.equal(testConnection.payload.plan.differences.onlyRemote, testConnection.payload.materials);
    assert.equal(testConnection.payload.plan.differences.directory, true);
    assert.equal(testConnection.payload.plan.differences.examples[0].remote, null);
    assert.equal(testConnection.payload.confirmation, undefined);
    assert.equal(testConnection.payload.plan.differences.ledger, undefined);
    const body = { action: 'test', code: pairing.payload.code, reviewHistory: true };
    assert.equal((await request(settings, { origin: terminalOrigin, session: operator, method: 'POST', body })).response.status, 403);
    const reviewed = await request(settings, { origin: terminalOrigin, session: terminalOwner, method: 'POST', body });
    assert.equal(reviewed.response.status, 200);
    assert.equal(reviewed.payload.confirmation, undefined);
    assert.deepEqual(reviewed.payload.plan.differences.ledger, {
      state: 'ready', same: 0, onlyLocal: 0, onlyRemote: 3, changed: 0, examples: [],
    });
    assert.doesNotMatch(JSON.stringify(reviewed.payload), /historyIndex|采购单|项目 CELL/);
    assert.equal(reviewed.payload.plan.differences.mapping, undefined);
    for (const [session, status] of [[operator, 403], [terminalOwner, 409]]) {
      const estimate = await request(settings, { origin: terminalOrigin, session, method: 'POST',
        body: { action: 'review-estimate', planId: 'no-plan', confirmed: [] } });
      assert.equal(estimate.response.status, status);
    }
    const after = (await request('/api/bootstrap', { origin: terminalOrigin, session: terminalOwner })).payload;
    assert.deepEqual(after.materials.map(({ id }) => id), before.materials.map(({ id }) => id));
    assert.equal(after.transactionTotal, before.transactionTotal);
    assert.equal((await request(settings, { origin: terminalOrigin, session: terminalOwner })).payload.configured, false);

    const switchSlot = async (session, next) => request(settings, {
      origin: terminalOrigin, session, method: 'POST', body: { action: 'workspace', next },
    });
    assert.equal((await switchSlot(null, 'connected')).response.status, 403);
    assert.equal((await switchSlot(terminalOwner, 'connected')).response.status, 403);
    await stopServer(terminal);
    assert.equal(workspace.prepareStart().slot, 'local');
    terminal = await openSlot('local');
    const reopened = await login('warehouse-admin', env.INITIAL_ADMIN_PASSWORD, terminalOrigin);
    assert.equal(await launch(), '/warehouse/?handoff=1');
    assert.equal((await request(settings, { origin: terminalOrigin, session: reopened })).payload.configured, false);
    assert.equal(workspace.status().hasSecondary, false);
    assert.deepEqual((await request('/api/bootstrap', { origin: terminalOrigin, session: reopened })).payload.materials, before.materials);
    await writeFile(path.join(terminalDir, 'startup.json'), '{broken');
    assert.equal(await launch(), '/');
  } finally {
    await Promise.all([stopServer(center), stopServer(terminal)]);
    await Promise.all([centerDir, terminalDir].map((dir) => rm(dir, { recursive: true, force: true })));
  }
});

test('超过 5 MB 的历史流水压缩迁入后与原库存逐笔一致', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-large-migration-'));
  const local = 'http://127.0.0.1:' + await freePort();
  const env = { NODE_ENV: 'production', INITIAL_ADMIN_PASSWORD: 'test-large-import' };
  const terminal = await startServer(local, path.join(dir, 'source'), { ...env, OPENLABSTOCK_PORTABLE: '1', WAREHOUSE_TERMINAL: '1' });
  const remote = 'http://127.0.0.1:' + await freePort();
  let receiver;
  try {
    receiver = await startServer(remote, path.join(dir, 'target'), env);
    const source = await login('warehouse-admin', env.INITIAL_ADMIN_PASSWORD, local);
    const target = await login('admin', env.INITIAL_ADMIN_PASSWORD, remote);
    const post = async (origin, body, route = '/api/warehouse-sync/settings') => {
      const result = await request(route, { origin, session: origin === local ? source : target, body, method: 'POST' });
      assert.ok(result.response.ok, result.payload.error);
      return result.payload;
    };
    const { material } = await post(local, { name: '试管', category: '测试', unit: '支' }, '/api/materials');
    await post(local, { type: 'in', materialId: material.id, quantity: 1, counterparty: '测试' }, '/api/transactions');
    const { warehouseSyncReader } = await import('../src/storage/warehouse-sync.mjs');
    const db = new DatabaseSync(path.join(dir, 'source', 'labstock.sqlite'));
    let proof;
    try {
      db.exec('BEGIN IMMEDIATE');
      const row = db.prepare('SELECT * FROM transactions').get();
      const insert = db.prepare('INSERT INTO transactions VALUES (' + Object.keys(row).map(() => '?').join(',') + ')');
      for (let i = 1; i < 10000; i++) insert.run(...Object.values({ ...row, id: randomUUID(), note: '验收批次 ' + i }));
      db.prepare('UPDATE materials SET quantity = 10000 WHERE id = ?').run(material.id);
      db.exec('COMMIT');
      const sync = warehouseSyncReader(db);
      const size = Buffer.byteLength(JSON.stringify(sync.migrationSnapshot()));
      t.diagnostic('source bytes: ' + size);
      assert.ok(size > 5_000_000);
      proof = sync.historyProof();
    } finally { db.close(); }
    const { code } = await post(remote, { action: 'migration-code', origin: remote });
    const { plan, confirmation } = await post(local, { action: 'test', code });
    assert.equal(plan.transactions, 10000);
    await post(local, { action: 'migrate', code, confirmation });
    const stored = new DatabaseSync(path.join(dir, 'target', 'labstock.sqlite'), { readOnly: true });
    try {
      assert.equal(warehouseSyncReader(stored).historyProof(), proof);
      assert.equal(stored.prepare('SELECT quantity FROM materials WHERE id = ?').get(material.id).quantity, 10000);
    } finally { stored.close(); }
  } finally {
    await Promise.all([stopServer(terminal), stopServer(receiver)]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('独立库存经 HTTP 双方确认：未送达可取消，回执丢失后重启只查询', t => mergeOverHttp(t, true));
test('独立库存经 HTTP 原地接续：已登记不重复计入，断网出库重连只补传新流水', t => mergeOverHttp(t, false));

async function mergeOverHttp(t, interrupt) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-merge-http-'));
  const local = 'http://127.0.0.1:' + await freePort();
  const remote = 'http://127.0.0.1:' + await freePort();
  const env = { NODE_ENV: 'production', INITIAL_ADMIN_PASSWORD: 'test-merge-only', OPENLABSTOCK_MERGE_PILOT: '1' };
  const { decodeMigration } = await import('../src/server/warehouse-migration.mjs');
  let terminal, receiver, source, target, interruption, deferred;
  const actions = [];
  const relay = createHttpServer(async (incoming, outgoing) => {
    try {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const upload = incoming.method === 'POST';
      const body = upload ? Buffer.concat(chunks) : undefined;
      const action = upload && (await decodeMigration(body)).action;
      if (action) actions.push(action);
      const headers = { Authorization: incoming.headers.authorization };
      if (upload) headers['Content-Encoding'] = 'gzip';
      const forward = () => fetchForTest(remote + incoming.url, { method: incoming.method, headers, body });
      if (action === 'commit' && interruption === 'before') {
        deferred = forward;
        return outgoing.destroy();
      }
      const response = await forward();
      const result = await response.text();
      if (action === 'commit' && interruption === 'after' && response.ok) return outgoing.destroy();
      if (['missing-proof', 'missing-label'].includes(interruption) && incoming.url.includes('mergeAttempt=')) {
        const snapshot = JSON.parse(result);
        if (interruption === 'missing-proof') delete snapshot.merge;
        else delete snapshot.materialLabels;
        return outgoing.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(snapshot));
      }
      outgoing.writeHead(response.status, { 'Content-Type': 'application/json' }).end(result);
    } catch { outgoing.writeHead(503).end(); }
  });
  const origin = interrupt ? 'http://127.0.0.1:' + await listenForTest(relay) : remote;
  t.after(async () => {
    if (relay.listening) relay.close();
    await Promise.all([stopServer(terminal), stopServer(receiver)]);
    await rm(dir, { recursive: true, force: true });
  });
  async function restart() {
    await Promise.all([stopServer(terminal), stopServer(receiver)]);
    terminal = await startServer(local, path.join(dir, 'source'), { ...env, OPENLABSTOCK_PORTABLE: '1', WAREHOUSE_TERMINAL: '1' });
    receiver = await startServer(remote, path.join(dir, 'target'), env);
    source = await login('warehouse-admin', env.INITIAL_ADMIN_PASSWORD, local);
    target = await login('admin', env.INITIAL_ADMIN_PASSWORD, remote);
  }
  const settings = '/api/warehouse-sync/settings';
  async function call(url, body, status = 200, route = settings, method = body ? 'POST' : 'GET') {
    const { response, payload } = await request(route, { origin: url, session: url === local ? source : target, method, body });
    assert.equal(response.status, status, (body?.action ?? route) + ': ' + JSON.stringify(payload));
    return payload;
  }
  await restart();
  for (const url of [local, remote]) {
    await call(url, { name: '测试登记员', note: '', tagIds: [] }, 200, '/api/profile', 'PATCH');
    const { material } = await call(url, { name: '移液管', category: '测试', unit: '支' }, 201, '/api/materials');
    if (!interrupt && url === local) {
      await call(url, { materialId: material.id, type: 'in', quantity: 7, counterparty: '已经在服务器登记' }, 201, '/api/transactions');
    }
    await call(url, { materialId: material.id, type: 'in', quantity: url === local ? 6 : 7, counterparty: '测试' }, 201, '/api/transactions');
  }
  const oldId = (await call(local, null, 200, '/api/bootstrap')).materials[0].id;
  const currentId = (await call(remote, null, 200, '/api/bootstrap')).materials[0].id;
  const { code } = await call(remote, { action: 'pairing-code', origin });
  const stock = async url => {
    const data = await call(url, null, 200, '/api/bootstrap');
    return [data.materials[0].quantity, data.transactionTotal];
  };
  async function propose(unmatched = false) {
    const { plan: { differences } } = await call(local, { action: 'test', code, reviewHistory: true });
    const { planId, examples } = differences.mapping;
    const lines = differences.ledger.examples;
    const { estimateId } = await call(local, { action: 'review-estimate', planId,
      confirmed: examples.map(row => row.key), include: lines.filter(row => row.quantity === 6).map(row => row.localIndex),
      recorded: lines.filter(row => row.quantity === 7).map(row => row.localIndex) });
    const selection = { planId, estimateId, code };
    if (unmatched) {
      const blocked = await call(local, { action: 'merge-propose', ...selection }, 409);
      assert.match(blocked.error, /未核对的空档案/);
      assert.equal((await call(remote, { action: 'merge-inbox' })).request, null);
      return;
    }
    const { attempt, digest } = await call(local, { action: 'merge-propose', ...selection });
    const submit = { action: 'merge-submit', ...selection, attempt, confirmation: digest };
    const status = { ...submit, action: 'merge-status' };
    assert.equal((await call(local, status)).state, 'waiting');
    const proposal = (await call(local)).proposal;
    assert.equal(proposal.attempt, attempt);
    assert.equal(proposal.code, undefined);
    assert.equal(proposal.key, undefined);
    const other = await login('warehouse-admin', env.INITIAL_ADMIN_PASSWORD, local);
    assert.equal((await request(settings, { origin: local, session: other })).payload.proposal, null);
    assert.equal((await request(settings, { origin: local, session: other, method: 'POST', body: status })).response.status, 409);
    await call(local, submit, 409);
    assert.equal((await call(local)).pendingMerge, null);
    const inbox = (await call(remote, { action: 'merge-inbox' })).request;
    assert.equal(inbox.labelTotal, 1);
    assert.deepEqual(inbox.labels.map(row => [row.label, row.materialId, row.name]), [[oldId, currentId, '移液管']]);
    assert.deepEqual(inbox.rows.map(row => [row.before, row.after, row.targetMember]), [[7, 13, '测试登记员']]);
    assert.equal(inbox.digest, digest);
    assert.equal(inbox.key, undefined);
    const approve = { action: 'merge-approve', attempt, confirmation: digest };
    await call(remote, { ...approve, confirmation: 'other' }, 409);
    assert.equal((await request(settings, { origin: remote, body: approve, method: 'POST' })).response.status, 403);
    await call(remote, approve);
    assert.equal((await call(local, status)).state, 'approved');
    assert.deepEqual(await stock(remote), [7, 1]);
    return submit;
  }

  if (!interrupt) {
    const { material } = await call(local, { name: '未核对的空档案', category: '测试', unit: '支' }, 201, '/api/materials');
    await propose(true);
    await call(local, null, 200, '/api/materials/' + material.id, 'DELETE');
  }
  const first = await propose();
  if (!interrupt) {
    const original = await call(local, null, 200, '/api/bootstrap');
    assert.equal((await call(local, first)).configured, true);
    const after = await call(local, null, 200, '/api/bootstrap');
    assert.deepEqual(after.transactions, original.transactions);
    const materialId = after.materials[0].id;
    assert.deepEqual(after.materials[0].previousLabels, [oldId]);
    assert.notEqual(materialId, original.materials[0].id);
    assert.equal(materialId, (await call(remote, null, 200, '/api/bootstrap')).materials[0].id);
    assert.deepEqual(await stock(remote), [13, 2]);
    assert.deepEqual(await stock(local), [13, 2]);
    const member = after.members.find(row => row.username === 'admin');
    assert.equal(member.role, 'member');
    await call(local, { newPassword: 'offline-member-password' }, 200, '/api/users/' + member.id + '/reset-password');
    const operator = await login('admin', 'offline-member-password', local);
    await stopServer(receiver);
    const kiosk = { cookie: '' };
    const identity = await request('/api/warehouse/identify', { origin: local, session: kiosk, method: 'POST',
      body: { username: 'admin', password: 'offline-member-password' } });
    const scan = code => request('/api/warehouse/items?code=' + encodeURIComponent(code), {
      origin: local, session: kiosk, requestHeaders: { 'X-Warehouse-Session': identity.payload.sessionId } });
    assert.equal(identity.response.status, 200);
    const scanned = await scan('https://old.example.test/?material=' + oldId.toUpperCase());
    assert.equal(scanned.response.status, 200, JSON.stringify(scanned.payload));
    assert.equal(scanned.payload.items[0].id, materialId);
    assert.equal((await scan('https://old.example.test/?unit=' + oldId)).response.status, 404);
    assert.equal((await scan(randomUUID())).response.status, 404);
    assert.deepEqual(await stock(local), [13, 2]);
    const added = await request('/api/transactions', { origin: local, session: operator, method: 'POST',
      body: { materialId, type: 'out', quantity: 2, counterparty: '断网后领用' }, requestHeaders: { 'X-Request-Id': randomUUID() } });
    assert.equal(added.response.status, 201, JSON.stringify(added.payload));
    assert.equal((await call(local)).pending, 1);
    await restart();
    for (let retry = 0; retry < 60 && (await call(local)).pending; retry++) {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.equal((await call(local)).pending, 0);
    assert.deepEqual(await stock(remote), [11, 3]);
    assert.deepEqual(await stock(local), [11, 3]);
    return;
  }
  interruption = 'before';
  await call(local, first, 502);
  await call(local, { action: 'merge-recover', code }, 409);
  await call(local, { action: 'merge-cancel', confirmation: 'wrong', code }, 409);
  assert.equal((await call(local)).pendingMerge, first.confirmation);
  assert.equal((await call(local, { action: 'merge-cancel', confirmation: first.confirmation, code })).cancelled, true);
  assert.equal((await deferred()).status, 409);
  assert.equal((await call(local)).pendingMerge, null);
  assert.deepEqual(await stock(remote), [7, 1]);

  const second = await propose();
  interruption = 'after';
  await call(local, second, 502);
  assert.deepEqual(await stock(remote), [13, 2]);
  assert.deepEqual(await stock(local), [6, 1]);
  await call(local, second, 409);
  await restart();
  actions.length = 0;
  assert.equal((await call(local)).pendingMerge, second.confirmation);
  await call(local, { name: '核对中不应新增', category: '测试', unit: '支' }, 409, '/api/materials');
  await call(local, { action: 'pair', code }, 409);
  interruption = 'missing-proof';
  await call(local, { action: 'merge-recover', code }, 409);
  interruption = 'missing-label';
  await call(local, { action: 'merge-recover', code }, 409);
  assert.deepEqual(await stock(local), [6, 1]);
  interruption = undefined;
  // Simulate a disk write failing on the final statement, after installing
  // the snapshot and saving the pairing. Both must roll back with the marker.
  const db = new DatabaseSync(path.join(dir, 'source', 'labstock.sqlite'));
  try {
    db.exec(`CREATE TRIGGER fail_final_confirmation BEFORE UPDATE ON metadata
      WHEN OLD.key = 'warehouse_pending_merge' BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
    await call(local, { action: 'merge-recover', code }, 500);
    assert.equal((await call(local)).configured, false);
    assert.equal((await call(local)).pendingMerge, second.confirmation);
    assert.deepEqual(await stock(local), [6, 1]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM metadata WHERE key IN ('warehouse_sync_binding', 'warehouse_sync_settings')").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM metadata WHERE key GLOB 'warehouse_material_label:*'").get().n, 0);
    db.exec('DROP TRIGGER fail_final_confirmation');
  } finally { db.close(); }
  assert.deepEqual(actions, ['lookup', 'lookup', 'lookup']);
  actions.length = 0;
  const result = await call(local, { action: 'merge-recover', code });
  assert.equal(result.digest, second.confirmation);
  assert.equal(result.count, 1);
  assert.equal((await call(local)).pendingMerge, null);
  assert.deepEqual(actions, ['lookup']);
  assert.deepEqual(await stock(remote), [13, 2]);
  assert.equal(result.configured, true);
  assert.equal((await call(local)).configured, true);
  assert.deepEqual(await stock(local), [13, 1]);
  await restart();
  for (const url of [local, remote]) {
    const [material] = (await call(url, null, 200, '/api/bootstrap')).materials;
    assert.equal(material.id, currentId);
    assert.deepEqual(material.previousLabels, [oldId]);
  }
  assert.deepEqual(await stock(local), [13, 1]);
  assert.equal((await call(local)).configured, true);
}

test('空服务器首次迁入保留流水与双方所有者，不传登录密码', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-migrate-'));
  const local = 'http://127.0.0.1:' + await freePort();
  const env = { NODE_ENV: 'production', INITIAL_ADMIN_PASSWORD: 'test-source-only' };
  const terminal = await startServer(local, path.join(dir, 'source'), { ...env, OPENLABSTOCK_PORTABLE: '1', WAREHOUSE_TERMINAL: '1' });
  const remote = 'http://127.0.0.1:' + await freePort();
  const receiver = await startServer(remote, path.join(dir, 'target'), { ...env, INITIAL_ADMIN_PASSWORD: 'test-target-only' });
  try {
    const source = await login('warehouse-admin', env.INITIAL_ADMIN_PASSWORD, local);
    const target = await login('admin', 'test-target-only', remote);
    const call = async (origin, body, status = 200, route = '/api/warehouse-sync/settings') => {
      const result = await request(route, { origin, session: origin === local ? source : target, body, method: body ? 'POST' : 'GET' });
      assert.equal(result.response.status, status, JSON.stringify(result.payload));
      return result.payload;
    };
    const { material } = await call(local, { name: '移液管', category: '测试', unit: '支' }, 201, '/api/materials');
    await call(local, { materialId: material.id, type: 'in', quantity: 7, counterparty: '测试' }, 201, '/api/transactions');
    const { material: tracked } = await call(local, { name: '批次试管', category: '测试', unit: '盒', trackingMode: 'tracked' }, 201, '/api/materials');
    const { statuses } = await call(local, null, 200, '/api/inventory-units?materialId=' + tracked.id);
    const { unit } = await call(local, { materialId: tracked.id, unitType: 'lot', label: 'A1',
      balances: [{ statusId: statuses.find(s => s.code === 'new').id, accessScope: 'shared', quantity: 3 }] }, 201, '/api/inventory-units');
    const ordinary = await call(remote, { action: 'pairing-code', origin: remote });
    const review = await call(local, { action: 'test', code: ordinary.code });
    assert.equal(review.plan.mode, 'review');
    assert.equal(review.plan.migrationHint, 'request');
    assert.equal(review.confirmation, undefined);
    const stale = await call(remote, { action: 'migration-code', origin: remote });
    const { code } = await call(remote, { action: 'migration-code', origin: remote });
    const expired = await call(local, { action: 'test', code: stale.code });
    assert.equal(expired.plan.mode, 'review');
    assert.equal(expired.plan.migrationHint, 'renew');
    assert.equal(expired.confirmation, undefined);
    const preview = await call(local, { action: 'test', code });
    assert.equal(preview.plan.mode, 'migrate');
    assert.equal(preview.plan.transactions, 2);
    const confirmation = preview.confirmation;
    await call(local, { action: 'pair', code, confirmation }, 409);
    // Commit on the receiver without delivering the response to the terminal.
    const { token, migrationTicket } = JSON.parse(Buffer.from(code.slice(5), 'base64url').toString());
    const { warehouseSyncReader } = await import('../src/storage/warehouse-sync.mjs');
    const db = new DatabaseSync(path.join(dir, 'source', 'labstock.sqlite'), { readOnly: true });
    let snapshot;
    try { snapshot = warehouseSyncReader(db).migrationSnapshot(); } finally { db.close(); }
    const submit = ticket => request('/api/warehouse-sync/migrate', {
      origin: remote, method: 'POST', body: snapshot,
      requestHeaders: { Authorization: 'Bearer ' + token, 'X-Migration-Ticket': ticket },
    });
    assert.equal((await submit('expired')).response.status, 409);
    const original = structuredClone(snapshot);
    for (const [expected, mutate] of [
      [409, ({ inventory }) => inventory.materials[0].quantity++],
      [409, ({ members }) => members[0].group_id = randomUUID()],
      [409, ({ members }) => members.push({ ...members[0], id: randomUUID(), username: members[0].username.toUpperCase() })],
      [409, ({ inventory }) => inventory.inventory_units[0].material_id = material.id],
      [409, ({ inventory }) => inventory.inventory_unit_balances[0].owner_user_id = randomUUID()],
      [409, (_, history) => history.transactions.push(history.transactions[0])],
      [409, (_, history) => history.transactions[0].type = 'invalid'],
      [400, (_, history) => history.transactions[0].quantity = '7'],
      [400, ({ inventory }) => inventory.materials[0].active = 2],
      [400, ({ members }) => members[0].password = 'not-allowed'],
    ]) {
      snapshot = structuredClone(original);
      mutate(snapshot.baseline, snapshot.history);
      snapshot.digest = createHash('sha256').update(JSON.stringify([snapshot.baseline, snapshot.history])).digest('hex');
      assert.equal((await submit(migrationTicket)).response.status, expected, String(mutate));
    }
    assert.equal((await call(remote, null, 200, '/api/bootstrap')).materials.length, 0);
    snapshot = original;
    assert.equal((await submit(migrationTicket)).response.status, 200);
    assert.equal((await submit(migrationTicket)).response.status, 409);
    const recovered = await call(local, { action: 'test', code });
    assert.equal(recovered.plan.mode, 'adopt');
    await call(local, { action: 'pair', code, confirmation: recovered.confirmation });
    await call(remote, { action: 'migration-code', origin: remote }, 409);
    for (const origin of [local, remote]) {
      const stock = await call(origin, null, 200, '/api/bootstrap');
      assert.equal(stock.materials.find(row => row.id === material.id).quantity, 7);
      assert.equal(stock.materials.find(row => row.id === tracked.id).quantity, 3);
      const units = await call(origin, null, 200, '/api/inventory-units?materialId=' + tracked.id);
      assert.equal(units.units[0].id, unit.id);
      assert.equal(stock.transactionTotal, 2);
      assert.equal(stock.user.isOwner, true);
      assert.equal(stock.user.username, origin === local ? 'warehouse-admin' : 'admin');
    }
    await call(remote, { username: 'warehouse-admin', password: env.INITIAL_ADMIN_PASSWORD }, 401, '/api/login');
  } finally {
    await Promise.all([stopServer(terminal), stopServer(receiver)]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('同源备份原地配对：保留历史，重启后只补传新登记', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-resume-'));
  const local = path.join(dir, 'data');
  const server = path.join(dir, 'remote');
  const origin = 'http://127.0.0.1:' + await freePort();
  const env = { NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local',
    INITIAL_ADMIN_PASSWORD: 'test-single-inventory', WAREHOUSE_TERMINAL: '1' };
  const owner = url => login('warehouse-admin', env.INITIAL_ADMIN_PASSWORD, url);
  const settings = '/api/warehouse-sync/settings';
  let terminal, receiver;
  try {
    terminal = await startServer(origin, local, env);
    let session = await owner(origin);
    const post = async (route, body) => {
      const result = await request(route, { origin, session, requestHeaders: { "X-Request-Id": randomUUID() }, method: 'POST', body });
      assert.ok(result.response.ok, JSON.stringify(result.payload));
      return result.payload;
    };
    const { material } = await post('/api/materials', { name: '试纸', category: '测试', unit: '盒' });
    const move = (type, quantity) => post('/api/transactions', { materialId: material.id, type, quantity, counterparty: '测试' });
    await move('in', 7);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(server);
    const db = new DatabaseSync(path.join(local, 'labstock.sqlite'), { readOnly: true });
    try { await backup(db, path.join(server, 'labstock.sqlite')); } finally { db.close(); }
    const remote = 'http://127.0.0.1:' + await freePort();
    receiver = await startServer(remote, server);
    const admin = await owner(remote);
    const { code } = (await request(settings, { origin: remote, session: admin, method: 'POST',
      body: { action: 'pairing-code', origin: remote } })).payload;
    const preview = await post(settings, { action: 'test', code });
    assert.equal(preview.plan.mode, 'resume');
    const { warehouseSyncReader } = await import('../src/storage/warehouse-sync.mjs');
    const snapshot = new DatabaseSync(path.join(local, 'labstock.sqlite'), { readOnly: true });
    try {
      const sync = warehouseSyncReader(snapshot);
      const baseline = sync.readBaseline('', '', true);
      const reordered = JSON.parse(JSON.stringify(baseline), (_, value) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).reverse()) : value);
      assert.equal(sync.pairingPlan(reordered, sync.historyProof()).mode, 'resume');
      const mismatch = sync.pairingPlan(reordered, 'other-history');
      assert.equal(mismatch.mode, 'review');
      assert.equal(mismatch.differences.history, 'different');
      assert.deepEqual(mismatch.differences.examples, []);
      assert.equal(mismatch.differences.directory, false);
      reordered.inventory.materials[0].spec = '变更规格';
      assert.equal(sync.pairingPlan(reordered, sync.historyProof()).differences.profiles, 1);
      reordered.inventory.materials[0].quantity++;
      assert.equal(sync.pairingPlan(reordered, sync.historyProof()).differences.quantities, 1);
    } finally { snapshot.close(); }
    await post(settings, { action: 'pair', code, confirmation: preview.confirmation });
    assert.ok((await readdir(path.join(local, 'backups'))).some(name => name.startsWith('pre-sync-')));
    await stopServer(terminal);
    terminal = await startServer(origin, local, env);
    session = await owner(origin);
    const before = (await request('/api/bootstrap', { origin, session })).payload;
    assert.equal(before.materials[0].quantity, 7);
    assert.equal(before.transactionTotal, 1);
    await move('out', 2);
    for (let i = 0; i < 100; i++) {
      const current = (await request('/api/bootstrap', { origin: remote, session: admin })).payload;
      if (current.transactionTotal > 1) {
        assert.equal(current.transactionTotal, 2);
        assert.equal(current.materials[0].quantity, 5);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('新登记未送达');
  } finally {
    await Promise.all([stopServer(terminal), stopServer(receiver)]);
    await rm(dir, { recursive: true, force: true });
  }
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
    let legacyReceiver = true;
    let unitSupport = true;
    let pauseUploads = true;
    const failuresAt = [0, 0, 21];
    let holdBaseline;
    const pulls = [];
    let dropReviewReceipt = false;
    let droppedReviewReceipts = 0;
    const transmittedReviews = [];
    relay = createHttpServer(async (incoming, outgoing) => {
      try {
        const upload = incoming.method === 'POST';
        if (upload ? pauseUploads : !allowBaseline) return outgoing.writeHead(503).end();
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
      return submit;
    };
    const batch = (...lines) => ({ requestId: randomUUID(), type: 'out', counterparty: '补传测试', note: '', lines });
    const material = ({ id }, quantity) => ({ id, kind: 'material', quantity });
    let putA = await register(terminalA);
    const firstBatch = batch(material(first, 1));
    assert.equal((await putA(batch(material(first, 1), material(second, second.quantity + 1)))).response.status, 409);
    assert.equal((await putA(firstBatch)).response.status, 201);
    assert.equal((await putA(firstBatch)).response.status, 200);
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
    await launch(receiverA, seeded[0], receiverEnv(a));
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
    assert.equal((await putA(batch(material(first, 1), material(second, 1)))).response.status, 201);
    assert.equal((await putA(batch(material(first, 1)))).response.status, 201);
    await poll(() => status(terminalA, ownerA), (value) => value.conflict === 1 && value.pending === 1);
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
    assert.equal(await read(receiverA, centerA, first), first.quantity - 2);
    assert.equal(await read(receiverA, centerA, second), 1);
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
    const centerBeforeVoid = await movements(receiverA, centerA);
    assert.equal(centerBeforeVoid.filter(record => record.note === nextBatch.note).length, 1);
    dropReviewReceipt = true;
    assert.equal((await retry(ownerA, { operationId: voidConflict.operationId, attempt: voidConflict.attempt,
      action: 'void', note: '实物未领用，作废原单' })).response.status, 200);
    await poll(() => status(terminalA, ownerA), (value) => value.voided === 1 && value.applied === queued + 5 && !value.pending);
    assert.equal(droppedReviewReceipts, 2);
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

test('批次小数入库达到容量时触发安全库存提醒，并保留微量余量', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'labstock-decimal-unit-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  const child = await startServer(origin, dir);
  t.after(async () => {
    await stopServer(child);
    await rm(dir, { recursive: true, force: true });
  });
  const session = await login('admin', 'admin123', origin);
  const post = (url, body) => request(url, { method: 'POST', origin, session, body });
  const material = await post('/api/materials', {
    name: '小数批次', category: '试剂', unit: '升', trackingMode: 'tracked', safetyStock: 0.3,
  });
  const materialId = material.payload.material.id;
  const details = await request(`/api/inventory-units?materialId=${materialId}`, { origin, session });
  const statusId = details.payload.statuses.find((item) => item.code === 'new').id;
  const created = await post('/api/inventory-units', {
    materialId, label: '样品', capacity: 0.3, balances: [0.1, 0.2].map((quantity) => ({ statusId, quantity })),
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.payload));
  assert.equal(created.payload.summary.sharedUsable, 0.3);
  const before = (await request('/api/bootstrap', { origin, session })).payload;
  assert.equal(before.materials.find((item) => item.id === materialId).availableQuantity, 0.3);
  assert.equal(before.stats.lowStock, before.materials.filter((m) => m.active && m.availableQuantity <= m.safetyStock).length);
  const pathToUnit = `/api/inventory-units/${created.payload.unit.id}/operation`;
  const move = (operation, quantity) => post(pathToUnit, { operation, quantity, fromStatusId: statusId, toStatusId: statusId });
  assert.equal((await move('in', 1e-10)).response.status, 409);
  assert.equal((await move('out', 0.2999999999)).response.status, 200);
  const exported = (await request('/api/transactions?mode=export', { origin, session })).payload;
  assert.equal(exported.inventoryUnits.find((item) => item.id === created.payload.unit.id).quantity, 1e-10);
  const { payload: { stocktake } } = await post('/api/stocktakes', { title: '追踪微量盘点', materialId });
  const count = await request(`/api/stocktakes/${stocktake.id}/items/${stocktake.items[0].id}`, {
    origin, session, method: 'PATCH', body: { countedQuantity: 0, reason: '盘点微量差额', resolutionNote: '核对中' },
  });
  assert.equal(count.response.status, 200, JSON.stringify(count.payload));
  assert.equal(count.payload.stocktake.differenceCount, 1);
  assert.equal((await post(`/api/stocktakes/${stocktake.id}/complete`, {})).response.status, 409);
  assert.equal((await move('out', 1e-10)).response.status, 200);
  const snapshot = (await request('/api/bootstrap', { origin, session })).payload;
  assert.equal(snapshot.materialStats.find((item) => item.materialId === materialId).currentUnit.totalOut, 0.3);
  const positioned = await post('/api/inventory-units', {
    materialId, label: '单件', balances: [{ statusId, quantity: 1, positionCode: 'A1' }],
  });
  assert.equal(positioned.response.status, 201);
  const ledger = (await request('/api/transactions', { origin, session })).payload.transactions;
  const entry = ledger.find((row) => row.inventoryUnitId === positioned.payload.unit.id);
  const correct = (quantity) => post(`/api/transactions/${entry.id}/correction`, { quantity, reason: '单件误入库' });
  assert.equal((await correct(0.5)).response.status, 409);
  assert.equal((await correct(1)).response.status, 201);
});

test('批次有效期会提醒、排除可用量并阻止过期出库', async () => {
  const expiryDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-expiry-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  let expiryServer;
  try {
    expiryServer = await startServer(origin, expiryDataDir);
    const owner = await login('admin', 'admin123', origin);
    const materialResult = await request('/api/materials', {
      method: 'POST', session: owner, origin,
      body: { name: '有效期测试耗材', category: '测试', unit: '盒', trackingMode: 'tracked', safetyStock: 1 },
    });
    assert.equal(materialResult.response.status, 201, JSON.stringify(materialResult.payload));
    assert.equal(materialResult.payload.material.expiryWarningDays, 30);
    const materialId = materialResult.payload.material.id;
    const inventory = await request(`/api/inventory-units?materialId=${materialId}`, { session: owner, origin });
    const newStatus = inventory.payload.statuses.find((status) => status.code === 'new');
    assert.ok(newStatus);
    const dateOnly = (offsetDays) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
    const expiredUnit = await request('/api/inventory-units', {
      method: 'POST', session: owner, origin,
      body: { materialId, unitType: 'lot', label: '过期批次', expiryDate: dateOnly(-1), balances: [{ statusId: newStatus.id, accessScope: 'shared', quantity: 2 }] },
    });
    assert.equal(expiredUnit.response.status, 201, JSON.stringify(expiredUnit.payload));
    assert.equal(expiredUnit.payload.unit.expiry.status, 'expired');
    assert.equal(expiredUnit.payload.summary.expired, 2);
    assert.equal(expiredUnit.payload.summary.sharedUsable, 0);
    const bootstrapWithExpired = await request('/api/bootstrap', { session: owner, origin });
    const expiredMaterial = bootstrapWithExpired.payload.materials.find((material) => material.id === materialId);
    assert.equal(expiredMaterial.availableQuantity, 0);
    assert.equal(bootstrapWithExpired.payload.expiryAlerts.length, 1);
    assert.equal(bootstrapWithExpired.payload.expiryAlerts[0].status, 'expired');
    const expectedWarningMaterialCount = new Set([
      ...bootstrapWithExpired.payload.materials.filter((material) => material.active && material.availableQuantity <= material.safetyStock).map((material) => material.id),
      ...bootstrapWithExpired.payload.expiryAlerts.map((alert) => alert.materialId),
    ]).size;
    assert.equal(bootstrapWithExpired.payload.stats.warningCount, expectedWarningMaterialCount);
    const operationBody = { operation: 'out', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'shared' };
    const blockedOut = await request(`/api/inventory-units/${expiredUnit.payload.unit.id}/operation`, { method: 'POST', session: owner, origin, body: operationBody });
    assert.equal(blockedOut.response.status, 409);
    assert.match(blockedOut.payload.error, /过期/);
    const blockedUse = await request(`/api/inventory-units/${expiredUnit.payload.unit.id}/operation`, {
      method: 'POST', session: owner, origin,
      body: { ...operationBody, operation: 'use' },
    });
    assert.equal(blockedUse.response.status, 409);
    const blockedInbound = await request(`/api/inventory-units/${expiredUnit.payload.unit.id}/operation`, {
      method: 'POST', session: owner, origin,
      body: { operation: 'in', quantity: 1, toStatusId: newStatus.id, toAccessScope: 'shared' },
    });
    assert.equal(blockedInbound.response.status, 409);
    assert.match(blockedInbound.payload.error, /不能继续入库/);
    const disposed = await request(`/api/inventory-units/${expiredUnit.payload.unit.id}/operation`, {
      method: 'POST', session: owner, origin,
      body: { ...operationBody, operation: 'dispose', counterparty: '废弃物处理', note: '有效期届满' },
    });
    assert.equal(disposed.response.status, 200, JSON.stringify(disposed.payload));
    assert.equal(disposed.payload.summary.total, 1);
    const normalUnit = await request('/api/inventory-units', {
      method: 'POST', session: owner, origin,
      body: { materialId, unitType: 'lot', label: '正常批次', expiryDate: dateOnly(60), balances: [{ statusId: newStatus.id, accessScope: 'shared', quantity: 4 }] },
    });
    assert.equal(normalUnit.response.status, 201, JSON.stringify(normalUnit.payload));
    assert.equal(normalUnit.payload.unit.expiry.status, 'normal');
    const bootstrapWithNormal = await request('/api/bootstrap', { session: owner, origin });
    const afterRestock = bootstrapWithNormal.payload;
    assert.equal(afterRestock.materials.find((material) => material.id === materialId).availableQuantity, 4);
    assert.equal(afterRestock.stats.dashboard.outOfStock, bootstrapWithExpired.payload.stats.dashboard.outOfStock - 1);
    assert.equal(afterRestock.stats.lowStock, bootstrapWithExpired.payload.stats.lowStock - 1);
    assert.equal(afterRestock.stats.normalStock, bootstrapWithExpired.payload.stats.normalStock + 1);
    assert.equal(afterRestock.stats.warningCount, expectedWarningMaterialCount);
    assert.equal(afterRestock.expiryAlerts.find((alert) => alert.inventoryUnitId === expiredUnit.payload.unit.id).quantity, 1);
    assert.equal(bootstrapWithNormal.payload.expiryAlerts.some((alert) => alert.inventoryUnitId === normalUnit.payload.unit.id), false);
    const updatedMaterial = await request(`/api/materials/${materialId}`, {
      method: 'PATCH', session: owner, origin,
      body: {
        name: materialResult.payload.material.name,
        category: materialResult.payload.material.category,
        spec: materialResult.payload.material.spec,
        unit: materialResult.payload.material.unit,
        safetyStock: materialResult.payload.material.safetyStock,
        expiryWarningDays: 90,
        trackingMode: materialResult.payload.material.trackingMode,
      },
    });
    assert.equal(updatedMaterial.response.status, 200, JSON.stringify(updatedMaterial.payload));
    assert.equal(updatedMaterial.payload.material.expiryWarningDays, 90);
    const inventoryWithCustomWindow = await request(`/api/inventory-units?materialId=${materialId}`, { session: owner, origin });
    assert.equal(inventoryWithCustomWindow.payload.summary.expiryWarningDays, 90);
    assert.equal(inventoryWithCustomWindow.payload.units.find((unit) => unit.id === normalUnit.payload.unit.id).expiry.status, 'expiring');
    const bootstrapWithCustomWindow = await request('/api/bootstrap', { session: owner, origin });
    assert.ok(bootstrapWithCustomWindow.payload.expiryAlerts.some((alert) => alert.inventoryUnitId === normalUnit.payload.unit.id && alert.status === 'expiring'));
    const expiringUnit = await request('/api/inventory-units', {
      method: 'POST', session: owner, origin,
      body: { materialId, unitType: 'lot', label: '临期批次', expiryDate: dateOnly(5), balances: [{ statusId: newStatus.id, accessScope: 'shared', quantity: 3 }] },
    });
    assert.equal(expiringUnit.response.status, 201, JSON.stringify(expiringUnit.payload));
    assert.equal(expiringUnit.payload.unit.expiry.status, 'expiring');
    const bootstrapWithExpiring = await request('/api/bootstrap', { session: owner, origin });
    assert.ok(bootstrapWithExpiring.payload.expiryAlerts.some((alert) => alert.inventoryUnitId === expiringUnit.payload.unit.id && alert.status === 'expiring'));

    const shortWindowMaterial = await request('/api/materials', {
      method: 'POST', session: owner, origin,
      body: { name: '短提醒测试耗材', category: '测试', unit: '瓶', trackingMode: 'tracked', safetyStock: 0, expiryWarningDays: 7 },
    });
    assert.equal(shortWindowMaterial.response.status, 201, JSON.stringify(shortWindowMaterial.payload));
    const shortMaterialId = shortWindowMaterial.payload.material.id;
    const shortInventory = await request(`/api/inventory-units?materialId=${shortMaterialId}`, { session: owner, origin });
    const shortNewStatus = shortInventory.payload.statuses.find((status) => status.code === 'new');
    const outsideShortWindow = await request('/api/inventory-units', {
      method: 'POST', session: owner, origin,
      body: { materialId: shortMaterialId, unitType: 'lot', label: '七天提醒外', expiryDate: dateOnly(14), balances: [{ statusId: shortNewStatus.id, accessScope: 'shared', quantity: 1 }] },
    });
    assert.equal(outsideShortWindow.response.status, 201, JSON.stringify(outsideShortWindow.payload));
    assert.equal(outsideShortWindow.payload.unit.expiry.status, 'normal');
    const noExpiry = await request('/api/inventory-units', {
      method: 'POST', session: owner, origin,
      body: { materialId: shortMaterialId, unitType: 'lot', label: '未填写有效期', expiryDate: '', balances: [{ statusId: shortNewStatus.id, accessScope: 'shared', quantity: 1 }] },
    });
    assert.equal(noExpiry.response.status, 201, JSON.stringify(noExpiry.payload));
    assert.equal(noExpiry.payload.unit.expiry.status, 'none');
    const shortBootstrap = await request('/api/bootstrap', { session: owner, origin });
    assert.equal(shortBootstrap.payload.expiryAlerts.some((alert) => [outsideShortWindow.payload.unit.id, noExpiry.payload.unit.id].includes(alert.inventoryUnitId)), false);
  } finally {
    await stopServer(expiryServer);
    await rm(expiryDataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

test('版本 14 的库存单元表会自动补齐有效期字段', async () => {
  const migrationDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-schema-v14-expiry-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  let migrationServer;
  let database;
  try {
    migrationServer = await startServer(origin, migrationDataDir);
    await stopServer(migrationServer);
    migrationServer = null;
    const databasePath = path.join(migrationDataDir, 'labstock.sqlite');
    database = new DatabaseSync(databasePath);
    database.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE inventory_units_legacy (
        id TEXT PRIMARY KEY,
        material_id TEXT NOT NULL,
        unit_type TEXT NOT NULL CHECK (unit_type IN ('aggregate', 'lot', 'container', 'position')),
        label TEXT NOT NULL DEFAULT '',
        position_code TEXT NOT NULL DEFAULT '',
        capacity REAL NOT NULL DEFAULT 0 CHECK (capacity >= 0),
        note TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO inventory_units_legacy (id, material_id, unit_type, label, position_code, capacity, note, active, created_at, updated_at)
        SELECT id, material_id, unit_type, label, position_code, capacity, note, active, created_at, updated_at FROM inventory_units;
      DROP TABLE inventory_units;
      ALTER TABLE inventory_units_legacy RENAME TO inventory_units;
      UPDATE metadata SET value = '14' WHERE key = 'schema_version';
      PRAGMA foreign_keys = ON;
    `);
    database.close();
    database = null;
    migrationServer = await startServer(origin, migrationDataDir);
    database = new DatabaseSync(databasePath, { readOnly: true });
    assert.equal(database.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get().value, String(CURRENT_SCHEMA_VERSION));
    assert.ok(database.prepare('PRAGMA table_info(inventory_units)').all().some((column) => column.name === 'expiry_date'));
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    try { database?.close(); } catch {}
    await stopServer(migrationServer);
    await rm(migrationDataDir, { recursive: true, force: true });
  }
});

test('版本 16 的耗材表会自动补齐独立临期提醒天数', async () => {
  const migrationDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-schema-v16-expiry-warning-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  let migrationServer;
  let database;
  try {
    migrationServer = await startServer(origin, migrationDataDir);
    await stopServer(migrationServer);
    migrationServer = null;
    const databasePath = path.join(migrationDataDir, 'labstock.sqlite');
    database = new DatabaseSync(databasePath);
    const materialBefore = database.prepare('SELECT id, name, quantity FROM materials ORDER BY id LIMIT 1').get();
    const materialCountBefore = database.prepare('SELECT COUNT(*) AS count FROM materials').get().count;
    database.exec(`
      ALTER TABLE materials DROP COLUMN expiry_warning_days;
      DROP TABLE warehouse_cards;
      UPDATE metadata SET value = '16' WHERE key = 'schema_version';
    `);
    database.close();
    database = null;

    migrationServer = await startServer(origin, migrationDataDir);
    database = new DatabaseSync(databasePath, { readOnly: true });
    assert.equal(database.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get().value, String(CURRENT_SCHEMA_VERSION));
    assert.ok(database.prepare('PRAGMA table_info(materials)').all().some((column) => column.name === 'expiry_warning_days'));
    assert.ok(database.prepare('SELECT name FROM sqlite_master WHERE name = ?').get('warehouse_cards'));
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM materials').get().count, materialCountBefore);
    assert.deepEqual(database.prepare('SELECT id, name, quantity FROM materials WHERE id = ?').get(materialBefore.id), materialBefore);
    assert.equal(database.prepare('SELECT expiry_warning_days FROM materials WHERE id = ?').get(materialBefore.id).expiry_warning_days, 30);
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    try { database?.close(); } catch {}
    await stopServer(migrationServer);
    await rm(migrationDataDir, { recursive: true, force: true });
  }
});

test('库存事件只返回限定条数，同秒记录排序稳定，搜索总数不受截断影响', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-event-page-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  const child = await startServer(origin, dir);
  t.after(async () => {
    await stopServer(child);
    await rm(dir, { recursive: true, force: true });
  });
  const session = await login('student', 'demo123', origin);
  const db = new DatabaseSync(path.join(dir, 'labstock.sqlite'));
  try {
    db.exec(`WITH RECURSIVE series(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM series WHERE i<1200)
      INSERT INTO inventory_events(id, material_id, material_name, inventory_unit_id, quantity,
        event_type, user_id, user_name, note, occurred_at)
      SELECT printf('entry-%04d',i), 'test-material', '耗材', 'batch-' || (i%2), 1,
        'use', 'test-user', '成员', 'Échantillon %_', '2026-01-01T00:00:00.000Z' FROM series`);
  } finally { db.close(); }
  const get = async (suffix) => (await request('/api/inventory-events?materialId=test-material' + suffix, { session, origin })).payload;
  const page = await get('&limit=9999');
  assert.equal(page.total, 1200);
  assert.equal(page.events.length, 500);
  assert.equal(page.events[0].id, 'entry-1200');
  const result = await get('&unitId=batch-1&limit=2&q=' + encodeURIComponent('éCHANTILLON %_'));
  assert.equal(result.total, 600);
  assert.deepEqual(result.events.map(({ id }) => id), ['entry-1199', 'entry-1197']);
});

test('库存活动服务端筛选和游标分页保持稳定顺序', async () => {
  const session = await login('student', 'demo123');
  const first = await request('/api/transactions?mode=page&pageSize=2', { session });
  assert.equal(first.response.status, 200, JSON.stringify(first.payload));
  assert.equal(first.payload.items.length, 2);
  assert.equal(first.payload.hasMore, true);
  assert.ok(first.payload.nextCursor);
  assert.ok(first.payload.total > first.payload.items.length);
  const firstIds = first.payload.items.map((item) => item.kind === 'transaction' ? item.record.id : item.event.id);

  const second = await request(`/api/transactions?mode=page&pageSize=2&cursor=${encodeURIComponent(first.payload.nextCursor)}`, { session });
  assert.equal(second.response.status, 200, JSON.stringify(second.payload));
  assert.equal(second.payload.total, first.payload.total);
  const secondIds = second.payload.items.map((item) => item.kind === 'transaction' ? item.record.id : item.event.id);
  assert.equal(new Set([...firstIds, ...secondIds]).size, firstIds.length + secondIds.length);
  assert.ok(first.payload.items.at(-1).occurredAt >= second.payload.items[0].occurredAt);

  const bootstrap = await request('/api/bootstrap', { session });
  const mine = await request('/api/transactions?mode=page&pageSize=100&scope=mine', { session });
  assert.equal(mine.response.status, 200);
  assert.ok(mine.payload.items.length > 0);
  assert.ok(mine.payload.items.every((item) => (item.kind === 'transaction' ? item.record.userId : item.event.userId) === bootstrap.payload.user.id));
  const inbound = await request('/api/transactions?mode=page&pageSize=100&type=in', { session });
  assert.ok(inbound.payload.items.every((item) => item.kind === 'transaction' && item.record.type === 'in'));
  const searched = await request(`/api/transactions?mode=page&pageSize=10&q=${encodeURIComponent('采购到货')}`, { session });
  assert.ok(searched.payload.items.some((item) => item.kind === 'transaction' && item.record.note.includes('采购到货')));
  assert.equal((await request('/api/transactions?mode=page&pageSize=0', { session })).response.status, 400);
  assert.equal((await request('/api/transactions?mode=page&type=unknown', { session })).response.status, 400);
  assert.equal((await request('/api/transactions?mode=page&cursor=invalid', { session })).response.status, 400);
});

test('耗材二维码仅接受稳定 UUID 或带目标参数的网址', () => {
  const materialId = '123e4567-e89b-42d3-a456-426614174000';
  const unitId = '223e4567-e89b-42d3-a456-426614174001';
  assert.equal(
    createMaterialQrPayload(materialId, 'https://inventory.example/lab/?old=1#records'),
    `https://inventory.example/lab/?material=${materialId}`,
  );
  assert.equal(
    createMaterialQrPayload(materialId, 'https://inventory.example.org/?from=inventory#labels'),
    `https://inventory.example.org/?material=${materialId}`,
  );
  assert.equal(materialIdFromQrText(materialId), materialId);
  assert.equal(materialIdFromQrText(`https://inventory.example/?material=${materialId}`), materialId);
  assert.equal(materialIdFromQrText(`https://inventory.example.org/?material=${materialId}`), materialId);
  assert.equal(materialIdFromQrText('https://inventory.example/?material=not-a-uuid'), '');
  assert.equal(materialIdFromQrText('plain inventory text'), '');
  assert.equal(createInventoryUnitQrPayload(unitId, 'https://inventory.example/lab/?old=1'), `https://inventory.example/lab/?unit=${unitId}`);
  assert.equal(inventoryUnitIdFromQrText(`https://inventory.example/?unit=${unitId}`), unitId);
  assert.deepEqual(inventoryTargetFromQrText(`https://inventory.example/?unit=${unitId}`), { type: 'unit', id: unitId });
  assert.deepEqual(inventoryTargetFromQrText(`https://inventory.example/?material=${materialId}`), { type: 'material', id: materialId });
  assert.equal(inventoryTargetFromQrText('plain inventory text'), null);
  assert.throws(() => createMaterialQrPayload('not-a-uuid', 'https://inventory.example/'), /Invalid material ID/);
  assert.throws(() => createInventoryUnitQrPayload('not-a-uuid', 'https://inventory.example/'), /Invalid unit ID/);
});

test('受令牌保护的详细健康检查只返回运行时诊断摘要', async () => {
  const healthDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-health-detail-'));
  const healthBackupDir = path.join(healthDataDir, 'backups');
  const origin = `http://127.0.0.1:${await freePort()}`;
  let healthServer;
  try {
    healthServer = await startServer(origin, healthDataDir, {
      HEALTH_DETAIL_TOKEN: 'health-test-secret',
      INSTANCE_ID: 'health-test-instance',
      BACKUP_DIR: healthBackupDir,
    });
    const backup = await runNodeScript('scripts/backup.mjs', {
      DATA_DIR: healthDataDir,
      BACKUP_DIR: healthBackupDir,
      BACKUP_RETENTION_DAYS: '30',
    });
    assert.equal(backup.exitCode, 0, backup.stderr);
    const unauthorized = await request('/api/health?detail=1', { origin });
    assert.equal(unauthorized.response.status, 401);
    const wrongToken = await request('/api/health?detail=1', {
      origin,
      requestHeaders: { 'X-OpenLabStock-Health-Token': 'wrong-health-secret' },
    });
    assert.equal(wrongToken.response.status, 401);
    const authorized = await request('/api/health?detail=1', {
      origin,
      requestHeaders: { 'X-OpenLabStock-Health-Token': 'health-test-secret' },
    });
    assert.equal(authorized.response.status, 200, JSON.stringify(authorized.payload));
    assert.equal(authorized.payload.format, 1);
    assert.equal(authorized.payload.ok, true);
    assert.equal(authorized.payload.instanceId, 'health-test-instance');
    assert.match(authorized.payload.observedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(authorized.payload.version, expectedVersion);
    assert.equal(authorized.payload.schemaVersion, CURRENT_SCHEMA_VERSION);
    assert.equal(typeof authorized.payload.uptimeSeconds, 'number');
    assert.equal(authorized.payload.database.integrity, 'ok');
    assert.equal(authorized.payload.database.foreignKeys, true);
    assert.equal(typeof authorized.payload.database.bytes, 'number');
    assert.equal(authorized.payload.backup.status, 'ok');
    assert.equal(authorized.payload.backup.schemaVersion, CURRENT_SCHEMA_VERSION);
    assert.match(authorized.payload.backup.sha256, /^[A-F0-9]{64}$/);
    assert.equal('dataDir' in authorized.payload, false);
    assert.equal('backupDir' in authorized.payload, false);
  } finally {
    await stopServer(healthServer);
    await rm(healthDataDir, { recursive: true, force: true });
  }
});

test('到期实例保留健康检查但拒绝业务入口', async () => {
  const expiredDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-expired-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  let expiredServer;
  try {
    expiredServer = await startServer(origin, expiredDataDir, {
      INSTANCE_ID: 'expired-test-instance',
      INSTANCE_EXPIRES_AT: new Date(Date.now() - 60_000).toISOString(),
    });
    const health = await request('/api/health', { origin });
    assert.equal(health.response.status, 200);
    assert.deepEqual({ ok: health.payload.ok, version: health.payload.version, entitlement: health.payload.entitlement }, {
      ok: true,
      version: expectedVersion,
      entitlement: 'expired',
    });
    assert.equal(health.payload.build.product, 'openlabstock');
    assert.equal(health.payload.build.deployment.mode, 'self-hosted');
    const page = await fetch(origin);
    assert.equal(page.status, 402);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await page.json(), { error: '该库存实例已到期，请联系管理员续期' });
  } finally {
    await stopServer(expiredServer);
    await rm(expiredDataDir, { recursive: true, force: true });
  }
});

test('完整的耗材、权限和成员管理流程', async () => {
  const health = await request('/api/health');
  assert.equal(health.response.status, 200);
  assert.deepEqual({ ok: health.payload.ok, version: health.payload.version }, { ok: true, version: expectedVersion });
  assert.equal(health.payload.build.product, 'openlabstock');
  assert.equal(health.payload.build.packages.core, '0.1.0');
  assert.equal(health.payload.build.packages.contracts, '0.1.0');
  const healthDetailsWithoutToken = await request('/api/health?detail=1');
  assert.equal(healthDetailsWithoutToken.response.status, 401);

  const page = await fetch(baseUrl);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  assert.match(page.headers.get('etag') ?? '', /^"[a-f0-9]{16}"$/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('permissions-policy'), 'camera=(self), geolocation=(), microphone=()');
  assert.match(page.headers.get('strict-transport-security') ?? '', /^max-age=31536000; includeSubDomains$/);
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  const pageHtml = await page.text();
  assert.match(pageHtml, /<link rel="manifest" href="\/manifest\.webmanifest">/);
  assert.match(pageHtml, /<meta name="theme-color" content="#006b55">/);
  assert.match(pageHtml, /<link rel="apple-touch-icon" href="\/icons\/openlabstock-180-v1\.png">/);
  assert.match(pageHtml, /data-open-scanner/);
  assert.match(pageHtml, /data-open-scanner-from-transaction/);
  assert.match(pageHtml, /data-material-qr/);
  assert.match(pageHtml, /data-scanner-image/);
  assert.match(pageHtml, /data-material-label-size/);
  assert.match(pageHtml, /value="40x25"/);
  assert.match(pageHtml, /data-custom-label-width/);
  assert.match(pageHtml, /data-custom-label-height/);
  assert.match(pageHtml, /data-material-print-layout/);
  assert.match(pageHtml, /data-material-print-copies/);
  assert.match(pageHtml, /data-material-cut-lines/);
  assert.match(pageHtml, /data-download-material-label/);
  assert.match(pageHtml, /data-material-label-print-root/);
  assert.match(pageHtml, /data-open-batch-labels/);
  assert.match(pageHtml, /data-modal="batch-labels"/);
  assert.match(pageHtml, /data-batch-label-list/);
  assert.match(pageHtml, /data-batch-cut-lines/);
  assert.match(pageHtml, /data-inventory-overflow/);
  assert.match(pageHtml, /data-inventory-more/);
  assert.match(pageHtml, /data-inventory-action="export"/);
  assert.match(pageHtml, /data-view="audit"/);
  assert.match(pageHtml, /data-modal="audit-detail"/);
  const unchangedPage = await fetch(baseUrl, { headers: { 'If-None-Match': page.headers.get('etag') } });
  assert.equal(unchangedPage.status, 304);
  assert.equal(unchangedPage.headers.has('content-length'), false);
  assert.equal(unchangedPage.headers.get('etag'), page.headers.get('etag'));
  const headPage = await fetch(baseUrl, { method: 'HEAD' });
  assert.equal(headPage.status, 200);
  assert.equal(Number(headPage.headers.get('content-length')), Buffer.byteLength(pageHtml));
  assert.equal((await headPage.arrayBuffer()).byteLength, 0);
  const hashedAssetPath = pageHtml.match(/(?:src|href)="(\/_astro\/[^"]+)"/)?.[1];
  assert.ok(hashedAssetPath, 'built page should reference a hashed Astro asset');
  const hashedAsset = await fetch(`${baseUrl}${hashedAssetPath}`);
  assert.equal(hashedAsset.response?.status ?? hashedAsset.status, 200);
  assert.match(hashedAsset.headers.get('cache-control') ?? '', /max-age=31536000, immutable/);
  await hashedAsset.arrayBuffer();

  const manifestResponse = await fetch(`${baseUrl}/manifest.webmanifest`);
  assert.equal(manifestResponse.status, 200);
  assert.match(manifestResponse.headers.get('content-type') ?? '', /^application\/manifest\+json/);
  assert.equal(manifestResponse.headers.get('cache-control'), 'no-cache');
  const manifestEtag = manifestResponse.headers.get('etag');
  assert.match(manifestEtag ?? '', /^"[a-f0-9]{16}"$/);
  const manifest = await manifestResponse.json();
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal('orientation' in manifest, false, 'PWA direction should follow the operating system rotation setting');
  assert.ok(manifest.icons.some((icon) => icon.sizes === '512x512' && icon.purpose === 'maskable'));
  const unchangedManifest = await fetch(`${baseUrl}/manifest.webmanifest`, { headers: { 'If-None-Match': manifestEtag } });
  assert.equal(unchangedManifest.status, 304);
  assert.equal(unchangedManifest.headers.has('content-length'), false);
  assert.equal(unchangedManifest.headers.get('cache-control'), 'no-cache');

  const iconResponse = await fetch(`${baseUrl}/icons/openlabstock-192-v1.png`);
  assert.equal(iconResponse.status, 200);
  assert.equal(iconResponse.headers.get('content-type'), 'image/png');
  assert.match(iconResponse.headers.get('cache-control') ?? '', /max-age=31536000, immutable/);
  const iconBytes = Buffer.from(await iconResponse.arrayBuffer());
  assert.deepEqual([...iconBytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(iconBytes.readUInt32BE(16), 192);
  assert.equal(iconBytes.readUInt32BE(20), 192);

  const workerResponse = await fetch(`${baseUrl}/sw.js`);
  assert.equal(workerResponse.status, 200);
  assert.equal(workerResponse.headers.get('cache-control'), 'no-cache');
  const workerSource = await workerResponse.text();
  assert.match(workerSource, /openlabstock-pwa-assets-v2/);
  assert.doesNotMatch(workerSource, /2026\.8\.14-r42|\/icons\/labstock-/);
  const workerListeners = {};
  const workerContext = {
    URL,
    Set,
    caches: {
      open: async () => ({ addAll: async () => undefined }),
      keys: async () => [],
      delete: async () => true,
      match: async () => 'cached-icon',
    },
    fetch: async () => 'network',
    self: {
      location: { origin: baseUrl },
      clients: { claim: async () => undefined },
      skipWaiting: async () => undefined,
      addEventListener: (type, listener) => { workerListeners[type] = listener; },
    },
  };
  vm.runInNewContext(workerSource, workerContext);
  let intercepted;
  const dispatchFetch = (request) => {
    intercepted = undefined;
    workerListeners.fetch({ request, respondWith: (value) => { intercepted = value; } });
    return intercepted;
  };
  assert.equal(dispatchFetch({ method: 'GET', mode: 'cors', url: `${baseUrl}/api/bootstrap` }), undefined);
  assert.equal(dispatchFetch({ method: 'GET', mode: 'navigate', url: `${baseUrl}/` }), undefined);
  assert.equal(dispatchFetch({ method: 'GET', mode: 'cors', url: `${baseUrl}/manifest.webmanifest` }), undefined);
  assert.equal(dispatchFetch({ method: 'POST', mode: 'cors', url: `${baseUrl}/icons/openlabstock-192-v1.png` }), undefined);
  assert.equal(await dispatchFetch({ method: 'GET', mode: 'cors', url: `${baseUrl}/icons/openlabstock-192-v1.png` }), 'cached-icon');

  const initialPublicSettings = await request('/api/public-settings');
  assert.equal(initialPublicSettings.response.status, 200);
  assert.equal(initialPublicSettings.payload.settings.appName, 'OpenLabStock');
  assert.equal(Object.hasOwn(initialPublicSettings.payload.settings, 'loginUsername'), false);
  assert.equal(initialPublicSettings.payload.version, expectedVersion);
  assert.equal(initialPublicSettings.response.headers.get('cache-control'), 'no-store');
  assert.equal(initialPublicSettings.response.headers.has('etag'), false);
  const settingsHead = await fetch(`${baseUrl}/api/public-settings`, {
    method: 'HEAD', headers: { 'If-None-Match': '"previous-version"' },
  });
  assert.equal(settingsHead.status, 200);
  assert.equal(settingsHead.headers.get('cache-control'), 'no-store');
  assert.equal(await settingsHead.text(), '');

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const failedLogin = await request('/api/login', { method: 'POST', body: { username: 'rate_limit_test', password: 'wrong' } });
    assert.equal(failedLogin.response.status, 401);
  }
  const rateLimited = await request('/api/login', { method: 'POST', body: { username: 'rate_limit_test', password: 'wrong' } });
  assert.equal(rateLimited.response.status, 429);
  assert.match(rateLimited.response.headers.get('retry-after') ?? '', /^\d+$/);

  const admin = await login('admin', 'admin123');
  const member = await login('student', 'demo123');
  const maintenanceUnauthenticated = await request('/api/admin/maintenance-status');
  assert.equal(maintenanceUnauthenticated.response.status, 401);
  const maintenanceMember = await request('/api/admin/maintenance-status', { session: member });
  assert.equal(maintenanceMember.response.status, 403);
  const maintenanceAdmin = await request('/api/admin/maintenance-status', { session: admin });
  assert.equal(maintenanceAdmin.response.status, 200, JSON.stringify(maintenanceAdmin.payload));
  assert.equal(maintenanceAdmin.payload.format, 1);
  assert.equal(maintenanceAdmin.payload.version, expectedVersion);
  assert.equal(maintenanceAdmin.payload.database.integrity, 'ok');
  assert.equal(maintenanceAdmin.payload.database.foreignKeys, true);
  assert.equal(maintenanceAdmin.payload.backup.status, 'missing');
  const copySettings = '/api/admin/backup-copy';
  const stopCopy = { method: 'POST', body: { action: 'disable' } };
  assert.equal((await request(copySettings, stopCopy)).response.status, 401);
  assert.equal((await request(copySettings, { ...stopCopy, session: member })).response.status, 403);
  assert.equal((await request(copySettings, { ...stopCopy, session: admin })).response.status, 404);
  const updateStatus = '/api/admin/maintenance-status?scope=windows-update';
  assert.equal((await request(updateStatus)).response.status, 401);
  assert.equal((await request(updateStatus, { session: member })).response.status, 403);
  assert.equal((await request(updateStatus, { session: admin })).response.status, 404);
  const autoStatus = '/api/admin/maintenance-status?scope=automatic-backup';
  assert.equal((await request(autoStatus)).response.status, 401);
  assert.equal((await request(autoStatus, { session: member })).response.status, 403);
  assert.deepEqual((await request(autoStatus, { session: admin })).payload, { automaticBackup: null });
  const sessionDuration = await request('/api/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } });
  assert.match(sessionDuration.response.headers.get('set-cookie') ?? '', /Max-Age=1296000/);

  const crossOriginMutation = await request('/api/groups', {
    method: 'POST', session: member, body: { name: '跨来源请求' },
    requestHeaders: { Origin: 'https://evil.example' },
  });
  assert.equal(crossOriginMutation.response.status, 403);

  const sharedSession = await request('/api/bootstrap', { session: member, origin: secondBaseUrl });
  assert.equal(sharedSession.response.status, 200);
  assert.equal(sharedSession.payload.user.username, 'student');

  const adminBootstrap = await request('/api/bootstrap', { session: admin });
  assert.equal(adminBootstrap.response.status, 200);
  assert.equal(adminBootstrap.payload.version, expectedVersion);
  assert.equal(adminBootstrap.payload.members.length, 2);
  assert.equal(adminBootstrap.payload.user.isOwner, true);
  assert.equal(adminBootstrap.payload.members.find((user) => user.username === 'student').isOwner, false);
  assert.deepEqual(adminBootstrap.payload.settings, {
    appName: 'OpenLabStock',
    labName: '实验室耗材管理系统',
    brandIcon: '',
    alertPreferences: {
      showOutOfStock: true,
      showLowStock: true,
      showExpiry: true,
    },
  });
  assert.equal(adminBootstrap.payload.groups.length, 1);
  assert.equal(adminBootstrap.payload.groups[0].isDefault, true);
  assert.equal(adminBootstrap.payload.tags.length, 2);
  assert.ok(adminBootstrap.payload.members.every((user) => user.groupId === adminBootstrap.payload.groups[0].id));
  assert.ok(adminBootstrap.payload.members.every((user) => Array.isArray(user.tagIds)));
  assert.equal(adminBootstrap.payload.trend.length, 6);
  assert.equal(typeof adminBootstrap.payload.stats.categories, 'number');
  assert.ok(adminBootstrap.payload.stats.monthInRecords >= 1);
  assert.equal(adminBootstrap.payload.trend.at(-1).in, adminBootstrap.payload.stats.monthInRecords);
  assert.equal('total' in adminBootstrap.payload.stats, false);
  assert.equal(adminBootstrap.payload.transactionTotal, adminBootstrap.payload.transactions.length);
  const seededRecentMaterial = adminBootstrap.payload.materials.find((material) => material.name === '移液枪头 200 μL');
  assert.equal(adminBootstrap.payload.recentlyUsedMaterialIds[0], seededRecentMaterial.id);

  const memberBootstrap = await request('/api/bootstrap', { session: member });
  assert.equal(memberBootstrap.payload.members.length, 0);
  assert.equal(memberBootstrap.payload.transactions.length, adminBootstrap.payload.transactions.length);
  assert.ok(memberBootstrap.payload.transactions.some((record) => record.userName !== '周子涵'));
  assert.equal(memberBootstrap.payload.materials.length, adminBootstrap.payload.materials.length);
  assert.ok(memberBootstrap.payload.directory.some((user) => user.username === undefined && user.name === '周子涵'));
  assert.deepEqual(
    memberBootstrap.payload.directory.map((user) => user.name),
    [...memberBootstrap.payload.directory.map((user) => user.name)].sort((left, right) => left.localeCompare(right, 'zh-CN-u-co-pinyin', { numeric: true, sensitivity: 'base' })),
  );
  const memberProfile = await request('/api/profile', {
    method: 'PATCH', session: member,
    body: { name: '周子涵', note: '负责移液耗材；联系：实验室 301', tagIds: adminBootstrap.payload.tags.map((tag) => tag.id) },
  });
  assert.equal(memberProfile.response.status, 200);
  assert.equal(memberProfile.payload.user.note, '负责移液耗材；联系：实验室 301');
  assert.equal(memberProfile.payload.user.tagIds.length, 2);
  const memberDirectory = await request('/api/bootstrap', { session: admin });
  assert.equal(memberDirectory.payload.directory.find((user) => user.name === '周子涵').note, '负责移液耗材；联系：实验室 301');

  const forbiddenSettings = await request('/api/settings', {
    method: 'PATCH', session: member, body: { appName: '越权修改', labName: '越权修改', brandIcon: '' },
  });
  assert.equal(forbiddenSettings.response.status, 403);

  const shortPassword = await request('/api/users', {
    method: 'POST', session: admin,
    body: { name: '短密码成员', username: 'short_password', password: '1234567', role: 'member', groupId: adminBootstrap.payload.groups[0].id },
  });
  assert.equal(shortPassword.response.status, 400);
  assert.match(shortPassword.payload.error, /8-128/);

  const updatedSettings = await request('/api/settings', {
    method: 'PATCH', session: admin,
    body: { appName: 'LabStock 实验室', labName: '示例材料研究实验室', brandIcon: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' },
  });
  assert.equal(updatedSettings.response.status, 200);
  assert.equal(updatedSettings.payload.settings.appName, 'LabStock 实验室');
  assert.deepEqual(updatedSettings.payload.settings.alertPreferences, {
    showOutOfStock: true,
    showLowStock: true,
    showExpiry: true,
  });
  assert.match(updatedSettings.payload.settings.brandIcon, /^\/api\/brand-icon\?v=[a-f0-9]{16}$/);
  const brandIconResponse = await fetch(`${baseUrl}${updatedSettings.payload.settings.brandIcon}`);
  assert.equal(brandIconResponse.status, 200);
  assert.equal(brandIconResponse.headers.get('content-type'), 'image/png');
  assert.match(brandIconResponse.headers.get('cache-control') ?? '', /max-age=31536000, immutable/);
  assert.match(brandIconResponse.headers.get('etag') ?? '', /^"[a-f0-9]{16}"$/);
  assert.ok((await brandIconResponse.arrayBuffer()).byteLength > 0);
  const cachedIcon = await fetchForTest(brandIconResponse.url, { headers: { 'If-None-Match': brandIconResponse.headers.get('etag') } });
  assert.equal(cachedIcon.status, 304);
  assert.equal(cachedIcon.headers.has('content-length'), false);
  assert.equal(cachedIcon.headers.get('etag'), brandIconResponse.headers.get('etag'));
  const preservedSettings = await request('/api/settings', {
    method: 'PATCH', session: admin,
    body: { appName: 'LabStock 实验室', labName: '示例材料研究实验室', brandIcon: updatedSettings.payload.settings.brandIcon },
  });
  assert.equal(preservedSettings.payload.settings.brandIcon, updatedSettings.payload.settings.brandIcon);
  const invalidAlerts = await request('/api/settings', {
    method: 'PATCH', session: admin,
    body: { appName: 'LabStock 实验室', labName: '示例材料研究实验室', brandIcon: updatedSettings.payload.settings.brandIcon, alertPreferences: { showExpiry: 'no' } },
  });
  assert.equal(invalidAlerts.response.status, 400);
  const alertSettings = await request('/api/settings', {
    method: 'PATCH', session: admin,
    body: {
      appName: 'LabStock 实验室', labName: '示例材料研究实验室', brandIcon: updatedSettings.payload.settings.brandIcon,
      alertPreferences: { showOutOfStock: false, showLowStock: true, showExpiry: false },
    },
  });
  assert.equal(alertSettings.response.status, 200, JSON.stringify(alertSettings.payload));
  assert.deepEqual(alertSettings.payload.settings.alertPreferences, {
    showOutOfStock: false,
    showLowStock: true,
    showExpiry: false,
  });
  const replacedSettings = await request('/api/settings', {
    method: 'PATCH', session: admin,
    body: { appName: 'LabStock 实验室', labName: '示例材料研究实验室', brandIcon: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=' },
  });
  assert.notEqual(replacedSettings.payload.settings.brandIcon, updatedSettings.payload.settings.brandIcon);
  const staleBrandIcon = await fetch(`${baseUrl}${updatedSettings.payload.settings.brandIcon}`);
  assert.equal(staleBrandIcon.status, 404);
  assert.equal(staleBrandIcon.headers.get('cache-control'), 'no-store');
  const settingsBootstrap = await request('/api/bootstrap', { session: member });
  assert.equal(settingsBootstrap.payload.settings.appName, 'LabStock 实验室');
  assert.deepEqual(settingsBootstrap.payload.settings.alertPreferences, {
    showOutOfStock: false,
    showLowStock: true,
    showExpiry: false,
  });
  const publicSettings = await request('/api/public-settings');
  assert.equal(publicSettings.response.status, 200);
  assert.equal(publicSettings.payload.settings.appName, 'LabStock 实验室');
  assert.equal(publicSettings.payload.settings.brandIcon, replacedSettings.payload.settings.brandIcon);
  assert.ok(JSON.stringify(publicSettings.payload).length < 1000);

  const forbiddenGroup = await request('/api/groups', { method: 'POST', session: member, body: { name: '越权分组' } });
  assert.equal(forbiddenGroup.response.status, 403);
  const forbiddenTag = await request('/api/tags', { method: 'POST', session: member, body: { name: '越权标签' } });
  assert.equal(forbiddenTag.response.status, 403);
  const createdGroup = await request('/api/groups', { method: 'POST', session: admin, body: { name: '器件测试组' } });
  assert.equal(createdGroup.response.status, 201);
  assert.equal(createdGroup.payload.group.isDefault, false);
  const createdTag = await request('/api/tags', { method: 'POST', session: admin, body: { name: '器件值班' } });
  assert.equal(createdTag.response.status, 201);
  const renamedTag = await request(`/api/tags/${createdTag.payload.tag.id}`, { method: 'PATCH', session: admin, body: { name: '器件负责人' } });
  assert.equal(renamedTag.response.status, 200);
  assert.equal(renamedTag.payload.tag.name, '器件负责人');
  assert.equal((await request('/api/tags', { method: 'POST', session: admin, body: { name: '器件负责人' } })).response.status, 409);

  const forbiddenMaterialCreate = await request('/api/materials', {
    method: 'POST', session: member,
    body: { name: '越权零库存耗材', category: '测试', unit: '件', safetyStock: 0 },
  });
  assert.equal(forbiddenMaterialCreate.response.status, 403);
  const zeroStockMaterial = await request('/api/materials', {
    method: 'POST', session: admin,
    body: { name: '零库存试剂（1 L）', category: '化学试剂', spec: '1 L', unit: '瓶', safetyStock: 2 },
  });
  assert.equal(zeroStockMaterial.response.status, 201);
  assert.equal(zeroStockMaterial.payload.material.quantity, 0);
  const archivedMaterial = await request(`/api/materials/${zeroStockMaterial.payload.material.id}/status`, {
    method: 'PATCH', session: member, body: { status: 'archived' },
  });
  assert.equal(archivedMaterial.response.status, 403);
  const similarMaterial = await request('/api/materials', {
    method: 'POST', session: admin,
    body: { name: '零 库存试剂-1 L', category: '化学试剂', spec: '1 L', unit: '瓶', safetyStock: 2 },
  });
  assert.equal(similarMaterial.response.status, 409);

  const created = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'in', materialName: '测试滤膜', quantity: 10, unit: '盒', category: '过滤耗材', safetyStock: 3, spec: '50 片/盒', note: '首次采购' },
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.payload.createdMaterial, true);
  assert.equal(created.payload.material.quantity, 10);

  const forbiddenMaterialEdit = await request(`/api/materials/${created.payload.material.id}`, {
    method: 'PATCH', session: member,
    body: { name: '测试滤膜', category: '过滤耗材', spec: '50 片/盒', unit: '盒', safetyStock: 5 },
  });
  assert.equal(forbiddenMaterialEdit.response.status, 403);
  const editedMaterial = await request(`/api/materials/${created.payload.material.id}`, {
    method: 'PATCH', session: admin,
    body: { name: '测试滤膜', category: '过滤耗材', spec: '50 片/盒', unit: '盒', safetyStock: 5 },
  });
  assert.equal(editedMaterial.response.status, 200);
  assert.equal(editedMaterial.payload.material.safetyStock, 5);

  const unsafeUnitEdit = await request(`/api/materials/${created.payload.material.id}`, {
    method: 'PATCH', session: admin,
    body: { name: '测试滤膜', category: '过滤耗材', spec: '50 片/盒', unit: '包', safetyStock: 5 },
  });
  assert.equal(unsafeUnitEdit.response.status, 409);
  assert.match(unsafeUnitEdit.payload.error, /不能直接更改单位/);

  const outbound = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'out', materialId: created.payload.material.id, quantity: 4, counterparty: '测试项目' },
  });
  assert.equal(outbound.response.status, 201);
  assert.equal(outbound.payload.material.quantity, 6);

  const insufficient = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'out', materialId: created.payload.material.id, quantity: 99 },
  });
  assert.equal(insufficient.response.status, 409);

  const correctionMaterial = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'in', materialName: '登记纠错测试耗材', quantity: 5, unit: '件', category: '测试', safetyStock: 0, note: '成员原入库' },
  });
  assert.equal(correctionMaterial.response.status, 201);
  const memberPartialCorrection = await request(`/api/transactions/${correctionMaterial.payload.transaction.id}/correction`, {
    method: 'POST', session: member, body: { quantity: 2, reason: '入库数量多填两件' },
  });
  assert.equal(memberPartialCorrection.response.status, 201, JSON.stringify(memberPartialCorrection.payload));
  assert.equal(memberPartialCorrection.payload.transaction.type, 'out');
  assert.equal(memberPartialCorrection.payload.transaction.correctionOfId, correctionMaterial.payload.transaction.id);
  assert.equal(memberPartialCorrection.payload.material.quantity, 3);
  const afterPartialCorrection = await request('/api/bootstrap', { session: member });
  const correctedStats = afterPartialCorrection.payload.materialStats.find((item) => item.materialId === correctionMaterial.payload.material.id);
  assert.equal(correctedStats.currentUnit.totalIn, 3);
  assert.equal(correctedStats.currentUnit.totalOut, 0);
  assert.equal(correctedStats.currentUnit.inRecords, 1);
  assert.equal(correctedStats.currentUnit.outRecords, 0);
  assert.equal((await request(`/api/transactions/${correctionMaterial.payload.transaction.id}/correction`, {
    method: 'POST', session: member, body: { quantity: 1, reason: '重复更正' },
  })).response.status, 409);

  const outboundToCorrect = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'out', materialId: correctionMaterial.payload.material.id, quantity: 1, counterparty: '误选项目', note: '成员原出库' },
  });
  assert.equal(outboundToCorrect.response.status, 201);
  const outboundCorrection = await request(`/api/transactions/${outboundToCorrect.payload.transaction.id}/correction`, {
    method: 'POST', session: member, body: { quantity: 1, reason: '重复提交，补回库存' },
  });
  assert.equal(outboundCorrection.response.status, 201);
  assert.equal(outboundCorrection.payload.transaction.type, 'in');
  assert.equal(outboundCorrection.payload.material.quantity, 3);

  const adminOriginal = await request('/api/transactions', {
    method: 'POST', session: admin,
    body: { type: 'in', materialId: correctionMaterial.payload.material.id, quantity: 2, note: '管理员原登记' },
  });
  assert.equal(adminOriginal.response.status, 201);
  assert.equal((await request(`/api/transactions/${adminOriginal.payload.transaction.id}/correction`, {
    method: 'POST', session: member, body: { quantity: 2, reason: '尝试更正他人登记' },
  })).response.status, 403);
  const adminCorrection = await request(`/api/transactions/${adminOriginal.payload.transaction.id}/correction`, {
    method: 'POST', session: admin, body: { quantity: 2, reason: '管理员撤销自己的误登记' },
  });
  assert.equal(adminCorrection.response.status, 201);
  assert.equal(adminCorrection.payload.material.quantity, 3);

  const correctedId = correctionMaterial.payload.material.id;
  const fullyReversed = await request('/api/bootstrap', { session: member });
  assert.equal(fullyReversed.payload.recentlyUsedMaterialIds.includes(correctedId), false);
  const withdrawal = await request('/api/transactions', {
    method: 'POST', session: member, body: { type: 'out', materialId: correctedId, quantity: 3, counterparty: '实际领用两件' },
  });
  assert.equal(withdrawal.response.status, 201);
  const partial = await request(`/api/transactions/${withdrawal.payload.transaction.id}/correction`, {
    method: 'POST', session: admin, body: { quantity: 1, reason: '领用数量多填一件' },
  });
  assert.equal(partial.response.status, 201);
  const memberView = (await request('/api/bootstrap', { session: member })).payload;
  assert.equal(memberView.materialStats.find((item) => item.materialId === correctedId).currentUnit.totalOut, 2);
  assert.equal(memberView.recentlyUsedMaterialIds.includes(correctedId), true);
  assert.equal((await request('/api/bootstrap', { session: admin })).payload.recentlyUsedMaterialIds.includes(correctedId), false);

  const consumedInbound = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'in', materialName: '已被领用的纠错测试耗材', quantity: 2, unit: '件', category: '测试', safetyStock: 0 },
  });
  assert.equal(consumedInbound.response.status, 201);
  assert.equal((await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'out', materialId: consumedInbound.payload.material.id, quantity: 2, counterparty: '已实际领用' },
  })).response.status, 201);
  const insufficientCorrection = await request(`/api/transactions/${consumedInbound.payload.transaction.id}/correction`, {
    method: 'POST', session: member, body: { quantity: 2, reason: '库存已被后续使用' },
  });
  assert.equal(insufficientCorrection.response.status, 409);
  assert.match(insufficientCorrection.payload.error, /不足以冲销/);

  const forbiddenImport = await request('/api/import', { method: 'POST', session: member, body: { rows: [{ name: '越权数据', quantity: 1 }] } });
  assert.equal(forbiddenImport.response.status, 403);

  const invalidImport = await request('/api/import', {
    method: 'POST', session: admin,
    body: { rows: [{ name: '无效库存', quantity: '不是数字' }] },
  });
  assert.equal(invalidImport.response.status, 400);
  assert.match(invalidImport.payload.error, /第 2 行/);

  const duplicateImport = await request('/api/import', {
    method: 'POST', session: admin,
    body: { rows: [{ name: '重复耗材', quantity: 1 }, { name: '重复耗材', quantity: 2 }] },
  });
  assert.equal(duplicateImport.response.status, 400);
  assert.match(duplicateImport.payload.error, /重复耗材/);

  const atomicImport = await request('/api/import', {
    method: 'POST', session: admin,
    body: { rows: [{ name: '不应部分写入的耗材', quantity: 1 }, { name: '测试 滤膜', quantity: 2 }] },
  });
  assert.equal(atomicImport.response.status, 409);
  assert.equal((await request('/api/bootstrap', { session: admin })).payload.materials.some((material) => material.name === '不应部分写入的耗材'), false);

  const unsafeUnitImport = await request('/api/import', {
    method: 'POST', session: admin,
    body: { rows: [{ name: '测试滤膜', category: '过滤耗材', quantity: 8, safetyStock: 3, unit: '包', spec: '50 片/盒' }] },
  });
  assert.equal(unsafeUnitImport.response.status, 409);
  assert.match(unsafeUnitImport.payload.error, /不能通过导入/);

  const imported = await request('/api/import', {
    method: 'POST', session: admin,
    body: { rows: [
      { name: '测试滤膜', category: '过滤耗材', quantity: 8, safetyStock: 3, unit: '盒', spec: '50 片/盒' },
      { name: '测试导管', category: '塑料耗材', quantity: 5, safetyStock: 2, unit: '包', spec: '10 根/包' },
    ] },
  });
  assert.equal(imported.response.status, 200);
  assert.deepEqual(imported.payload, { imported: 2, adjustments: 2 });

  const concurrentWrites = await Promise.all(Array.from({ length: 100 }, (_, index) => request('/api/transactions', {
    method: 'POST', session: member, origin: index % 2 ? secondBaseUrl : baseUrl,
    body: { type: 'in', materialId: created.payload.material.id, quantity: 1, note: '双进程并发测试' },
  })));
  const failedConcurrentWrites = concurrentWrites
    .filter((result) => result.response.status !== 201)
    .map((result) => ({ status: result.response.status, error: result.payload.error }));
  assert.deepEqual(failedConcurrentWrites, []);

  const singleStock = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'in', materialName: '并发单库存测试', category: '并发测试', unit: '件', quantity: 1, note: '并发领用基线' },
  });
  assert.equal(singleStock.response.status, 201, JSON.stringify(singleStock.payload));
  const competingOutbounds = await Promise.all([baseUrl, secondBaseUrl].map((origin) => request('/api/transactions', {
    method: 'POST', session: member, origin,
    body: { type: 'out', materialId: singleStock.payload.material.id, quantity: 1, note: '并发竞争领用' },
  })));
  assert.deepEqual(competingOutbounds.map((result) => result.response.status).sort(), [201, 409]);

  const afterInventory = await request('/api/bootstrap', { session: admin });
  const afterInventoryTransactions = await request('/api/transactions', { session: admin });
  assert.equal(afterInventory.payload.transactions.length, 30);
  assert.deepEqual(afterInventory.payload.transactions, afterInventoryTransactions.payload.transactions.slice(0, 30));
  assert.equal(afterInventory.payload.transactionTotal, afterInventoryTransactions.payload.total);
  assert.ok(afterInventoryTransactions.payload.total > afterInventory.payload.transactions.length);
  const filter = afterInventory.payload.materials.find((material) => material.name === '测试滤膜');
  assert.equal(filter.quantity, 108);
  const materialStats = afterInventory.payload.materialStats.find((item) => item.materialId === filter.id);
  assert.deepEqual(materialStats.currentUnit, { unit: '盒', totalIn: 112, totalOut: 4, inRecords: 102, outRecords: 1 });
  assert.deepEqual(materialStats.otherUnits, []);
  assert.ok(materialStats.lastInAt);
  assert.ok(materialStats.lastOutAt);
  assert.ok(afterInventoryTransactions.payload.transactions.some((record) => record.note === '首次采购' && record.userName === '周子涵'));
  assert.ok(afterInventoryTransactions.payload.transactions.some((record) => record.note === 'Excel 导入库存调整' && record.type === 'in' && record.sourceType === 'inventory_adjustment'));
  assert.ok(afterInventoryTransactions.payload.transactions.some((record) => record.note === 'Excel 导入期初库存' && record.sourceType === 'inventory_adjustment'));
  assert.equal(afterInventory.payload.materials.find((material) => material.id === singleStock.payload.material.id).quantity, 0);
  const concurrentExport = await request('/api/transactions?mode=export', { session: admin });
  assert.deepEqual(afterInventory.payload.materialStats, concurrentExport.payload.materialStats);
  assert.deepEqual(afterInventory.payload.inventorySummaries, concurrentExport.payload.inventorySummaries);
  assert.equal(afterInventory.payload.materialStats.find((item) => item.materialId === correctedId).currentUnit.totalOut, 2);
  const singleStockLedger = concurrentExport.payload.transactions.filter((record) => record.materialId === singleStock.payload.material.id);
  assert.equal(singleStockLedger.reduce((quantity, record) => quantity + (record.type === 'in' ? record.quantity : -record.quantity), 0), 0);
  assert.equal(singleStockLedger.filter((record) => record.note === '并发竞争领用').length, 1);

  const exportWriteMaterial = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'in', materialName: '导出并发写入测试', category: '并发测试', unit: '件', quantity: 10, note: '导出并发基线' },
  });
  for (let round = 1; round <= 3; round += 1) {
    const [snapshotDuringWrite, writeDuringSnapshot] = await Promise.all([
      request('/api/transactions?mode=export', { session: admin, origin: baseUrl }),
      request('/api/transactions', {
        method: 'POST', session: member, origin: secondBaseUrl,
        body: { type: 'out', materialId: exportWriteMaterial.payload.material.id, quantity: 1, note: `导出期间写入 ${round}` },
      }),
    ]);
    assert.equal(snapshotDuringWrite.response.status, 200, JSON.stringify(snapshotDuringWrite.payload));
    assert.equal(writeDuringSnapshot.response.status, 201, JSON.stringify(writeDuringSnapshot.payload));
    const snapshotMaterial = snapshotDuringWrite.payload.materials.find((material) => material.id === exportWriteMaterial.payload.material.id);
    const snapshotLedger = snapshotDuringWrite.payload.transactions.filter((record) => record.materialId === exportWriteMaterial.payload.material.id);
    assert.equal(
      snapshotLedger.reduce((quantity, record) => quantity + (record.type === 'in' ? record.quantity : -record.quantity), 0),
      snapshotMaterial.quantity,
    );
    assert.ok([10 - round, 11 - round].includes(snapshotMaterial.quantity));
  }

  const bootstrapWriteMaterial = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'in', materialName: '首页并发快照测试', category: '并发测试', unit: '件', quantity: 10, note: '首页并发基线' },
  });
  assert.equal(bootstrapWriteMaterial.response.status, 201, JSON.stringify(bootstrapWriteMaterial.payload));
  for (let round = 1; round <= 3; round += 1) {
    const [bootstrapDuringWrite, writeDuringBootstrap] = await Promise.all([
      request('/api/bootstrap', { session: admin, origin: baseUrl }),
      request('/api/transactions', {
        method: 'POST', session: member, origin: secondBaseUrl,
        body: { type: 'out', materialId: bootstrapWriteMaterial.payload.material.id, quantity: 1, note: `首页期间写入 ${round}` },
      }),
    ]);
    assert.equal(bootstrapDuringWrite.response.status, 200, JSON.stringify(bootstrapDuringWrite.payload));
    assert.equal(writeDuringBootstrap.response.status, 201, JSON.stringify(writeDuringBootstrap.payload));
    const snapshotMaterial = bootstrapDuringWrite.payload.materials.find((material) => material.id === bootstrapWriteMaterial.payload.material.id);
    const snapshotLedger = bootstrapDuringWrite.payload.transactions.filter((record) => record.materialId === bootstrapWriteMaterial.payload.material.id);
    const stats = bootstrapDuringWrite.payload.materialStats.find((item) => item.materialId === snapshotMaterial.id).currentUnit;
    assert.equal(stats.totalIn - stats.totalOut, snapshotMaterial.quantity);
    assert.equal(
      snapshotLedger.reduce((quantity, record) => quantity + (record.type === 'in' ? record.quantity : -record.quantity), 0),
      snapshotMaterial.quantity,
    );
    assert.ok([10 - round, 11 - round].includes(snapshotMaterial.quantity));
  }

  const lockDatabase = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'));
  lockDatabase.exec('BEGIN IMMEDIATE');
  try {
    const busy = await request('/api/transactions', {
      method: 'POST', session: member,
      body: { type: 'in', materialId: created.payload.material.id, quantity: 1, note: '不应保存' },
    });
    assert.equal(busy.response.status, 503);
    assert.equal(busy.response.headers.get('retry-after'), '2');
    assert.match(busy.payload.error, /本次操作未保存/);
  } finally {
    lockDatabase.exec('ROLLBACK');
    lockDatabase.close();
  }

  const forbiddenUser = await request('/api/users', { method: 'POST', session: member, body: { name: '越权成员', username: 'forbidden', password: '123456' } });
  assert.equal(forbiddenUser.response.status, 403);

  const createdUser = await request('/api/users', { method: 'POST', session: admin, body: { name: '测试成员', username: 'api_test', password: 'oldpass1', role: 'member', groupId: createdGroup.payload.group.id, tagIds: [createdTag.payload.tag.id] } });
  assert.equal(createdUser.response.status, 201);
  assert.equal(createdUser.payload.user.groupId, createdGroup.payload.group.id);
  assert.deepEqual(createdUser.payload.user.tagIds, [createdTag.payload.tag.id]);
  const sameNameUser = await request('/api/users', {
    method: 'POST', session: admin,
    body: { name: '测试成员', username: 'api_same_name', password: 'samepass1', role: 'member', groupId: createdGroup.payload.group.id },
  });
  assert.equal(sameNameUser.response.status, 201);
  assert.notEqual(sameNameUser.payload.user.id, createdUser.payload.user.id);
  const sameNameSession = await login('api_same_name', 'samepass1');
  const sameNameProfile = await request('/api/profile', {
    method: 'PATCH', session: sameNameSession,
    body: { name: '同名成员改名后', note: '成员自行更新资料' },
  });
  assert.equal(sameNameProfile.response.status, 200);
  assert.equal(sameNameProfile.payload.user.id, sameNameUser.payload.user.id);
  const profileAudit = await request('/api/audit-logs?mode=export&type=user', { session: admin });
  const profileAuditEntry = profileAudit.payload.items.find((item) => item.action === 'user.profile_update' && item.targetId === sameNameUser.payload.user.id);
  assert.ok(profileAuditEntry);
  assert.equal(profileAuditEntry.before.name, '测试成员');
  assert.equal(profileAuditEntry.after.name, '同名成员改名后');
  const groupedMember = await login('api_test', 'oldpass1');
  const groupedOutbound = await request('/api/transactions', {
    method: 'POST', session: groupedMember,
    body: { type: 'out', materialId: created.payload.material.id, quantity: 1, counterparty: '器件测试', note: '组织分组统计测试' },
  });
  assert.equal(groupedOutbound.response.status, 201);
  assert.equal(groupedOutbound.payload.transaction.groupId, createdGroup.payload.group.id);
  assert.equal(groupedOutbound.payload.transaction.groupName, '器件测试组');
  assert.equal(groupedOutbound.payload.transaction.sourceType, 'manual');
  assert.equal((await request(`/api/groups/${createdGroup.payload.group.id}`, { method: 'PATCH', session: admin, body: { name: '器件组织' } })).response.status, 200);
  const afterGroupRename = await request('/api/bootstrap', { session: admin });
  const afterGroupRenameTransactions = await request('/api/transactions', { session: admin });
  const historicalGroupRecord = afterGroupRenameTransactions.payload.transactions.find((record) => record.note === '组织分组统计测试');
  assert.equal(historicalGroupRecord.groupName, '器件测试组');
  const updatedUser = await request(`/api/users/${createdUser.payload.user.id}`, {
    method: 'PATCH', session: admin,
    body: { username: 'api_test_new', name: '更新后的成员', note: '负责器件测试组耗材', role: 'admin', groupId: createdGroup.payload.group.id, tagIds: [createdTag.payload.tag.id] },
  });
  assert.equal(updatedUser.response.status, 200);
  assert.equal(updatedUser.payload.user.id, createdUser.payload.user.id);
  assert.equal(updatedUser.payload.user.username, 'api_test_new');
  assert.equal(updatedUser.payload.user.name, '更新后的成员');
  assert.equal(updatedUser.payload.user.note, '负责器件测试组耗材');
  assert.equal(updatedUser.payload.user.role, 'admin');
  assert.deepEqual(updatedUser.payload.user.tagIds, [createdTag.payload.tag.id]);
  const afterUserRenameTransactions = await request('/api/transactions', { session: admin });
  const historicalUserRecord = afterUserRenameTransactions.payload.transactions.find((record) => record.note === '组织分组统计测试');
  assert.equal(historicalUserRecord.userId, createdUser.payload.user.id);
  assert.equal(historicalUserRecord.userName, '测试成员');
  const duplicateUsername = await request(`/api/users/${createdUser.payload.user.id}`, {
    method: 'PATCH', session: admin,
    body: { username: 'STUDENT', name: '更新后的成员', role: 'admin', groupId: createdGroup.payload.group.id },
  });
  assert.equal(duplicateUsername.response.status, 409);

  const ordinaryAdmin = await login('api_test_new', 'oldpass1');
  const ordinaryAdminSelfGroup = await request('/api/profile', {
    method: 'PATCH', session: ordinaryAdmin,
    body: { name: '更新后的成员', note: '负责器件测试组耗材', groupId: adminBootstrap.payload.groups[0].id, tagIds: [createdTag.payload.tag.id] },
  });
  assert.equal(ordinaryAdminSelfGroup.response.status, 200);
  assert.equal(ordinaryAdminSelfGroup.payload.user.groupId, adminBootstrap.payload.groups[0].id);
  const memberSelfGroup = await request('/api/profile', {
    method: 'PATCH', session: member,
    body: { name: '周子涵', note: '负责移液耗材', groupId: createdGroup.payload.group.id, tagIds: [] },
  });
  assert.equal(memberSelfGroup.response.status, 403);
  const ordinaryAdminSettings = await request('/api/settings', {
    method: 'PATCH', session: ordinaryAdmin,
    body: { appName: '系统管理员已更新', labName: '示例材料研究实验室', brandIcon: '' },
  });
  assert.equal(ordinaryAdminSettings.response.status, 200);
  const ordinaryAdminCreatesAdmin = await request('/api/users', {
    method: 'POST', session: ordinaryAdmin,
    body: { username: 'second_admin', name: '第二管理员', password: 'password8', role: 'admin', groupId: createdGroup.payload.group.id },
  });
  assert.equal(ordinaryAdminCreatesAdmin.response.status, 403);
  const ordinaryAdminManagesOwner = await request(`/api/users/${adminBootstrap.payload.user.id}/reset-password`, {
    method: 'POST', session: ordinaryAdmin, body: { newPassword: 'password9' },
  });
  assert.equal(ordinaryAdminManagesOwner.response.status, 403);

  const inventoryAccount = await request('/api/users', {
    method: 'POST', session: ordinaryAdmin,
    body: { username: 'inventory_manager', name: '库存管理员', password: 'inventory8', role: 'inventory', groupId: createdGroup.payload.group.id },
  });
  assert.equal(inventoryAccount.response.status, 201);
  assert.equal(inventoryAccount.payload.user.role, 'inventory');
  const inventoryAdmin = await login('inventory_manager', 'inventory8');
  const inventoryBootstrap = await request('/api/bootstrap', { session: inventoryAdmin });
  assert.equal(inventoryBootstrap.response.status, 200);
  assert.equal(inventoryBootstrap.payload.members.length, 0);
  assert.ok(inventoryBootstrap.payload.transactions.some((record) => record.userName === '周子涵'));
  assert.equal((await request('/api/settings', {
    method: 'PATCH', session: inventoryAdmin,
    body: { appName: '越权修改', labName: '越权修改', brandIcon: '' },
  })).response.status, 403);
  assert.equal((await request('/api/groups', { method: 'POST', session: inventoryAdmin, body: { name: '越权分组' } })).response.status, 403);
  assert.equal((await request('/api/audit-logs', { session: member })).response.status, 403);
  assert.equal((await request('/api/audit-logs', { session: inventoryAdmin })).response.status, 403);
  const auditPage = await request('/api/audit-logs?pageSize=2&type=user', { session: admin });
  assert.equal(auditPage.response.status, 200, JSON.stringify(auditPage.payload));
  assert.equal(auditPage.payload.items.length, 2);
  assert.equal(auditPage.payload.hasMore, true);
  assert.ok(auditPage.payload.nextCursor);
  assert.ok(auditPage.payload.items.every((item) => item.targetType === 'user'));
  const auditNextPage = await request(`/api/audit-logs?pageSize=2&type=user&cursor=${encodeURIComponent(auditPage.payload.nextCursor)}`, { session: admin });
  assert.equal(auditNextPage.response.status, 200, JSON.stringify(auditNextPage.payload));
  assert.ok(auditNextPage.payload.items.every((item) => !auditPage.payload.items.some((first) => first.id === item.id)));
  const auditExport = await request('/api/audit-logs?mode=export&type=user', { session: admin });
  assert.equal(auditExport.response.status, 200, JSON.stringify(auditExport.payload));
  assert.equal(auditExport.payload.items.length, auditExport.payload.total);
  assert.ok(auditExport.payload.items.some((item) => item.action === 'user.create' && item.targetName === '库存管理员'));
  assert.doesNotMatch(JSON.stringify(auditExport.payload), /inventory8|password8|oldpass1|passwordHash|brandIcon|salt/);
  const auditExportWithCursor = await request(`/api/audit-logs?mode=export&type=user&cursor=${encodeURIComponent(auditPage.payload.nextCursor)}`, { session: admin });
  assert.equal(auditExportWithCursor.response.status, 200, JSON.stringify(auditExportWithCursor.payload));
  assert.equal(auditExportWithCursor.payload.items.length, auditExportWithCursor.payload.total);
  const auditTotalBeforeFailure = (await request('/api/audit-logs', { session: admin })).payload.total;
  const failedManagementAction = await request('/api/groups', {
    method: 'POST', session: admin, body: { name: '' },
  });
  assert.equal(failedManagementAction.response.status, 400);
  assert.equal((await request('/api/audit-logs', { session: admin })).payload.total, auditTotalBeforeFailure);
  assert.equal((await request('/api/audit-logs?pageSize=0', { session: admin })).response.status, 400);
  assert.equal((await request('/api/audit-logs?type=unknown', { session: admin })).response.status, 400);
  assert.equal((await request('/api/audit-logs?cursor=invalid', { session: admin })).response.status, 400);
  assert.equal((await request('/api/users', {
    method: 'POST', session: inventoryAdmin,
    body: { username: 'forbidden_member', name: '越权成员', password: 'password8', role: 'member' },
  })).response.status, 403);
  const inventoryMaterial = await request('/api/materials', {
    method: 'POST', session: inventoryAdmin,
    body: { name: '库存管理员创建的耗材', category: '测试', spec: 'A 型', unit: '件', safetyStock: 2 },
  });
  assert.equal(inventoryMaterial.response.status, 201);

  const probePeerAccount = await request('/api/users', {
    method: 'POST', session: ordinaryAdmin,
    body: { username: 'probe_peer', name: '探针协作成员', password: 'probepass8', role: 'member', groupId: adminBootstrap.payload.groups[0].id },
  });
  assert.equal(probePeerAccount.response.status, 201);
  const probePeer = await login('probe_peer', 'probepass8');
  const studentUser = adminBootstrap.payload.members.find((candidate) => candidate.username === 'student');
  assert.ok(studentUser);

  const trackedProbe = await request('/api/materials', {
    method: 'POST', session: inventoryAdmin,
    body: {
      name: 'Multi75E-G 探针', category: '探针', spec: '10 根/盒', unit: '根', safetyStock: 2, trackingMode: 'tracked',
      positionCodeHelp: '1-1 表示第一行第一个', usageContextHelp: '填写实验项目或样品编号',
    },
  });
  assert.equal(trackedProbe.response.status, 201);
  assert.equal(trackedProbe.payload.material.trackingMode, 'tracked');
  assert.equal(trackedProbe.payload.material.positionCodeHelp, '1-1 表示第一行第一个');
  assert.equal(trackedProbe.payload.material.usageContextHelp, '填写实验项目或样品编号');
  const trackedImport = await request('/api/import', {
    method: 'POST', session: inventoryAdmin,
    body: { rows: [{ name: 'Multi75E-G 探针', category: '探针', quantity: 10, safetyStock: 2, unit: '根', spec: '10 根/盒' }] },
  });
  assert.equal(trackedImport.response.status, 409);
  assert.match(trackedImport.payload.error, /状态化库存/);
  const emptyTrackedInventory = await request(`/api/inventory-units?materialId=${trackedProbe.payload.material.id}`, { session: member });
  assert.equal(emptyTrackedInventory.response.status, 200);
  assert.equal(emptyTrackedInventory.payload.units.length, 0);
  assert.equal(emptyTrackedInventory.payload.statuses.length, 3);
  const newStatus = emptyTrackedInventory.payload.statuses.find((status) => status.code === 'new');
  const usedStatus = emptyTrackedInventory.payload.statuses.find((status) => status.code === 'active');
  const unavailableStatus = emptyTrackedInventory.payload.statuses.find((status) => status.code === 'unavailable');
  assert.ok(newStatus && usedStatus && unavailableStatus);

  const ordinaryTrackedTransaction = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'in', materialId: trackedProbe.payload.material.id, quantity: 1 },
  });
  assert.equal(ordinaryTrackedTransaction.response.status, 409);
  assert.match(ordinaryTrackedTransaction.payload.error, /状态化库存/);

  const probeBox = await request('/api/inventory-units', {
    method: 'POST', session: member,
    body: {
      materialId: trackedProbe.payload.material.id,
      unitType: 'container',
      label: '260705-探针2',
      capacity: 10,
      counterparty: '探针采购入库',
      note: '第一批盒装探针',
      balances: [
        { statusId: newStatus.id, accessScope: 'shared', quantity: 1, positionCode: '1-1' },
        { statusId: newStatus.id, accessScope: 'shared', quantity: 1, positionCode: '1-2' },
        { statusId: newStatus.id, accessScope: 'shared', quantity: 1, positionCode: '2-1' },
      ],
    },
  });
  assert.equal(probeBox.response.status, 201, JSON.stringify(probeBox.payload));
  assert.equal(probeBox.payload.unit.quantity, 3);
  assert.equal(probeBox.payload.summary.total, 3);
  assert.equal(probeBox.payload.summary.sharedUsable, 3);
  assert.ok(probeBox.payload.unit.balances.some((balance) => balance.displayCode === '260705-探针2-2-1'));

  const probeInboundRecords = await request('/api/transactions', { session: member });
  const positionOneInbound = probeInboundRecords.payload.transactions.find((record) => record.inventoryUnitId === probeBox.payload.unit.id && record.positionCode === '1-1' && record.type === 'in');
  const positionTwoInbound = probeInboundRecords.payload.transactions.find((record) => record.inventoryUnitId === probeBox.payload.unit.id && record.positionCode === '1-2' && record.type === 'in');
  assert.ok(positionOneInbound && positionTwoInbound);
  assert.equal((await request(`/api/transactions/${positionOneInbound.id}/correction`, {
    method: 'POST', session: probePeer, body: { quantity: 1, reason: '尝试更正他人的探针登记' },
  })).response.status, 403);
  const positionedCorrection = await request(`/api/transactions/${positionOneInbound.id}/correction`, {
    method: 'POST', session: member, body: { quantity: 1, reason: '盒内位置误录，先冲销' },
  });
  assert.equal(positionedCorrection.response.status, 201, JSON.stringify(positionedCorrection.payload));
  assert.equal(positionedCorrection.payload.material.quantity, 2);
  assert.equal((await request(`/api/transactions/${positionOneInbound.id}/correction`, {
    method: 'POST', session: ordinaryAdmin, body: { quantity: 1, reason: '不能重复冲销' },
  })).response.status, 409);
  const adminPositionCorrection = await request(`/api/transactions/${positionTwoInbound.id}/correction`, {
    method: 'POST', session: ordinaryAdmin, body: { quantity: 1, reason: '管理员修正成员登记' },
  });
  assert.equal(adminPositionCorrection.response.status, 201);
  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'in', quantity: 1, toStatusId: newStatus.id, toAccessScope: 'shared', toPositionCode: '1-1', note: '纠错后重新登记' },
  })).response.status, 200);
  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'in', quantity: 1, toStatusId: newStatus.id, toAccessScope: 'shared', toPositionCode: '1-2', note: '管理员纠错后重新登记' },
  })).response.status, 200);

  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'in', quantity: 1, toStatusId: newStatus.id, toAccessScope: 'shared', toPositionCode: '7-7', note: '并发格位基线' },
  })).response.status, 200);
  const competingPositionOutbounds = await Promise.all([baseUrl, secondBaseUrl].map((origin) => request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member, origin,
    body: { operation: 'out', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'shared', fromPositionCode: '7-7', note: '并发格位竞争' },
  })));
  assert.deepEqual(competingPositionOutbounds.map((result) => result.response.status).sort(), [200, 409]);
  const afterPositionCompetition = await request(`/api/inventory-units?unitId=${probeBox.payload.unit.id}`, { session: member });
  assert.equal(afterPositionCompetition.payload.units[0].balances.some((balance) => balance.positionCode === '7-7'), false);

  const searchedProbe = await request(`/api/inventory-units?materialId=${trackedProbe.payload.material.id}&q=2-1`, { session: probePeer });
  assert.equal(searchedProbe.payload.units.length, 1);
  assert.equal(searchedProbe.payload.units[0].balances.find((balance) => balance.positionCode === '2-1').ownerName, '');
  const searchedProbeByFullCode = await request(`/api/inventory-units?q=${encodeURIComponent('260705-探针2-2-1')}`, { session: probePeer });
  assert.equal(searchedProbeByFullCode.payload.units.length, 1);
  assert.equal(searchedProbeByFullCode.payload.units[0].id, probeBox.payload.unit.id);
  const searchedProbeByBoxAndPosition = await request(`/api/inventory-units?q=${encodeURIComponent('260705-探针2 2-1')}`, { session: probePeer });
  assert.equal(searchedProbeByBoxAndPosition.payload.units.length, 1);
  assert.equal(searchedProbeByBoxAndPosition.payload.units[0].id, probeBox.payload.unit.id);

  const claimProbe = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: {
      operation: 'access_change', quantity: 1,
      fromStatusId: newStatus.id, fromAccessScope: 'shared', fromPositionCode: '2-1',
      toAccessScope: 'user', toOwnerUserId: studentUser.id,
      note: '260705 探针2-1 设为本人自用',
    },
  });
  assert.equal(claimProbe.response.status, 200, JSON.stringify(claimProbe.payload));
  const claimedBalance = claimProbe.payload.unit.balances.find((balance) => balance.positionCode === '2-1');
  assert.equal(claimedBalance.ownerName, '周子涵');
  assert.equal(claimedBalance.accessScope, 'user');
  const movedPositionCorrection = await request(`/api/transactions/${probeInboundRecords.payload.transactions.find((record) => record.inventoryUnitId === probeBox.payload.unit.id && record.positionCode === '2-1' && record.type === 'in').id}/correction`, {
    method: 'POST', session: member, body: { quantity: 1, reason: '位置已转为自用后不能自动冲销' },
  });
  assert.equal(movedPositionCorrection.response.status, 409);
  assert.match(movedPositionCorrection.payload.error, /后续使用或变更/);

  const peerCannotUseClaimed = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: probePeer,
    body: { operation: 'use', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'user', fromOwnerUserId: studentUser.id, fromPositionCode: '2-1' },
  });
  assert.equal(peerCannotUseClaimed.response.status, 403);
  const inventoryManagerCannotUseClaimed = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: inventoryAdmin,
    body: { operation: 'use', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'user', fromOwnerUserId: studentUser.id, fromPositionCode: '2-1' },
  });
  assert.equal(inventoryManagerCannotUseClaimed.response.status, 403);
  assert.match(inventoryManagerCannotUseClaimed.payload.error, /只有自用人/);
  const systemAdminCannotUseClaimed = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: ordinaryAdmin,
    body: { operation: 'use', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'user', fromOwnerUserId: studentUser.id, fromPositionCode: '2-1' },
  });
  assert.equal(systemAdminCannotUseClaimed.response.status, 403);

  const firstSharedProbeUse = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'use', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'shared', fromPositionCode: '1-1', counterparty: 'A 项目', note: '首次使用自动启用' },
  });
  assert.equal(firstSharedProbeUse.response.status, 200, JSON.stringify(firstSharedProbeUse.payload));
  assert.equal(firstSharedProbeUse.payload.transaction, null);
  assert.equal(firstSharedProbeUse.payload.inventoryEvent.eventType, 'use');
  assert.equal(firstSharedProbeUse.payload.inventoryEvent.userName, '周子涵');
  assert.equal(firstSharedProbeUse.payload.inventoryEvent.fromStatusName, '全新');
  assert.equal(firstSharedProbeUse.payload.inventoryEvent.toStatusName, '已启用');
  assert.equal(firstSharedProbeUse.payload.inventoryEvent.counterparty, 'A 项目');
  assert.equal(firstSharedProbeUse.payload.summary.total, 3);
  assert.equal(firstSharedProbeUse.payload.unit.balances.find((balance) => balance.positionCode === '1-1').statusId, usedStatus.id);

  const repeatedSharedProbeUse = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: probePeer,
    body: { operation: 'use', quantity: 1, fromStatusId: usedStatus.id, fromAccessScope: 'shared', fromPositionCode: '1-1', counterparty: 'B 项目', note: '已启用探针再次使用' },
  });
  assert.equal(repeatedSharedProbeUse.response.status, 200, JSON.stringify(repeatedSharedProbeUse.payload));
  assert.equal(repeatedSharedProbeUse.payload.inventoryEvent.eventType, 'use');
  assert.equal(repeatedSharedProbeUse.payload.inventoryEvent.fromStatusName, '已启用');
  assert.equal(repeatedSharedProbeUse.payload.inventoryEvent.toStatusName, '已启用');
  assert.equal(repeatedSharedProbeUse.payload.inventoryEvent.userName, '探针协作成员');
  assert.equal(repeatedSharedProbeUse.payload.summary.total, 3);
  assert.equal(repeatedSharedProbeUse.payload.unit.balances.find((balance) => balance.positionCode === '1-1').statusId, usedStatus.id);

  const memberCannotCorrectPeerUse = await request(`/api/inventory-events/${repeatedSharedProbeUse.payload.inventoryEvent.id}/correction`, {
    method: 'POST', session: member, body: { reason: '不能更正他人的登记' },
  });
  assert.equal(memberCannotCorrectPeerUse.response.status, 403);
  const correctedRepeatedUse = await request(`/api/inventory-events/${repeatedSharedProbeUse.payload.inventoryEvent.id}/correction`, {
    method: 'POST', session: probePeer, body: { reason: 'B 重复提交，整笔冲销' },
  });
  assert.equal(correctedRepeatedUse.response.status, 201, JSON.stringify(correctedRepeatedUse.payload));
  assert.equal(correctedRepeatedUse.payload.event.eventType, 'use_correction');
  assert.equal(correctedRepeatedUse.payload.event.correctionOfId, repeatedSharedProbeUse.payload.inventoryEvent.id);
  assert.equal((await request(`/api/inventory-events/${repeatedSharedProbeUse.payload.inventoryEvent.id}/correction`, {
    method: 'POST', session: probePeer, body: { reason: '不能重复更正' },
  })).response.status, 409);
  const correctedUsePage = await request(`/api/transactions?mode=page&pageSize=100&type=use&q=${encodeURIComponent('B 项目')}`, { session: probePeer });
  const originalUsePageItem = correctedUsePage.payload.items.find((item) => item.kind === 'event' && item.event.id === repeatedSharedProbeUse.payload.inventoryEvent.id);
  assert.ok(originalUsePageItem);
  assert.equal(originalUsePageItem.event.corrected, true);

  const peerUsesShared = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: probePeer,
    body: { operation: 'out', quantity: 1, fromStatusId: usedStatus.id, fromAccessScope: 'shared', fromPositionCode: '1-1', counterparty: '公共探针领出库存' },
  });
  assert.equal(peerUsesShared.response.status, 200);
  assert.equal(peerUsesShared.payload.summary.total, 2);

  const firstClaimedProbeUse = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: {
      operation: 'use', quantity: 1,
      fromStatusId: newStatus.id, fromAccessScope: 'user', fromOwnerUserId: studentUser.id, fromPositionCode: '2-1',
      note: '首次启用后仍可继续使用',
    },
  });
  assert.equal(firstClaimedProbeUse.response.status, 200, JSON.stringify(firstClaimedProbeUse.payload));
  assert.equal(firstClaimedProbeUse.payload.inventoryEvent.fromStatusName, '全新');
  assert.equal(firstClaimedProbeUse.payload.inventoryEvent.toStatusName, '已启用');
  const firstClaimedProbeBalance = firstClaimedProbeUse.payload.unit.balances.find((balance) => balance.positionCode === '2-1');
  assert.equal(firstClaimedProbeBalance.statusId, usedStatus.id);
  assert.equal(firstClaimedProbeBalance.accessScope, 'user');
  assert.equal(firstClaimedProbeBalance.ownerUserId, studentUser.id);
  assert.equal(firstClaimedProbeUse.payload.summary.total, 2);
  assert.equal(firstClaimedProbeUse.payload.summary.usable, 2);
  const bootstrapAfterProbeUse = await request('/api/bootstrap', { session: member });
  assert.equal(bootstrapAfterProbeUse.payload.recentlyUsedMaterialIds[0], trackedProbe.payload.material.id);

  const stateChangeCannotMoveAnotherPosition = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: {
      operation: 'state_change', quantity: 1,
      fromStatusId: usedStatus.id, fromAccessScope: 'user', fromOwnerUserId: studentUser.id, fromPositionCode: '2-1',
      toStatusId: unavailableStatus.id, toPositionCode: '2-2',
    },
  });
  assert.equal(stateChangeCannotMoveAnotherPosition.response.status, 400);
  assert.match(stateChangeCannotMoveAnotherPosition.payload.error, /调整格位/);
  const probeAfterRejectedMove = await request(`/api/inventory-units?unitId=${probeBox.payload.unit.id}`, { session: member });
  assert.ok(probeAfterRejectedMove.payload.units[0].balances.some((balance) => balance.positionCode === '2-1' && balance.statusId === usedStatus.id));
  assert.ok(!probeAfterRejectedMove.payload.units[0].balances.some((balance) => balance.positionCode === '2-2'));

  const markProbeUnavailable = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: {
      operation: 'state_change', quantity: 1,
      fromStatusId: usedStatus.id, fromAccessScope: 'user', fromOwnerUserId: studentUser.id, fromPositionCode: '2-1',
      toStatusId: unavailableStatus.id,
      note: '针尖损坏',
    },
  });
  assert.equal(markProbeUnavailable.response.status, 200);
  assert.equal(markProbeUnavailable.payload.summary.total, 2);
  assert.equal(markProbeUnavailable.payload.summary.unavailable, 1);
  assert.equal(markProbeUnavailable.payload.summary.sharedUsable, 1);

  const memberCannotRestoreTerminal = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: {
      operation: 'state_change', quantity: 1,
      fromStatusId: unavailableStatus.id, fromAccessScope: 'user', fromOwnerUserId: studentUser.id, fromPositionCode: '2-1',
      toStatusId: newStatus.id,
    },
  });
  assert.equal(memberCannotRestoreTerminal.response.status, 403);
  const unavailableCannotBeIssued = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'out', quantity: 1, fromStatusId: unavailableStatus.id, fromAccessScope: 'user', fromOwnerUserId: studentUser.id, fromPositionCode: '2-1' },
  });
  assert.equal(unavailableCannotBeIssued.response.status, 409);
  const disposeProbe = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: {
      operation: 'dispose', quantity: 1,
      fromStatusId: unavailableStatus.id, fromAccessScope: 'user', fromOwnerUserId: studentUser.id, fromPositionCode: '2-1',
      counterparty: '实验室废弃物', note: '损坏后处置',
    },
  });
  assert.equal(disposeProbe.response.status, 200);
  assert.equal(disposeProbe.payload.transaction.operation, 'dispose');
  assert.equal(disposeProbe.payload.summary.total, 1);

  const inboundOwnProbe = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: probePeer,
    body: {
      operation: 'in', quantity: 1, toStatusId: usedStatus.id,
      toAccessScope: 'user', toOwnerUserId: probePeerAccount.payload.user.id, toPositionCode: '3-1',
      counterparty: '归还可复用探针',
    },
  });
  assert.equal(inboundOwnProbe.response.status, 200);
  assert.equal(inboundOwnProbe.payload.summary.total, 2);
  assert.equal(inboundOwnProbe.payload.summary.reservedUsable, 1);
  const peerCannotInboundForStudent = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: probePeer,
    body: { operation: 'in', quantity: 1, toStatusId: usedStatus.id, toAccessScope: 'user', toOwnerUserId: studentUser.id, toPositionCode: '3-2' },
  });
  assert.equal(peerCannotInboundForStudent.response.status, 403);
  const inventoryManagerCannotInboundForStudent = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: inventoryAdmin,
    body: { operation: 'in', quantity: 1, toStatusId: usedStatus.id, toAccessScope: 'user', toOwnerUserId: studentUser.id, toPositionCode: '3-2' },
  });
  assert.equal(inventoryManagerCannotInboundForStudent.response.status, 403);
  const adminCanInboundForStudent = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: ordinaryAdmin,
    body: { operation: 'in', quantity: 1, toStatusId: usedStatus.id, toAccessScope: 'user', toOwnerUserId: studentUser.id, toPositionCode: '3-2' },
  });
  assert.equal(adminCanInboundForStudent.response.status, 200);
  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: ordinaryAdmin,
    body: { operation: 'in', quantity: 1, toStatusId: newStatus.id, toAccessScope: 'shared', toPositionCode: '3-2' },
  })).response.status, 409);
  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: ordinaryAdmin,
    body: { operation: 'in', quantity: 2, toStatusId: newStatus.id, toAccessScope: 'shared', toPositionCode: '9-9' },
  })).response.status, 400);
  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: ordinaryAdmin,
    body: {
      operation: 'out', quantity: 1, fromStatusId: usedStatus.id, fromAccessScope: 'user',
      fromOwnerUserId: studentUser.id, fromPositionCode: '3-2', counterparty: '权限回归清理',
    },
  })).response.status, 200);

  const peerClaimsShared = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: probePeer,
    body: {
      operation: 'access_change', quantity: 1,
      fromStatusId: newStatus.id, fromAccessScope: 'shared', fromPositionCode: '1-2',
      toAccessScope: 'user', toOwnerUserId: probePeerAccount.payload.user.id,
    },
  });
  assert.equal(peerClaimsShared.response.status, 200);
  const studentCannotUsePeerProbe = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'out', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'user', fromOwnerUserId: probePeerAccount.payload.user.id, fromPositionCode: '1-2' },
  });
  assert.equal(studentCannotUsePeerProbe.response.status, 403);
  const peerReleasesProbe = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: probePeer,
    body: {
      operation: 'access_change', quantity: 1,
      fromStatusId: newStatus.id, fromAccessScope: 'user', fromOwnerUserId: probePeerAccount.payload.user.id, fromPositionCode: '1-2',
      toAccessScope: 'shared',
    },
  });
  assert.equal(peerReleasesProbe.response.status, 200);

  const inactiveOwnerProbe = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: ordinaryAdmin,
    body: {
      operation: 'in', quantity: 1, toStatusId: usedStatus.id,
      toAccessScope: 'user', toOwnerUserId: probePeerAccount.payload.user.id, toPositionCode: '4-1',
      counterparty: '停用成员库存测试',
    },
  });
  assert.equal(inactiveOwnerProbe.response.status, 200);
  assert.equal((await request(`/api/users/${probePeerAccount.payload.user.id}/status`, {
    method: 'PATCH', session: ordinaryAdmin, body: { active: false },
  })).response.status, 200);
  const deleteOwnerWithInventory = await request(`/api/users/${probePeerAccount.payload.user.id}`, {
    method: 'DELETE', session: ordinaryAdmin,
  });
  assert.equal(deleteOwnerWithInventory.response.status, 409);
  assert.match(deleteOwnerWithInventory.payload.error, /自用库存/);
  const releaseInactiveOwnerProbe = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: ordinaryAdmin,
    body: {
      operation: 'access_change', quantity: 1,
      fromStatusId: usedStatus.id, fromAccessScope: 'user', fromOwnerUserId: probePeerAccount.payload.user.id, fromPositionCode: '4-1',
      toAccessScope: 'shared',
    },
  });
  assert.equal(releaseInactiveOwnerProbe.response.status, 200);
  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: inventoryAdmin,
    body: { operation: 'out', quantity: 1, fromStatusId: usedStatus.id, fromAccessScope: 'shared', fromPositionCode: '4-1' },
  })).response.status, 200);
  assert.equal((await request(`/api/users/${probePeerAccount.payload.user.id}/status`, {
    method: 'PATCH', session: ordinaryAdmin, body: { active: true },
  })).response.status, 200);
  const reenabledProbePeer = await login('probe_peer', 'probepass8');

  const forbiddenCustomStatus = await request('/api/inventory-statuses', {
    method: 'POST', session: member,
    body: { materialId: trackedProbe.payload.material.id, name: '待清洁', usable: false },
  });
  assert.equal(forbiddenCustomStatus.response.status, 403);
  const customStatus = await request('/api/inventory-statuses', {
    method: 'POST', session: inventoryAdmin,
    body: { materialId: trackedProbe.payload.material.id, name: '待清洁', usable: false, terminal: false },
  });
  assert.equal(customStatus.response.status, 201);
  assert.match(customStatus.payload.status.code, /^status-/);

  const fallbackMaterial = await request('/api/materials', {
    method: 'POST', session: inventoryAdmin,
    body: { name: '自定义启用状态探针', category: '探针', unit: '根', trackingMode: 'tracked' },
  });
  const fallbackInventory = await request(`/api/inventory-units?materialId=${fallbackMaterial.payload.material.id}`, { session: inventoryAdmin });
  const fallbackNewStatus = fallbackInventory.payload.statuses.find((status) => status.code === 'new');
  const fallbackActiveStatus = fallbackInventory.payload.statuses.find((status) => status.code === 'active');
  const fallbackUsableStatus = await request('/api/inventory-statuses', {
    method: 'POST', session: inventoryAdmin,
    body: { materialId: fallbackMaterial.payload.material.id, name: '清洗后可用', usable: true },
  });
  assert.equal((await request(`/api/inventory-statuses/${fallbackActiveStatus.id}`, {
    method: 'PATCH', session: inventoryAdmin, body: { active: false },
  })).response.status, 200);
  const fallbackUnit = await request('/api/inventory-units', {
    method: 'POST', session: inventoryAdmin,
    body: {
      materialId: fallbackMaterial.payload.material.id,
      unitType: 'container', label: 'FALLBACK-01', capacity: 1,
      balances: [{ statusId: fallbackNewStatus.id, accessScope: 'shared', positionCode: '1-1', quantity: 1 }],
    },
  });
  const fallbackFirstUse = await request(`/api/inventory-units/${fallbackUnit.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'use', quantity: 1, fromStatusId: fallbackNewStatus.id, fromAccessScope: 'shared', fromPositionCode: '1-1' },
  });
  assert.equal(fallbackFirstUse.response.status, 200, JSON.stringify(fallbackFirstUse.payload));
  assert.equal(fallbackFirstUse.payload.inventoryEvent.toStatusId, fallbackUsableStatus.payload.status.id);
  assert.equal(fallbackFirstUse.payload.summary.total, 1);

  const noTargetMaterial = await request('/api/materials', {
    method: 'POST', session: inventoryAdmin,
    body: { name: '缺少启用状态探针', category: '探针', unit: '根', trackingMode: 'tracked' },
  });
  const noTargetInventory = await request(`/api/inventory-units?materialId=${noTargetMaterial.payload.material.id}`, { session: inventoryAdmin });
  const noTargetNewStatus = noTargetInventory.payload.statuses.find((status) => status.code === 'new');
  const noTargetActiveStatus = noTargetInventory.payload.statuses.find((status) => status.code === 'active');
  assert.equal((await request(`/api/inventory-statuses/${noTargetActiveStatus.id}`, {
    method: 'PATCH', session: inventoryAdmin, body: { active: false },
  })).response.status, 200);
  const noTargetUnit = await request('/api/inventory-units', {
    method: 'POST', session: inventoryAdmin,
    body: {
      materialId: noTargetMaterial.payload.material.id,
      unitType: 'container', label: 'NO-TARGET-01', capacity: 1,
      balances: [{ statusId: noTargetNewStatus.id, accessScope: 'shared', positionCode: '1-1', quantity: 1 }],
    },
  });
  const rejectedFirstUse = await request(`/api/inventory-units/${noTargetUnit.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'use', quantity: 1, fromStatusId: noTargetNewStatus.id, fromAccessScope: 'shared', fromPositionCode: '1-1' },
  });
  assert.equal(rejectedFirstUse.response.status, 409);
  assert.match(rejectedFirstUse.payload.error, /已启用/);
  const unchangedNoTargetUnit = await request(`/api/inventory-units?unitId=${noTargetUnit.payload.unit.id}`, { session: member });
  assert.equal(unchangedNoTargetUnit.payload.units[0].balances[0].statusId, noTargetNewStatus.id);

  const trackedEvents = await request(`/api/inventory-events?materialId=${trackedProbe.payload.material.id}`, { session: reenabledProbePeer });
  assert.equal(trackedEvents.response.status, 200);
  assert.ok(trackedEvents.payload.total >= 5);
  const eventPath = `/api/inventory-events?materialId=${trackedProbe.payload.material.id}`;
  const limitedEvents = await request(eventPath + '&limit=1', { session: reenabledProbePeer });
  assert.deepEqual(limitedEvents.payload, { total: trackedEvents.payload.total, events: trackedEvents.payload.events.slice(0, 1) });
  const disposal = trackedEvents.payload.events.find((event) => event.note === '损坏后处置');
  const byUnit = eventPath + '&unitId=' + disposal.inventoryUnitId;
  const sameUnit = trackedEvents.payload.events.filter((event) => event.inventoryUnitId === disposal.inventoryUnitId);
  assert.deepEqual((await request(byUnit, { session: member })).payload, { events: sameUnit, total: sameUnit.length });
  assert.deepEqual((await request(byUnit + '&q=损坏后处置', { session: member })).payload, { events: [disposal], total: 1 });
  assert.deepEqual((await request(byUnit + '&q=%25_', { session: member })).payload, { events: [], total: 0 });
  assert.deepEqual((await request(eventPath + '&unitId=' + randomUUID(), { session: member })).payload, { events: [], total: 0 });
  assert.ok(trackedEvents.payload.events.some((event) => event.eventType === 'dispose' && event.note === '损坏后处置' && event.fromPositionCode === '2-1'));
  assert.equal((await request(`/api/inventory-events/${trackedEvents.payload.events[0].id}`, { method: 'DELETE', session: inventoryAdmin })).response.status, 404);
  const mergedRecords = await request('/api/transactions?includeInventoryEvents=1', { session: member });
  assert.equal(mergedRecords.response.status, 200);
  assert.ok(Array.isArray(mergedRecords.payload.inventoryEvents));
  assert.ok(mergedRecords.payload.inventoryEvents.some((event) => event.materialId === trackedProbe.payload.material.id && event.eventType === 'state_change'));

  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: reenabledProbePeer,
    body: { operation: 'out', quantity: 1, fromStatusId: usedStatus.id, fromAccessScope: 'user', fromOwnerUserId: probePeerAccount.payload.user.id, fromPositionCode: '3-1' },
  })).response.status, 200);
  const emptyProbeBox = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'out', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'shared', fromPositionCode: '1-2' },
  });
  assert.equal(emptyProbeBox.response.status, 200);
  assert.equal(emptyProbeBox.payload.summary.total, 0);
  const unpositionedProbe = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: inventoryAdmin,
    body: { operation: 'in', quantity: 1, toStatusId: newStatus.id, toAccessScope: 'shared', note: '验证未定位库存登记规则' },
  });
  assert.equal(unpositionedProbe.response.status, 200, JSON.stringify(unpositionedProbe.payload));
  const unpositionedBalance = unpositionedProbe.payload.unit.balances.find((balance) => !balance.positionCode && balance.statusId === newStatus.id);
  assert.ok(unpositionedBalance);
  const missingProbePosition = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'use', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'shared', fromPositionCode: '' },
  });
  assert.equal(missingProbePosition.response.status, 400);
  assert.match(missingProbePosition.payload.error, /位置|单件编号/);
  const missingStateChangePosition = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: inventoryAdmin,
    body: { operation: 'state_change', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'shared', fromPositionCode: '', toStatusId: unavailableStatus.id },
  });
  assert.equal(missingStateChangePosition.response.status, 400);
  assert.match(missingStateChangePosition.payload.error, /位置|单件编号/);
  const positionedUnavailableProbe = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: inventoryAdmin,
    body: { operation: 'state_change', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'shared', fromPositionCode: '', toStatusId: unavailableStatus.id, toPositionCode: '3-4', note: '定位后标记不可用' },
  });
  assert.equal(positionedUnavailableProbe.response.status, 200, JSON.stringify(positionedUnavailableProbe.payload));
  assert.equal(positionedUnavailableProbe.payload.inventoryEvent.toPositionCode, '3-4');
  assert.ok(positionedUnavailableProbe.payload.unit.balances.some((balance) => balance.positionCode === '3-4' && balance.statusId === unavailableStatus.id));
  const replenishUnpositionedProbe = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: inventoryAdmin,
    body: { operation: 'in', quantity: 1, toStatusId: newStatus.id, toAccessScope: 'shared', note: '补足首次使用测试库存' },
  });
  assert.equal(replenishUnpositionedProbe.response.status, 200);
  const positionedProbeUse = await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'use', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'shared', fromPositionCode: '', toPositionCode: '3-3', note: '补录具体探针位置' },
  });
  assert.equal(positionedProbeUse.response.status, 200, JSON.stringify(positionedProbeUse.payload));
  assert.equal(positionedProbeUse.payload.inventoryEvent.toPositionCode, '3-3');
  assert.ok(positionedProbeUse.payload.unit.balances.some((balance) => balance.positionCode === '3-3' && balance.statusId === usedStatus.id));
  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'out', quantity: 1, fromStatusId: usedStatus.id, fromAccessScope: 'shared', fromPositionCode: '3-3', note: '清理规则测试库存' },
  })).response.status, 200);
  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: inventoryAdmin,
    body: { operation: 'dispose', quantity: 1, fromStatusId: unavailableStatus.id, fromAccessScope: 'shared', fromPositionCode: '3-4', note: '清理不可用测试库存' },
  })).response.status, 200);
  const archiveProbeBoxByMember = await request(`/api/inventory-units/${probeBox.payload.unit.id}/status`, {
    method: 'PATCH', session: member, body: { status: 'archived' },
  });
  assert.equal(archiveProbeBoxByMember.response.status, 403);
  const archiveProbeBox = await request(`/api/inventory-units/${probeBox.payload.unit.id}/status`, {
    method: 'PATCH', session: inventoryAdmin, body: { status: 'archived' },
  });
  assert.equal(archiveProbeBox.response.status, 200);
  assert.equal(archiveProbeBox.payload.unit.active, false);
  const archivedProbeQr = await request(`/api/inventory-units?unitId=${probeBox.payload.unit.id}`, { session: member });
  assert.equal(archivedProbeQr.response.status, 200);
  assert.equal(archivedProbeQr.payload.units[0].active, false);
  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'in', quantity: 1, toStatusId: newStatus.id, toAccessScope: 'shared' },
  })).response.status, 409);
  assert.equal((await request(`/api/inventory-units/${probeBox.payload.unit.id}/status`, {
    method: 'PATCH', session: inventoryAdmin, body: { status: 'active' },
  })).response.status, 200);
  const deleteEmptyTrackedMaterial = await request(`/api/materials/${trackedProbe.payload.material.id}`, {
    method: 'DELETE', session: ordinaryAdmin,
  });
  assert.equal(deleteEmptyTrackedMaterial.response.status, 200);
  assert.equal((await request(`/api/inventory-units?unitId=${probeBox.payload.unit.id}`, { session: member })).response.status, 404);
  const eventsAfterTrackedDelete = await request(`/api/inventory-events?materialId=${trackedProbe.payload.material.id}`, { session: inventoryAdmin });
  assert.equal(eventsAfterTrackedDelete.response.status, 200);
  assert.ok(eventsAfterTrackedDelete.payload.total >= trackedEvents.payload.total);

  const statefulFilter = await request('/api/materials', {
    method: 'POST', session: inventoryAdmin,
    body: { name: '可清洗过滤芯', category: '过滤耗材', spec: '可重复使用', unit: '个', safetyStock: 2, trackingMode: 'stateful' },
  });
  assert.equal(statefulFilter.response.status, 201);
  const statefulInventory = await request(`/api/inventory-units?materialId=${statefulFilter.payload.material.id}`, { session: member });
  assert.equal(statefulInventory.payload.units.length, 1);
  assert.equal(statefulInventory.payload.units[0].unitType, 'aggregate');
  const statefulNew = statefulInventory.payload.statuses.find((status) => status.code === 'new');
  const statefulUnavailable = statefulInventory.payload.statuses.find((status) => status.code === 'unavailable');
  const aggregateUnit = statefulInventory.payload.units[0];
  const statefulInbound = await request(`/api/inventory-units/${aggregateUnit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'in', quantity: 4, toStatusId: statefulNew.id, toAccessScope: 'shared', counterparty: '过滤芯入库' },
  });
  assert.equal(statefulInbound.response.status, 200);
  assert.equal(statefulInbound.payload.summary.sharedUsable, 4);
  const occupiedStatusSemanticChange = await request(`/api/inventory-statuses/${statefulNew.id}`, {
    method: 'PATCH', session: inventoryAdmin,
    body: { name: '全新滤芯', usable: false, terminal: true },
  });
  assert.equal(occupiedStatusSemanticChange.response.status, 409);
  assert.match(occupiedStatusSemanticChange.payload.error, /仍有库存/);
  const occupiedStatusRename = await request(`/api/inventory-statuses/${statefulNew.id}`, {
    method: 'PATCH', session: inventoryAdmin,
    body: { name: '未启用', usable: true, terminal: false },
  });
  assert.equal(occupiedStatusRename.response.status, 200);
  assert.equal(occupiedStatusRename.payload.status.name, '未启用');
  assert.equal((await request(`/api/materials/${statefulFilter.payload.material.id}`, {
    method: 'PATCH', session: inventoryAdmin,
    body: { ...statefulFilter.payload.material, trackingMode: 'quantity' },
  })).response.status, 409);
  const statefulUnavailableChange = await request(`/api/inventory-units/${aggregateUnit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'state_change', quantity: 1, fromStatusId: statefulNew.id, fromAccessScope: 'shared', toStatusId: statefulUnavailable.id, note: '达到清洗周期' },
  });
  assert.equal(statefulUnavailableChange.response.status, 200);
  assert.equal(statefulUnavailableChange.payload.summary.total, 4);
  assert.equal(statefulUnavailableChange.payload.summary.sharedUsable, 3);
  assert.equal((await request(`/api/inventory-units/${aggregateUnit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'dispose', quantity: 1, fromStatusId: statefulUnavailable.id, fromAccessScope: 'shared', note: '无法再生' },
  })).response.status, 200);
  assert.equal((await request(`/api/inventory-units/${aggregateUnit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'out', quantity: 3, fromStatusId: statefulNew.id, fromAccessScope: 'shared' },
  })).response.status, 200);
  const filterBase = { name: '可清洗过滤芯', category: '过滤耗材', spec: '可重复使用', unit: '个', safetyStock: 2 };
  assert.equal((await request(`/api/materials/${statefulFilter.payload.material.id}`, {
    method: 'PATCH', session: inventoryAdmin, body: { ...filterBase, trackingMode: 'tracked' },
  })).response.status, 200);
  assert.equal((await request(`/api/materials/${statefulFilter.payload.material.id}`, {
    method: 'PATCH', session: inventoryAdmin, body: { ...filterBase, trackingMode: 'stateful' },
  })).response.status, 200);
  assert.equal((await request(`/api/materials/${statefulFilter.payload.material.id}`, {
    method: 'PATCH', session: inventoryAdmin, body: { ...filterBase, trackingMode: 'quantity' },
  })).response.status, 200);

  const genericTrackedMaterial = await request('/api/materials', {
    method: 'POST', session: inventoryAdmin,
    body: { name: '通用追踪单元验收', category: '测试', spec: '批次与序列', unit: 'L', safetyStock: 0, trackingMode: 'tracked' },
  });
  assert.equal(genericTrackedMaterial.response.status, 201);
  const genericTrackedInventory = await request(`/api/inventory-units?materialId=${genericTrackedMaterial.payload.material.id}`, { session: member });
  const genericNewStatus = genericTrackedInventory.payload.statuses.find((status) => status.code === 'new');
  const trackedLot = await request('/api/inventory-units', {
    method: 'POST', session: member,
    body: {
      materialId: genericTrackedMaterial.payload.material.id, unitType: 'lot', label: 'LOT-20260812',
      capacity: 1.5, quantity: 0.5, statusId: genericNewStatus.id, accessScope: 'shared', counterparty: '批次入库',
    },
  });
  assert.equal(trackedLot.response.status, 201, JSON.stringify(trackedLot.payload));
  assert.equal(trackedLot.payload.unit.unitType, 'lot');
  assert.equal(trackedLot.payload.unit.quantity, 0.5);
  const trackedSerial = await request('/api/inventory-units', {
    method: 'POST', session: member,
    body: {
      materialId: genericTrackedMaterial.payload.material.id, unitType: 'position', label: 'SERIAL-001',
      capacity: 1, quantity: 1, statusId: genericNewStatus.id, accessScope: 'shared', counterparty: '序列单件入库',
    },
  });
  assert.equal(trackedSerial.response.status, 201, JSON.stringify(trackedSerial.payload));
  assert.equal(trackedSerial.payload.unit.unitType, 'position');
  assert.equal(trackedSerial.payload.summary.total, 1.5);
  assert.equal((await request('/api/inventory-units', {
    method: 'POST', session: member,
    body: {
      materialId: genericTrackedMaterial.payload.material.id, unitType: 'position', label: 'SERIAL-001',
      capacity: 1, quantity: 1, statusId: genericNewStatus.id, accessScope: 'shared',
    },
  })).response.status, 409);
  assert.equal((await request(`/api/inventory-units/${trackedLot.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'out', quantity: 0.5, fromStatusId: genericNewStatus.id, fromAccessScope: 'shared' },
  })).response.status, 200);
  assert.equal((await request(`/api/inventory-units/${trackedSerial.payload.unit.id}/operation`, {
    method: 'POST', session: member,
    body: { operation: 'out', quantity: 1, fromStatusId: genericNewStatus.id, fromAccessScope: 'shared' },
  })).response.status, 200);
  assert.equal((await request(`/api/materials/${genericTrackedMaterial.payload.material.id}`, {
    method: 'DELETE', session: ordinaryAdmin,
  })).response.status, 200);

  const archiveByInventoryAdmin = await request(`/api/materials/${zeroStockMaterial.payload.material.id}/status`, {
    method: 'PATCH', session: inventoryAdmin, body: { status: 'archived' },
  });
  assert.equal(archiveByInventoryAdmin.response.status, 200);
  assert.equal(archiveByInventoryAdmin.payload.material.active, false);
  const archivedTransaction = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'in', materialId: zeroStockMaterial.payload.material.id, quantity: 1 },
  });
  assert.equal(archivedTransaction.response.status, 409);
  assert.match(archivedTransaction.payload.error, /归档/);
  const archivedImport = await request('/api/import', {
    method: 'POST', session: inventoryAdmin,
    body: { rows: [{ name: zeroStockMaterial.payload.material.name, category: '化学试剂', quantity: 1, unit: '瓶' }] },
  });
  assert.equal(archivedImport.response.status, 409);
  const memberAfterArchive = await request('/api/bootstrap', { session: member });
  assert.equal(memberAfterArchive.payload.materials.some((material) => material.id === zeroStockMaterial.payload.material.id), false);
  const restoreByInventoryAdmin = await request(`/api/materials/${zeroStockMaterial.payload.material.id}/status`, {
    method: 'PATCH', session: inventoryAdmin, body: { status: 'active' },
  });
  assert.equal(restoreByInventoryAdmin.response.status, 200);
  const archiveForDelete = await request(`/api/materials/${zeroStockMaterial.payload.material.id}/status`, {
    method: 'PATCH', session: inventoryAdmin, body: { status: 'archived' },
  });
  assert.equal(archiveForDelete.response.status, 200);
  const forbiddenPermanentDelete = await request(`/api/materials/${zeroStockMaterial.payload.material.id}`, { method: 'DELETE', session: inventoryAdmin });
  assert.equal(forbiddenPermanentDelete.response.status, 403);
  const permanentDelete = await request(`/api/materials/${zeroStockMaterial.payload.material.id}`, { method: 'DELETE', session: ordinaryAdmin });
  assert.equal(permanentDelete.response.status, 200);
  const afterPermanentDelete = await request('/api/bootstrap', { session: ordinaryAdmin });
  assert.equal(afterPermanentDelete.payload.materials.some((material) => material.id === zeroStockMaterial.payload.material.id), false);
  const historicalMaterial = await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'in', materialName: '待删除历史耗材', quantity: 2, unit: '件', category: '测试', safetyStock: 0 },
  });
  assert.equal(historicalMaterial.response.status, 201);
  assert.equal((await request('/api/transactions', {
    method: 'POST', session: member,
    body: { type: 'out', materialId: historicalMaterial.payload.material.id, quantity: 2, counterparty: '删除保留流水测试' },
  })).response.status, 201);
  assert.equal((await request(`/api/materials/${historicalMaterial.payload.material.id}`, {
    method: 'DELETE', session: ordinaryAdmin,
  })).response.status, 200);
  const afterHistoricalDelete = await request('/api/bootstrap', { session: ordinaryAdmin });
  assert.equal(afterHistoricalDelete.payload.materials.some((material) => material.id === historicalMaterial.payload.material.id), false);
  assert.equal(afterHistoricalDelete.payload.transactions.filter((record) => record.materialId === historicalMaterial.payload.material.id).length, 2);
  assert.equal((await request('/api/import', {
    method: 'POST', session: inventoryAdmin,
    body: { rows: [{ name: '库存管理员创建的耗材', category: '测试', quantity: 3, safetyStock: 2, unit: '件', spec: 'A 型' }] },
  })).response.status, 200);
  const stockedDelete = await request(`/api/materials/${inventoryMaterial.payload.material.id}`, { method: 'DELETE', session: ordinaryAdmin });
  assert.equal(stockedDelete.response.status, 409);
  assert.match(stockedDelete.payload.error, /仍有库存/);

  const transferTarget = await request('/api/users', {
    method: 'POST', session: admin,
    body: { username: 'owner_successor', name: '第二位老师', password: 'ownerpass8', role: 'admin', groupId: adminBootstrap.payload.groups[0].id },
  });
  assert.equal(transferTarget.response.status, 201);
  assert.equal(transferTarget.payload.user.role, 'admin');
  assert.equal((await request(`/api/users/${transferTarget.payload.user.id}/reset-password`, {
    method: 'POST', session: ordinaryAdmin, body: { newPassword: 'forbidden9' },
  })).response.status, 403);

  const renamedOwner = await request(`/api/users/${adminBootstrap.payload.user.id}`, {
    method: 'PATCH', session: admin,
    body: { username: 'admin_primary', name: '林小满', role: 'admin', groupId: adminBootstrap.payload.groups[0].id },
  });
  assert.equal(renamedOwner.response.status, 200);
  assert.equal(renamedOwner.payload.user.username, 'admin_primary');
  assert.equal(renamedOwner.payload.user.isOwner, true);
  const selfDemotion = await request(`/api/users/${adminBootstrap.payload.user.id}`, {
    method: 'PATCH', session: admin,
    body: { username: 'admin_primary', name: '林小满', role: 'member', groupId: adminBootstrap.payload.groups[0].id },
  });
  assert.equal(selfDemotion.response.status, 400);
  const oldUserSession = await login('api_test_new', 'oldpass1');
  const reset = await request(`/api/users/${createdUser.payload.user.id}/reset-password`, { method: 'POST', session: admin, body: { newPassword: 'newpass1' } });
  assert.equal(reset.response.status, 200);
  const expiredSession = await request('/api/bootstrap', { session: oldUserSession });
  assert.equal(expiredSession.response.status, 401);
  const passwordOwner = await login('api_test_new', 'newpass1');
  const otherDevice = await login('api_test_new', 'newpass1');
  const changedPassword = await request('/api/password', {
    method: 'POST', session: passwordOwner, body: { currentPassword: 'newpass1', newPassword: 'newpass2' },
  });
  assert.equal(changedPassword.response.status, 200);
  assert.equal((await request('/api/bootstrap', { session: passwordOwner })).response.status, 200);
  assert.equal((await request('/api/bootstrap', { session: otherDevice })).response.status, 401);
  assert.equal((await request('/api/login', { method: 'POST', body: { username: 'api_test_new', password: 'newpass1' } })).response.status, 401);
  await login('api_test_new', 'newpass2');

  const disabled = await request(`/api/users/${createdUser.payload.user.id}/status`, { method: 'PATCH', session: admin, body: { active: false } });
  assert.equal(disabled.payload.user.active, false);
  const disabledLogin = await request('/api/login', { method: 'POST', body: { username: 'api_test_new', password: 'newpass2' }, session: { cookie: '' } });
  assert.equal(disabledLogin.response.status, 401);
  const enabled = await request(`/api/users/${createdUser.payload.user.id}/status`, { method: 'PATCH', session: admin, body: { active: true } });
  assert.equal(enabled.payload.user.active, true);

  const selfDelete = await request(`/api/users/${adminBootstrap.payload.user.id}`, { method: 'DELETE', session: admin });
  assert.equal(selfDelete.response.status, 403);
  const deleted = await request(`/api/users/${createdUser.payload.user.id}`, { method: 'DELETE', session: admin });
  assert.equal(deleted.response.status, 200);
  const deletedSameNameUser = await request(`/api/users/${sameNameUser.payload.user.id}`, { method: 'DELETE', session: admin });
  assert.equal(deletedSameNameUser.response.status, 200);
  const deletedInventoryAdmin = await request(`/api/users/${inventoryAccount.payload.user.id}`, { method: 'DELETE', session: admin });
  assert.equal(deletedInventoryAdmin.response.status, 200);
  const deletedTag = await request(`/api/tags/${createdTag.payload.tag.id}`, { method: 'DELETE', session: admin });
  assert.equal(deletedTag.response.status, 200);
  const deletedGroup = await request(`/api/groups/${createdGroup.payload.group.id}`, { method: 'DELETE', session: admin });
  assert.equal(deletedGroup.response.status, 200);
  const afterOrganizationCleanup = await request('/api/bootstrap', { session: admin });
  const afterOrganizationCleanupTransactions = await request('/api/transactions', { session: admin });
  assert.equal(afterOrganizationCleanup.payload.tags.some((tag) => tag.id === createdTag.payload.tag.id), false);
  assert.equal(afterOrganizationCleanupTransactions.payload.transactions.find((record) => record.note === '组织分组统计测试').groupName, '器件测试组');

  const successorSession = await login('owner_successor', 'ownerpass8');
  const wrongTransferPassword = await request('/api/owner/transfer', {
    method: 'POST', session: admin,
    body: { targetUserId: transferTarget.payload.user.id, currentPassword: 'wrong-password' },
  });
  assert.equal(wrongTransferPassword.response.status, 400);
  const transferred = await request('/api/owner/transfer', {
    method: 'POST', session: admin,
    body: { targetUserId: transferTarget.payload.user.id, currentPassword: 'admin123' },
  });
  assert.equal(transferred.response.status, 200);
  assert.equal(transferred.payload.owner.isOwner, true);
  assert.equal(transferred.payload.user.isOwner, false);
  assert.equal((await request('/api/bootstrap', { session: admin })).payload.user.isOwner, false);
  assert.equal((await request('/api/bootstrap', { session: successorSession })).payload.user.isOwner, true);
  assert.equal((await request('/api/users', {
    method: 'POST', session: admin,
    body: { username: 'old_owner_admin', name: '不应创建', password: 'password8', role: 'admin' },
  })).response.status, 403);

  const recovery = 'scripts/reset-owner-password.mjs';
  const lookup = await runNodeScript(recovery, { DATA_DIR: dataDir }, ['--show-account']);
  assert.equal(lookup.stdout.trim(), '登录账号：owner_successor');
  const failedReset = await runNodeScript(recovery, { DATA_DIR: dataDir, BACKUP_DIR: dataDir + '/labstock.sqlite' });
  assert.notEqual(failedReset.exitCode, 0);
  assert.doesNotMatch(failedReset.stdout, /临时密码/);
  assert.equal((await request('/api/bootstrap', { session: successorSession })).response.status, 200);
  await login('owner_successor', 'ownerpass8');
  const resetOwner = await runNodeScript(recovery, { DATA_DIR: dataDir });
  assert.match(resetOwner.stdout, /SQLite integrity_check：ok/);
  assert.equal(resetOwner.exitCode, 0, resetOwner.stderr);
  const temporaryPassword = resetOwner.stdout.match(/临时密码：(\S+)/)?.[1];
  assert.ok(temporaryPassword, resetOwner.stdout);
  assert.equal((await request('/api/bootstrap', { session: successorSession })).response.status, 401);
  assert.equal((await request('/api/login', {
    method: 'POST', body: { username: 'owner_successor', password: 'ownerpass8' },
  })).response.status, 401);
  const recoveredOwner = await login('owner_successor', temporaryPassword);
  assert.equal((await request('/api/bootstrap', { session: recoveredOwner })).payload.user.isOwner, true);
  const createdByRecoveredOwner = await request('/api/users', {
    method: 'POST', session: recoveredOwner,
    body: { username: 'second_system_admin', name: '另一位老师', password: 'password8', role: 'admin', groupId: adminBootstrap.payload.groups[0].id },
  });
  assert.equal(createdByRecoveredOwner.response.status, 201);

  const nonOwnerBackup = await fetchForTest(`${baseUrl}/api/admin/database-backup`, { headers: { Cookie: admin.cookie } });
  assert.equal(nonOwnerBackup.status, 403);
  await nonOwnerBackup.arrayBuffer();
  const nonOwnerRestore = await request('/api/admin/database-restore/authorize', {
    method: 'POST', session: admin, body: {},
  });
  assert.equal(nonOwnerRestore.response.status, 403);
  const backupResponse = await fetchForTest(`${baseUrl}/api/admin/database-backup`, { headers: { Cookie: recoveredOwner.cookie } });
  assert.equal(backupResponse.status, 200);
  assert.match(backupResponse.headers.get('content-disposition') ?? '', /OpenLabStock-database-.*\.sqlite/);
  const backupBody = Buffer.from(await backupResponse.arrayBuffer());
  assert.equal(backupBody.subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const downloadedBackupPath = path.join(dataDir, 'downloaded-test-backup.sqlite');
  await writeFile(downloadedBackupPath, backupBody);
  const downloadedBackup = new DatabaseSync(downloadedBackupPath, { readOnly: true });
  try {
    assert.equal(downloadedBackup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.ok(downloadedBackup.prepare('SELECT COUNT(*) AS count FROM materials').get().count >= 1);
  } finally {
    downloadedBackup.close();
  }

  const wrongRestorePassword = await request('/api/admin/database-restore/authorize', {
    method: 'POST', session: recoveredOwner, body: { currentPassword: 'wrong-password' },
  });
  assert.equal(wrongRestorePassword.response.status, 400);
  const invalidAuthorization = await request('/api/admin/database-restore/authorize', {
    method: 'POST', session: recoveredOwner, body: { currentPassword: temporaryPassword },
  });
  assert.equal(invalidAuthorization.response.status, 200);
  const invalidRestore = await fetchForTest(`${baseUrl}/api/admin/database-restore`, {
    method: 'POST',
    headers: {
      Cookie: recoveredOwner.cookie,
      'Content-Type': 'application/vnd.sqlite3',
      'X-OpenLabStock-Restore-Token': invalidAuthorization.payload.token,
    },
    body: Buffer.from('not a sqlite database'),
  });
  assert.equal(invalidRestore.status, 400);
  await invalidRestore.arrayBuffer();
  assert.equal((await request('/api/bootstrap', { session: recoveredOwner })).response.status, 200);

  const postBackupMaterial = await request('/api/materials', {
    method: 'POST', session: recoveredOwner,
    body: { name: '恢复后应消失的测试耗材', category: '恢复测试', unit: '件', safetyStock: 0 },
  });
  assert.equal(postBackupMaterial.response.status, 201);
  await stopServer(secondChild);
  secondChild = null;
  const restoreAuthorization = await request('/api/admin/database-restore/authorize', {
    method: 'POST', session: recoveredOwner, body: { currentPassword: temporaryPassword },
  });
  assert.equal(restoreAuthorization.response.status, 200);
  const restoreResponse = await fetchForTest(`${baseUrl}/api/admin/database-restore`, {
    method: 'POST',
    headers: {
      Cookie: recoveredOwner.cookie,
      'Content-Type': 'application/vnd.sqlite3',
      'X-OpenLabStock-Restore-Token': restoreAuthorization.payload.token,
    },
    body: backupBody,
  });
  const restorePayload = await restoreResponse.json();
  assert.equal(restoreResponse.status, 200, JSON.stringify(restorePayload));
  assert.equal(restorePayload.ok, true);
  assert.equal((await request('/api/bootstrap', { session: recoveredOwner })).response.status, 401);
  const ownerAfterRestore = await login('owner_successor', temporaryPassword);
  const afterRestore = await request('/api/bootstrap', { session: ownerAfterRestore });
  assert.equal(afterRestore.payload.materials.some((material) => material.name === '恢复后应消失的测试耗材'), false);
  assert.ok((await readdir(path.join(dataDir, 'backups'))).some((name) => name.startsWith('pre-restore-') && name.endsWith('.sqlite')));

  const database = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'), { readOnly: true });
  try {
    assert.ok(database.prepare('SELECT COUNT(*) AS count FROM transactions').get().count >= 17);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM users WHERE username = 'api_test_new'").get().count, 0);
    assert.equal(database.prepare("SELECT value FROM metadata WHERE key = 'owner_user_id'").get().value, transferTarget.payload.user.id);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM users WHERE id = ? AND role = 'admin'").get(transferTarget.payload.user.id).count, 1);
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    database.close();
  }
});

test('旧角色约束会自动迁移并保留所有者与账号数据', async () => {
  const legacyDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-schema-v1-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  const databasePath = path.join(legacyDataDir, 'labstock.sqlite');
  const database = new DatabaseSync(databasePath);
  const ownerId = 'legacy-owner-id';
  const groupId = 'legacy-group-id';
  const credentials = hashPassword('legacy-pass8');
  let legacyServer;
  try {
    database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), app_name TEXT NOT NULL, lab_name TEXT NOT NULL, brand_icon TEXT NOT NULL DEFAULT '') STRICT;
      CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, is_default INTEGER NOT NULL CHECK (is_default IN (0, 1))) STRICT;
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
        group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE RESTRICT,
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        last_login_at TEXT
      ) STRICT;
    `);
    database.prepare("INSERT INTO metadata (key, value) VALUES ('initialized', ?), ('schema_version', '1'), ('owner_user_id', ?)")
      .run(new Date().toISOString(), ownerId);
    database.prepare('INSERT INTO settings (id, app_name, lab_name, brand_icon) VALUES (1, ?, ?, ?)')
      .run('旧版自定义名称', '旧数据库迁移测试', '');
    database.prepare('INSERT INTO groups (id, name, is_default) VALUES (?, ?, 1)').run(groupId, '默认组');
    database.prepare('INSERT INTO users (id, username, name, role, group_id, active, salt, password_hash, last_login_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL)')
      .run(ownerId, 'legacy_admin', '旧系统所有者', 'admin', groupId, credentials.salt, credentials.passwordHash);
    database.close();

    legacyServer = await startServer(origin, legacyDataDir);
    const legacyOwner = await login('legacy_admin', 'legacy-pass8', origin);
    const bootstrap = await request('/api/bootstrap', { session: legacyOwner, origin });
    assert.equal(bootstrap.payload.user.id, ownerId);
    assert.equal(bootstrap.payload.user.isOwner, true);
    const inventoryUser = await request('/api/users', {
      method: 'POST', session: legacyOwner, origin,
      body: { username: 'migrated_inventory', name: '迁移后库存管理员', password: 'password8', role: 'inventory', groupId },
    });
    assert.equal(inventoryUser.response.status, 201);

    const migrated = new DatabaseSync(databasePath, { readOnly: true });
    try {
      assert.match(migrated.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get().sql, /'inventory'/);
         assert.equal(migrated.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get().value, String(CURRENT_SCHEMA_VERSION));
         assert.equal(migrated.prepare('SELECT app_name FROM settings WHERE id = 1').get().app_name, '旧版自定义名称');
        assert.ok(migrated.prepare('PRAGMA table_info(materials)').all().some((column) => column.name === 'active'));
        const migratedMaterialColumns = new Set(migrated.prepare('PRAGMA table_info(materials)').all().map((column) => column.name));
        assert.ok(migratedMaterialColumns.has('position_code_help'));
        assert.ok(migratedMaterialColumns.has('usage_context_help'));
        assert.ok(migrated.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('tags', 'user_tags')").get().count === 2);
        assert.equal(
          migrated.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('inventory_statuses', 'inventory_units', 'inventory_unit_balances', 'inventory_events')").get().count,
          4,
        );
        assert.ok(migrated.prepare('PRAGMA table_info(inventory_unit_balances)').all().some((column) => column.name === 'position_code'));
        assert.ok(migrated.prepare('PRAGMA table_info(inventory_events)').all().some((column) => column.name === 'from_position_code'));
      assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'audit_logs'").get().count, 1);
      const transactionColumns = new Set(migrated.prepare('PRAGMA table_info(transactions)').all().map((column) => column.name));
      assert.ok(['group_id', 'group_name', 'source_type', 'position_code', 'correction_of_id'].every((column) => transactionColumns.has(column)));
      assert.ok(migrated.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'transactions_one_correction'").get().count === 1);
      assert.equal(migrated.prepare("SELECT value FROM metadata WHERE key = 'owner_user_id'").get().value, ownerId);
      assert.equal(migrated.prepare("SELECT role FROM users WHERE username = 'migrated_inventory'").get().role, 'inventory');
      assert.equal(migrated.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally {
      migrated.close();
    }
  } finally {
    try { database.close(); } catch {}
    await stopServer(legacyServer);
    await rm(legacyDataDir, { recursive: true, force: true });
  }
});

test('版本 12 数据库会直接迁移到当前版本并开始记录系统审计', async () => {
  const version12DataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-schema-v12-audit-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  const databasePath = path.join(version12DataDir, 'labstock.sqlite');
  let version12Server;
  let database;
  try {
    version12Server = await startServer(origin, version12DataDir);
    await stopServer(version12Server);
    version12Server = null;

    database = new DatabaseSync(databasePath);
    const materialCountBefore = database.prepare('SELECT COUNT(*) AS count FROM materials').get().count;
    database.exec('DROP TABLE audit_logs');
    database.prepare("UPDATE metadata SET value = '12' WHERE key = 'schema_version'").run();
    database.close();
    database = null;

    version12Server = await startServer(origin, version12DataDir);
    const owner = await login('admin', 'admin123', origin);
    const settingsUpdate = await request('/api/settings', {
      method: 'PATCH', session: owner, origin,
      body: { appName: 'OpenLabStock', labName: '版本 12 升级验证', brandIcon: '' },
    });
    assert.equal(settingsUpdate.response.status, 200, JSON.stringify(settingsUpdate.payload));
    const audit = await request('/api/audit-logs', { session: owner, origin });
    assert.equal(audit.response.status, 200, JSON.stringify(audit.payload));
    assert.equal(audit.payload.total, 1);
    assert.equal(audit.payload.items[0].action, 'settings.update');

    database = new DatabaseSync(databasePath, { readOnly: true });
    assert.equal(database.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get().value, String(CURRENT_SCHEMA_VERSION));
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM materials').get().count, materialCountBefore);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'audit_logs'").get().count, 1);
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    try { database?.close(); } catch {}
    await stopServer(version12Server);
    await rm(version12DataDir, { recursive: true, force: true });
  }
});

test('版本 8 库存事件会自动迁移并保留历史事实', async () => {
  const legacyDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-schema-v8-events-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  const databasePath = path.join(legacyDataDir, 'labstock.sqlite');
  const legacyEventId = 'legacy-inventory-event-v8';
  let legacyServer;
  let database;
  try {
    legacyServer = await startServer(origin, legacyDataDir);
    await stopServer(legacyServer);
    legacyServer = null;

    database = new DatabaseSync(databasePath);
    const owner = database.prepare("SELECT users.id, users.name, users.group_id, groups.name AS group_name FROM users JOIN groups ON groups.id = users.group_id WHERE users.username = 'admin'").get();
    database.exec(`
      DROP TABLE inventory_events;
      CREATE TABLE inventory_events (
        id TEXT PRIMARY KEY,
        material_id TEXT NOT NULL,
        material_name TEXT NOT NULL,
        inventory_unit_id TEXT NOT NULL,
        inventory_unit_label TEXT NOT NULL DEFAULT '',
        quantity REAL NOT NULL CHECK (quantity > 0),
        event_type TEXT NOT NULL CHECK (event_type IN ('state_change', 'access_change', 'transfer', 'dispose', 'adjustment')),
        from_status_id TEXT NOT NULL DEFAULT '',
        from_status_name TEXT NOT NULL DEFAULT '',
        to_status_id TEXT NOT NULL DEFAULT '',
        to_status_name TEXT NOT NULL DEFAULT '',
        from_access_scope TEXT NOT NULL DEFAULT '',
        from_owner_user_id TEXT NOT NULL DEFAULT '',
        from_owner_name TEXT NOT NULL DEFAULT '',
        from_position_code TEXT NOT NULL DEFAULT '',
        to_access_scope TEXT NOT NULL DEFAULT '',
        to_owner_user_id TEXT NOT NULL DEFAULT '',
        to_owner_name TEXT NOT NULL DEFAULT '',
        to_position_code TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL,
        group_id TEXT NOT NULL DEFAULT '',
        group_name TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        occurred_at TEXT NOT NULL
      ) STRICT;
    `);
    database.prepare(`
      INSERT INTO inventory_events (
        id, material_id, material_name, inventory_unit_id, inventory_unit_label, quantity, event_type,
        from_status_id, from_status_name, to_status_id, to_status_name,
        from_access_scope, from_owner_user_id, from_owner_name, from_position_code,
        to_access_scope, to_owner_user_id, to_owner_name, to_position_code,
        user_id, user_name, group_id, group_name, note, occurred_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      legacyEventId, 'legacy-material', '旧探针', 'legacy-unit', '旧探针盒-1-1', 1, 'state_change',
      'new-status', '全新', 'active-status', '已启用', 'shared', '', '', '1-1', 'shared', '', '', '1-1',
      owner.id, owner.name, owner.group_id, owner.group_name, '迁移前历史状态事件', '2026-08-11T08:00:00.000Z',
    );
    database.prepare("UPDATE metadata SET value = '8' WHERE key = 'schema_version'").run();
    database.close();
    database = null;

    legacyServer = await startServer(origin, legacyDataDir);
    const legacyOwner = await login('admin', 'admin123', origin);
    const events = await request('/api/inventory-events?materialId=legacy-material', { session: legacyOwner, origin });
    assert.equal(events.response.status, 200);
    assert.equal(events.payload.total, 1);
    assert.equal(events.payload.events[0].id, legacyEventId);
    assert.equal(events.payload.events[0].note, '迁移前历史状态事件');
    assert.equal(events.payload.events[0].counterparty, '');
    assert.equal(events.payload.events[0].correctionOfId, '');

    const migrated = new DatabaseSync(databasePath, { readOnly: true });
    try {
      assert.equal(migrated.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get().value, String(CURRENT_SCHEMA_VERSION));
      assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'audit_logs'").get().count, 1);
      assert.match(migrated.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'transactions_occurred_at'").get().sql, /occurred_at DESC, id DESC/);
      assert.match(migrated.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'inventory_events_occurred_at'").get().sql, /occurred_at DESC, id DESC/);
      const eventColumns = new Set(migrated.prepare('PRAGMA table_info(inventory_events)').all().map((column) => column.name));
      assert.ok(eventColumns.has('counterparty'));
      assert.ok(eventColumns.has('correction_of_id'));
      assert.match(migrated.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inventory_events'").get().sql, /'use'/);
      assert.equal(migrated.prepare('SELECT COUNT(*) AS count FROM inventory_events WHERE id = ?').get(legacyEventId).count, 1);
      assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'inventory_events_one_correction'").get().count, 1);
      assert.equal(migrated.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally {
      migrated.close();
    }
  } finally {
    try { database?.close(); } catch {}
    await stopServer(legacyServer);
    await rm(legacyDataDir, { recursive: true, force: true });
  }
});

test('只有系统管理员可以检测并修复旧库存位置冲突，且保留审计历史', async () => {
  const anomalyDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-anomaly-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  let anomalyServer;
  let database;
  try {
    anomalyServer = await startServer(origin, anomalyDataDir);
    const owner = await login('admin', 'admin123', origin);
    const member = await login('student', 'demo123', origin);
    const ownerBootstrap = await request('/api/bootstrap', { session: owner, origin });
    const material = await request('/api/materials', {
      method: 'POST', session: owner, origin,
      body: { name: '旧位置异常探针', category: '探针', spec: '10 根 / 盒', unit: '根', safetyStock: 0, trackingMode: 'tracked' },
    });
    assert.equal(material.response.status, 201, JSON.stringify(material.payload));
    const inventory = await request(`/api/inventory-units?materialId=${material.payload.material.id}`, { session: owner, origin });
    const newStatus = inventory.payload.statuses.find((status) => status.code === 'new');
    const activeStatus = inventory.payload.statuses.find((status) => status.code === 'active');
    const unit = await request('/api/inventory-units', {
      method: 'POST', session: owner, origin,
      body: {
        materialId: material.payload.material.id,
        unitType: 'container', label: '异常盒-1', capacity: 10,
        balances: [
          { statusId: newStatus.id, accessScope: 'shared', quantity: 1, positionCode: '2-2' },
          { statusId: activeStatus.id, accessScope: 'shared', quantity: 1, positionCode: '2-3' },
          { statusId: activeStatus.id, accessScope: 'shared', quantity: 1, positionCode: '2-4' },
        ],
      },
    });
    assert.equal(unit.response.status, 201, JSON.stringify(unit.payload));
    await stopServer(anomalyServer);
    anomalyServer = null;

    database = new DatabaseSync(path.join(anomalyDataDir, 'labstock.sqlite'));
    database.prepare(`
      UPDATE inventory_unit_balances SET position_code = '2-2'
      WHERE inventory_unit_id = ? AND status_id = ? AND position_code = '2-3'
    `).run(unit.payload.unit.id, activeStatus.id);
    database.close();
    database = null;

    anomalyServer = await startServer(origin, anomalyDataDir);
    const refreshedOwner = await login('admin', 'admin123', origin);
    const refreshedMember = await login('student', 'demo123', origin);
    assert.equal((await request(`/api/inventory-anomalies?materialId=${material.payload.material.id}`, { session: refreshedMember, origin })).response.status, 403);

    const secondAdmin = await request('/api/users', {
      method: 'POST', session: refreshedOwner, origin,
      body: { username: 'anomaly_admin', name: '异常管理员', password: 'anomaly88', role: 'admin', groupId: ownerBootstrap.payload.groups[0].id },
    });
    assert.equal(secondAdmin.response.status, 201, JSON.stringify(secondAdmin.payload));
    const inventoryAccount = await request('/api/users', {
      method: 'POST', session: refreshedOwner, origin,
      body: { username: 'anomaly_inventory', name: '异常库存员', password: 'inventory88', role: 'inventory', groupId: ownerBootstrap.payload.groups[0].id },
    });
    assert.equal(inventoryAccount.response.status, 201, JSON.stringify(inventoryAccount.payload));
    const systemAdmin = await login('anomaly_admin', 'anomaly88', origin);
    const inventoryAdmin = await login('anomaly_inventory', 'inventory88', origin);
    assert.equal((await request(`/api/inventory-anomalies?materialId=${material.payload.material.id}`, { session: inventoryAdmin, origin })).response.status, 403);

    const detected = await request(`/api/inventory-anomalies?materialId=${material.payload.material.id}`, { session: systemAdmin, origin });
    assert.equal(detected.response.status, 200, JSON.stringify(detected.payload));
    assert.equal(detected.payload.total, 1);
    assert.equal(detected.payload.anomalies[0].positionCode, '2-2');
    assert.equal(detected.payload.anomalies[0].entries.length, 2);
    const source = detected.payload.anomalies[0].entries.find((entry) => entry.statusId === activeStatus.id);
    const repairBody = {
      inventoryUnitId: unit.payload.unit.id,
      fromStatusId: source.statusId,
      fromAccessScope: source.accessScope,
      fromOwnerUserId: source.ownerUserId,
      fromPositionCode: '2-2',
      toPositionCode: '2-3',
      reason: '核对实物后确认已启用探针实际位于 2-3',
    };
    assert.equal((await request('/api/inventory-anomalies/position/resolve', { method: 'POST', session: inventoryAdmin, origin, body: repairBody })).response.status, 403);

    const occupied = await request('/api/inventory-anomalies/position/resolve', {
      method: 'POST', session: systemAdmin, origin, body: { ...repairBody, toPositionCode: '2-4' },
    });
    assert.equal(occupied.response.status, 409);
    assert.match(occupied.payload.error, /已经.*占用/);

    const concurrentRepairs = await Promise.all([
      request('/api/inventory-anomalies/position/resolve', { method: 'POST', session: systemAdmin, origin, body: repairBody }),
      request('/api/inventory-anomalies/position/resolve', { method: 'POST', session: systemAdmin, origin, body: repairBody }),
    ]);
    assert.deepEqual(concurrentRepairs.map((result) => result.response.status).sort(), [200, 409]);
    const repaired = concurrentRepairs.find((result) => result.response.status === 200);
    assert.equal(repaired.response.status, 200, JSON.stringify(repaired.payload));
    assert.equal(repaired.payload.remainingAnomalies, 0);
    assert.equal(repaired.payload.event.eventType, 'adjustment');
    assert.match(repaired.payload.event.note, /核对实物/);
    assert.equal(repaired.payload.event.fromPositionCode, '2-2');
    assert.equal(repaired.payload.event.toPositionCode, '2-3');
    assert.equal((await request('/api/inventory-anomalies/position/resolve', { method: 'POST', session: systemAdmin, origin, body: repairBody })).response.status, 409);

    const after = await request(`/api/inventory-units?unitId=${unit.payload.unit.id}`, { session: refreshedMember, origin });
    assert.equal(after.payload.units[0].balances.filter((balance) => balance.positionCode === '2-2').length, 1);
    assert.equal(after.payload.units[0].balances.filter((balance) => balance.positionCode === '2-3').length, 1);
    assert.equal(after.payload.units[0].balances.filter((balance) => balance.positionCode === '2-4').length, 1);
    const events = await request(`/api/inventory-events?materialId=${material.payload.material.id}`, { session: systemAdmin, origin });
    assert.ok(events.payload.events.some((event) => event.id === repaired.payload.event.id));
    assert.equal((await request(`/api/inventory-anomalies?materialId=${material.payload.material.id}`, { session: systemAdmin, origin })).payload.total, 0);
  } finally {
    try { database?.close(); } catch {}
    await stopServer(anomalyServer);
    await rm(anomalyDataDir, { recursive: true, force: true });
  }
});

test('盘点任务按批次复核普通库存差异，并要求追踪库存先逐单元纠正', async () => {
  const stocktakeDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-stocktake-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  let stocktakeServer;
  try {
    stocktakeServer = await startServer(origin, stocktakeDataDir);
    const owner = await login('admin', 'admin123', origin);
    const member = await login('student', 'demo123', origin);
    const category = `盘点验收-${Date.now()}`;

    assert.equal((await request('/api/stocktakes', { session: member, origin })).response.status, 403);
    assert.equal((await request('/api/stocktakes', {
      method: 'POST', session: member, origin, body: { title: '越权盘点', category },
    })).response.status, 403);

    const ordinaryInbound = await request('/api/transactions', {
      method: 'POST', session: owner, origin,
      body: { type: 'in', materialName: '盘点验收滤膜', quantity: 10, unit: '盒', category, safetyStock: 0 },
    });
    assert.equal(ordinaryInbound.response.status, 201, JSON.stringify(ordinaryInbound.payload));
    const ordinaryMaterialId = ordinaryInbound.payload.material.id;

    assert.equal((await request('/api/stocktakes', {
      method: 'POST', session: owner, origin,
      body: { title: '无效单项耗材', materialId: 'missing-material' },
    })).response.status, 404);
    assert.equal((await request('/api/stocktakes', {
      method: 'POST', session: owner, origin,
      body: { title: '冲突盘点范围', category, materialId: ordinaryMaterialId },
    })).response.status, 400);
    const singleMaterialBatch = await request('/api/stocktakes', {
      method: 'POST', session: owner, origin,
      body: { title: '单项耗材抽盘', materialId: ordinaryMaterialId },
    });
    assert.equal(singleMaterialBatch.response.status, 201, JSON.stringify(singleMaterialBatch.payload));
    assert.equal(singleMaterialBatch.payload.stocktake.itemCount, 1);
    assert.equal(singleMaterialBatch.payload.stocktake.items[0].materialId, ordinaryMaterialId);
    assert.equal((await request(`/api/stocktakes/${singleMaterialBatch.payload.stocktake.id}/cancel`, {
      method: 'POST', session: owner, origin, body: { reason: '单项抽盘接口验收完成' },
    })).response.status, 200);

    const firstBatch = await request('/api/stocktakes', {
      method: 'POST', session: owner, origin, body: { title: '普通耗材并发复核', category },
    });
    assert.equal(firstBatch.response.status, 201, JSON.stringify(firstBatch.payload));
    assert.equal(firstBatch.payload.stocktake.itemCount, 1);
    const firstItem = firstBatch.payload.stocktake.items[0];
    assert.equal(firstItem.expectedQuantity, 10);

    assert.equal((await request('/api/stocktakes', {
      method: 'POST', session: owner, origin, body: { title: '重复范围', category },
    })).response.status, 409);
    assert.equal((await request(`/api/stocktakes/${firstBatch.payload.stocktake.id}/items/${firstItem.id}`, {
      method: 'PATCH', session: owner, origin, body: {},
    })).response.status, 400);
    assert.equal((await request(`/api/stocktakes/${firstBatch.payload.stocktake.id}/items/${firstItem.id}`, {
      method: 'PATCH', session: owner, origin, body: { countedQuantity: 8 },
    })).response.status, 400);
    assert.equal((await request(`/api/stocktakes/${firstBatch.payload.stocktake.id}/items/${firstItem.id}`, {
      method: 'PATCH', session: owner, origin,
      body: { countedQuantity: 8, reason: '现场少两盒', resolutionNote: '复核领用记录' },
    })).response.status, 200);

    assert.equal((await request('/api/transactions', {
      method: 'POST', session: member, origin,
      body: { type: 'in', materialId: ordinaryMaterialId, quantity: 1, note: '盘点期间到货' },
    })).response.status, 201);
    const staleCompletion = await request(`/api/stocktakes/${firstBatch.payload.stocktake.id}/complete`, {
      method: 'POST', session: owner, origin, body: {},
    });
    assert.equal(staleCompletion.response.status, 409);
    assert.match(staleCompletion.payload.error, /盘点期间库存已从 10 变为 11/);
    assert.equal((await request(`/api/stocktakes/${firstBatch.payload.stocktake.id}/cancel`, {
      method: 'POST', session: owner, origin, body: {},
    })).response.status, 400);
    const cancelled = await request(`/api/stocktakes/${firstBatch.payload.stocktake.id}/cancel`, {
      method: 'POST', session: owner, origin, body: { reason: '盘点期间发生入库，重新建立快照' },
    });
    assert.equal(cancelled.response.status, 200, JSON.stringify(cancelled.payload));
    assert.equal(cancelled.payload.stocktake.status, 'cancelled');
    assert.equal(cancelled.payload.stocktake.cancellationReason, '盘点期间发生入库，重新建立快照');
    assert.equal((await request(`/api/stocktakes/${firstBatch.payload.stocktake.id}/cancel`, {
      method: 'POST', session: owner, origin, body: { reason: '重复取消' },
    })).response.status, 409);

    const freshBatch = await request('/api/stocktakes', {
      method: 'POST', session: owner, origin, body: { title: '普通耗材差异调整', category },
    });
    assert.equal(freshBatch.response.status, 201, JSON.stringify(freshBatch.payload));
    const freshItem = freshBatch.payload.stocktake.items[0];
    assert.equal(freshItem.expectedQuantity, 11);
    assert.equal((await request(`/api/stocktakes/${freshBatch.payload.stocktake.id}/items/${freshItem.id}`, {
      method: 'PATCH', session: owner, origin,
      body: { countedQuantity: 8, reason: '未登记领用三盒', resolutionNote: '已核对领用人' },
    })).response.status, 200);
    const completeOrdinary = () => request(`/api/stocktakes/${freshBatch.payload.stocktake.id}/complete`, {
      method: 'POST', session: owner, origin, body: {},
    });
    const completions = await Promise.all([completeOrdinary(), completeOrdinary()]);
    assert.deepEqual(completions.map((result) => result.response.status).sort(), [200, 409]);
    const completedOrdinary = completions.find((result) => result.response.status === 200);
    assert.equal(completedOrdinary.response.status, 200, JSON.stringify(completedOrdinary.payload));
    assert.equal(completedOrdinary.payload.stocktake.status, 'completed');
    assert.equal(completedOrdinary.payload.stocktake.items[0].currentQuantity, 8);
    assert.ok(completedOrdinary.payload.stocktake.items[0].adjustmentTransactionId);

    const exported = await request('/api/transactions?mode=export', { session: owner, origin });
    assert.equal(exported.payload.transactions.filter((record) =>
      record.materialId === ordinaryMaterialId && record.sourceType === 'inventory_adjustment').length, 1);
    const adjustment = exported.payload.transactions.find((record) => record.id === completedOrdinary.payload.stocktake.items[0].adjustmentTransactionId);
    assert.ok(adjustment);
    assert.equal(adjustment.sourceType, 'inventory_adjustment');
    assert.equal(adjustment.counterparty, '盘点差异复核');
    assert.equal(adjustment.type, 'out');
    assert.equal(adjustment.quantity, 3);

    const trackedCategory = `${category}-探针`;
    const trackedMaterial = await request('/api/materials', {
      method: 'POST', session: owner, origin,
      body: { name: '盘点验收探针', category: trackedCategory, unit: '根', safetyStock: 0, trackingMode: 'tracked' },
    });
    assert.equal(trackedMaterial.response.status, 201, JSON.stringify(trackedMaterial.payload));
    const inventory = await request(`/api/inventory-units?materialId=${trackedMaterial.payload.material.id}`, { session: owner, origin });
    const newStatus = inventory.payload.statuses.find((status) => status.code === 'new');
    assert.ok(newStatus);
    const unit = await request('/api/inventory-units', {
      method: 'POST', session: owner, origin,
      body: {
        materialId: trackedMaterial.payload.material.id, unitType: 'container', label: 'ST-50', capacity: 50,
        balances: [
          { statusId: newStatus.id, accessScope: 'shared', quantity: 1, positionCode: '1-1' },
          { statusId: newStatus.id, accessScope: 'shared', quantity: 1, positionCode: '1-2' },
        ],
      },
    });
    assert.equal(unit.response.status, 201, JSON.stringify(unit.payload));
    const trackedBatch = await request('/api/stocktakes', {
      method: 'POST', session: owner, origin, body: { title: '追踪库存逐位置复核', category: trackedCategory },
    });
    assert.equal(trackedBatch.response.status, 201, JSON.stringify(trackedBatch.payload));
    const trackedItem = trackedBatch.payload.stocktake.items[0];
    assert.equal(trackedItem.expectedQuantity, 2);
    assert.equal((await request(`/api/stocktakes/${trackedBatch.payload.stocktake.id}/items/${trackedItem.id}`, {
      method: 'PATCH', session: owner, origin,
      body: { countedQuantity: 1, reason: '1-2 未找到', resolutionNote: '按位置 1-2 登记领出' },
    })).response.status, 200);
    const trackedPrematureCompletion = await request(`/api/stocktakes/${trackedBatch.payload.stocktake.id}/complete`, {
      method: 'POST', session: owner, origin, body: {},
    });
    assert.equal(trackedPrematureCompletion.response.status, 409);
    assert.match(trackedPrematureCompletion.payload.error, /请先在库存明细中逐根修正/);
    assert.equal((await request(`/api/inventory-units/${unit.payload.unit.id}/operation`, {
      method: 'POST', session: owner, origin,
      body: {
        operation: 'out', quantity: 1, fromStatusId: newStatus.id, fromAccessScope: 'shared',
        fromPositionCode: '1-2', counterparty: '盘点差异纠正', note: '按盘点结果补登记',
      },
    })).response.status, 200);
    const completedTracked = await request(`/api/stocktakes/${trackedBatch.payload.stocktake.id}/complete`, {
      method: 'POST', session: owner, origin, body: {},
    });
    assert.equal(completedTracked.response.status, 200, JSON.stringify(completedTracked.payload));
    assert.equal(completedTracked.payload.stocktake.status, 'completed');
    assert.equal(completedTracked.payload.stocktake.items[0].currentQuantity, 1);
    assert.equal(completedTracked.payload.stocktake.items[0].adjustmentTransactionId, '');

    const audit = await request('/api/audit-logs?type=stocktake&pageSize=100', { session: owner, origin });
    assert.equal(audit.response.status, 200, JSON.stringify(audit.payload));
    const actions = new Set(audit.payload.items.map((entry) => entry.action));
    assert.ok(['stocktake.create', 'stocktake.count_update', 'stocktake.complete', 'stocktake.cancel'].every((action) => actions.has(action)));
    const completionsInAudit = audit.payload.items.filter((entry) =>
      entry.action === 'stocktake.complete' && entry.targetId === freshBatch.payload.stocktake.id);
    assert.equal(completionsInAudit.length, 1);
    const [completionAudit] = completionsInAudit;
    assert.deepEqual(completionAudit.after.adjustmentTransactionIds, [adjustment.id]);
  } finally {
    await stopServer(stocktakeServer);
    await rm(stocktakeDataDir, { recursive: true, force: true });
  }
});

test('版本 13 数据库会迁移盘点批次表并保留现有数据', async () => {
  const version13DataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-schema-v13-stocktake-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  const databasePath = path.join(version13DataDir, 'labstock.sqlite');
  let version13Server;
  let database;
  try {
    version13Server = await startServer(origin, version13DataDir);
    await stopServer(version13Server);
    version13Server = null;

    database = new DatabaseSync(databasePath);
    const materialCount = database.prepare('SELECT COUNT(*) AS count FROM materials').get().count;
    const transactionCount = database.prepare('SELECT COUNT(*) AS count FROM transactions').get().count;
    database.exec('DROP TABLE stocktake_items; DROP TABLE stocktakes;');
    database.prepare("UPDATE metadata SET value = '13' WHERE key = 'schema_version'").run();
    database.close();
    database = null;

    version13Server = await startServer(origin, version13DataDir);
    database = new DatabaseSync(databasePath, { readOnly: true });
    assert.equal(database.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get().value, String(CURRENT_SCHEMA_VERSION));
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM materials').get().count, materialCount);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM transactions').get().count, transactionCount);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('stocktakes', 'stocktake_items')").get().count, 2);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name IN ('stocktakes_created_at', 'stocktake_items_stocktake')").get().count, 2);
    const stocktakeColumns = new Set(database.prepare('PRAGMA table_info(stocktakes)').all().map((column) => column.name));
    assert.ok(['cancelled_by_user_id', 'cancelled_by_name', 'cancelled_at', 'cancellation_reason'].every((column) => stocktakeColumns.has(column)));
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    try { database?.close(); } catch {}
    await stopServer(version13Server);
    await rm(version13DataDir, { recursive: true, force: true });
  }
});

test('生产环境首次启动只创建安全的空库存管理员账号', async () => {
  const productionDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-production-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  const initialPassword = 'Production-Test-Password-2026';
  let productionServer;
  try {
    productionServer = await startServer(origin, productionDataDir, {
      NODE_ENV: 'production',
      INITIAL_ADMIN_PASSWORD: initialPassword,
    });
    const session = await login('admin', initialPassword, origin);
    const bootstrap = await request('/api/bootstrap', { session, origin });
    assert.equal(bootstrap.response.status, 200);
    assert.equal(bootstrap.payload.members.length, 1);
    assert.equal(bootstrap.payload.members[0].username, 'admin');
    assert.equal(bootstrap.payload.user.isOwner, true);
    assert.equal(bootstrap.payload.materials.length, 0);
    assert.equal(bootstrap.payload.transactions.length, 0);
    assert.equal((await request('/api/login', {
      method: 'POST', origin, body: { username: 'admin', password: 'admin123' },
    })).response.status, 401);
  } finally {
    await stopServer(productionServer);
    await rm(productionDataDir, { recursive: true, force: true });
  }
});

test('便携模式公开正确的首次登录账号并拒绝通用管理员账号', async () => {
  const portableDataDir = await mkdtemp(path.join(os.tmpdir(), 'labstock-portable-'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  const initialPassword = 'Portable-Test-Password-2026';
  let portableServer;
  try {
    portableServer = await startServer(origin, portableDataDir, {
      NODE_ENV: 'production',
      OPENLABSTOCK_PORTABLE: '1',
      INITIAL_ADMIN_PASSWORD: initialPassword,
    });
    const publicSettings = await request('/api/public-settings', { origin });
    assert.equal(publicSettings.response.status, 200);
    assert.equal(publicSettings.payload.settings.loginUsername, 'warehouse-admin');
    assert.equal((await request('/api/login', {
      method: 'POST', origin, body: { username: 'admin', password: initialPassword },
    })).response.status, 401);
    const session = await login('warehouse-admin', initialPassword, origin);
    const bootstrap = await request('/api/bootstrap', { session, origin });
    assert.equal(bootstrap.response.status, 200);
    assert.equal(bootstrap.payload.user.username, 'warehouse-admin');
    assert.equal(bootstrap.payload.user.isOwner, true);
  } finally {
    await stopServer(portableServer);
    await rm(portableDataDir, { recursive: true, force: true });
  }
});

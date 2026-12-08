import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { hashPassword } from '../password.mjs';
import { PostgresCommandError } from '../src/storage/postgres-commands.mjs';
import { handlePostgresInventoryRequest } from '../src/server/postgres-inventory-api.mjs';

const tenantId = '11111111-1111-4111-8111-111111111111';
const actorUserId = '22222222-2222-4222-8222-222222222222';
const materialId = '33333333-3333-4333-8333-333333333333';

function context() {
  return { tenantId, actorUserId, requestId: randomUUID(), sourceIp: '127.0.0.1', authMode: 'internal', actorRole: 'member' };
}

function ownerContext() {
  return { ...context(), authMode: 'fine', actorRole: 'owner' };
}

function fakeStorage(commands) {
  const calls = [];
  const client = {
    kind: 'write-client',
    queries: [],
    async query(text, values) {
      this.queries.push({ text, values });
      return { rows: [] };
    },
  };
  return {
    calls,
    client,
    async withRead(receivedContext, callback) {
      calls.push({ mode: 'read', context: receivedContext });
      return callback({ kind: 'read-client' }, receivedContext);
    },
    async withWrite(receivedContext, callback) {
      calls.push({ mode: 'write', context: receivedContext });
      return callback(client, receivedContext);
    },
    createCommands(client, receivedContext) {
      calls.push({ mode: 'commands', client, context: receivedContext });
      return commands;
    },
  };
}

test('reads settings through one tenant-scoped PostgreSQL read transaction', async () => {
  const storage = fakeStorage({ readSettings: async () => ({ team_id: tenantId, app_name: 'OpenLabStock' }) });
  const result = await handlePostgresInventoryRequest({ path: '/api/shared/settings', context: context(), storage });
  assert.equal(result.status, 200);
  assert.equal(result.body.settings.app_name, 'OpenLabStock');
  assert.equal(storage.calls[0].mode, 'read');
  assert.equal(storage.calls[0].context.tenantId, tenantId);
});

test('shared settings return the workbench shape without including image data', async () => {
  const path = '/api/brand-icon?v=0123456789abcdef';
  const storage = fakeStorage({ upsertSettings: async () => ({
    team_id: tenantId, app_name: 'Lab', lab_name: 'Research group', brand_icon_path: path, brand_icon_data: 'private image bytes',
  }) });
  const request = { method: 'PATCH', path: '/api/settings', storage, body: { appName: 'Lab', labName: 'Research group' } };
  for (const role of ['owner', 'admin']) {
    const result = await handlePostgresInventoryRequest({ ...request, context: { ...context(), actorRole: role } });
    assert.equal(result.status, 200);
    assert.equal(result.body.settings.appName, 'Lab');
    assert.equal(result.body.settings.labName, 'Research group');
    assert.equal(result.body.settings.brandIcon, path);
    assert.equal(result.body.settings.brand_icon_path, path);
    assert.doesNotMatch(JSON.stringify(result.body), /private image bytes/u);
  }
  for (const role of ['inventory', 'member', 'viewer']) {
    const result = await handlePostgresInventoryRequest({ ...request, context: { ...context(), actorRole: role } });
    assert.equal(result.status, 403);
  }
  assert.equal(storage.calls.filter(({ mode }) => mode === 'write').length, 2);
});

test('shared brand icon replies with authenticated image bytes and prevents caching', async () => {
  const body = Buffer.from('image');
  const version = '0123456789abcdef';
  const storage = fakeStorage({ readBrandIcon: async (candidate) => candidate === version ? { body, contentType: 'image/png' } : null });
  const request = { path: '/api/brand-icon', context: context(), storage };
  const result = await handlePostgresInventoryRequest({ ...request, query: { v: version } });
  assert.equal(result.status, 200);
  assert.equal(result.body, body);
  assert.deepEqual(result.headers, { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' });
  assert.equal(storage.calls[0].context.tenantId, tenantId);
  assert.equal((await handlePostgresInventoryRequest({ ...request, method: 'HEAD', query: { v: version } })).status, 200);
  assert.equal((await handlePostgresInventoryRequest({ ...request, query: { v: 'fedcba9876543210' } })).status, 404);
  assert.equal((await handlePostgresInventoryRequest({ ...request, query: { v: 'invalid' } })).status, 404);
  assert.equal(storage.calls.filter(({ mode }) => mode === 'read').length, 3);
});

test('team settings expose persisted alert preferences and enforce manager-only writes', async () => {
  let alertRead = 0;
  const dbSettings = {
    app_name: 'Lab', lab_name: 'Workspace',
    show_out_of_stock_alerts: false, show_low_stock_alerts: true, show_expiry_alerts: false,
  };
  const storage = fakeStorage({
    readSettings: async () => dbSettings,
    upsertSettings: async (input) => {
      alertRead++;
      assert.deepEqual(input, { alertPreferences: { showLowStock: true } });
      return dbSettings;
    },
  });
  const read = await handlePostgresInventoryRequest({ path: '/api/shared/settings', context: context(), storage });
  assert.deepEqual(read.body.settings.alertPreferences, { showOutOfStock: false, showLowStock: true, showExpiry: false });

  const change = { method: 'PATCH', path: '/api/shared/settings', body: { alertPreferences: { showLowStock: true } }, storage };
  const blocked = await handlePostgresInventoryRequest({ ...change, context: { ...context(), actorRole: 'member' } });
  assert.equal(blocked.status, 403);
  const saved = await handlePostgresInventoryRequest({ ...change, context: ownerContext() });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.settings.alertPreferences, read.body.settings.alertPreferences);
  assert.equal(alertRead, 1);
});

test('owner control-plane status never exposes password material', async () => {
  const owner = {
    id: actorUserId, team_id: tenantId, username: 'principal', name: '课题组负责人',
    note: '', role: 'admin', group_id: '66666666-6666-4666-8666-666666666666',
    active: true, is_owner: true, last_login_at: null, password_hash: 'should-not-appear', salt: 'also-secret',
  };
  const storage = fakeStorage({});
  storage.withRead = async (_context, callback) => callback({
    async query(sql) {
      assert.match(sql, /is_owner/);
      return { rows: [owner] };
    },
  }, ownerContext());
  const result = await handlePostgresInventoryRequest({ path: '/api/shared/local-auth/status', context: ownerContext(), storage });
  assert.equal(result.status, 200);
  assert.equal(result.body.initialized, true);
  assert.equal(result.body.user.username, 'principal');
  assert.equal('password_hash' in result.body.user, false);
  assert.equal('salt' in result.body.user, false);
});

test('Fine member cannot use direct team access reserved for the owner', async () => {
  const storage = fakeStorage({ readSettings: async () => ({ app_name: 'OpenLabStock' }) });
  const result = await handlePostgresInventoryRequest({
    path: '/api/shared/settings',
    context: { ...context(), authMode: 'fine-owner', actorRole: 'member' },
    storage,
  });
  assert.equal(result.status, 403);
  assert.match(result.body.error, /负责人/u);
  assert.equal(storage.calls.length, 0);
});

test('ordinary local members can save only their own profile and still write an audit entry', async () => {
  const groupId = randomUUID();
  const actor = context();
  const storage = fakeStorage({});
  const queries = [];
  storage.withWrite = async (receivedContext, callback) => {
    assert.deepEqual(receivedContext, { ...actor, supportGrantId: null });
    return callback({
      async query(sql, values) {
        queries.push({ sql, values });
        if (sql.includes('internal_account_update_profile')) {
          return { rows: [{ id: actorUserId, username: 'member', name: 'New name', note: 'New note', group_id: groupId, role: 'member' }] };
        }
        return { rows: [] };
      },
    }, receivedContext);
  };
  const request = {
    method: 'PATCH', path: '/api/profile', context: actor, storage,
    body: { name: ' New name ', note: ' New note ', actorUserId: randomUUID(), role: 'admin' },
  };
  const response = await handlePostgresInventoryRequest(request);
  assert.equal(response.status, 200);
  assert.equal(response.body.user.id, actorUserId);
  assert.equal(response.body.user.role, 'member');
  assert.equal(response.body.user.groupId, groupId);
  assert.match(queries[0].sql, /internal_account_update_profile/u);
  assert.deepEqual(queries[0].values, [tenantId, 'New name', 'New note']);
  assert.match(queries[1].sql, /on conflict do nothing/u);
  assert.deepEqual(queries[1].values, [tenantId, actorUserId, actor.requestId, 'account.profile_update', 'account', actorUserId, JSON.stringify({ groupId, tagsChanged: false })]);

  const regroup = await handlePostgresInventoryRequest({ ...request, body: { ...request.body, groupId: randomUUID() } });
  assert.equal(regroup.status, 403);
  const fine = await handlePostgresInventoryRequest({ ...request, context: ownerContext() });
  assert.equal(fine.status, 403);
  assert.equal(queries.length, 2);
});

test('owner password recovery updates the account, revokes sessions, and audits the action', async () => {
  const queries = [];
  const owner = { id: actorUserId, username: 'principal' };
  const storage = fakeStorage({});
  storage.withWrite = async (receivedContext, callback) => callback({
    async query(sql, values) {
      queries.push({ sql, values });
      if (/account_sessions/u.test(sql)) throw new Error('permission denied for table account_sessions');
      if (/select id, username from okklab_shared\.accounts/u.test(sql)) return { rows: [owner] };
      if (/internal_account_set_password/u.test(sql)) return { rows: [{ ok: true }] };
      return { rows: [] };
    },
  }, receivedContext);
  const result = await handlePostgresInventoryRequest({
    method: 'POST', path: '/api/shared/local-auth/reset-owner', body: { password: 'correct horse battery staple' },
    context: ownerContext(), storage,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.username, 'principal');
  assert.equal(queries.filter(({ sql }) => /internal_account_set_password/u.test(sql)).length, 1);
  assert.equal(queries.filter(({ sql }) => /update okklab_shared\.account_sessions/u.test(sql)).length, 0);
  assert.equal(queries.filter(({ sql }) => /insert into okklab_shared\.audit_logs/u.test(sql)).length, 1);
});

test('only team owners and system admins can check the database connection', async () => {
  const path = '/api/shared/admin/maintenance-status';
  const storage = fakeStorage({});
  storage.withRead = async (receivedContext, check) => {
    storage.calls.push(receivedContext.tenantId);
    return check({
      async query(sql) {
        assert.equal(sql, 'select 1');
        return { rows: [{ value: 1 }] };
      },
    });
  };
  for (const actorRole of ['member', 'inventory']) {
    const result = await handlePostgresInventoryRequest({ path, storage, context: { ...context(), actorRole } });
    assert.equal(result.status, 403);
  }
  assert.deepEqual(storage.calls, []);
  for (const actorRole of ['owner', 'admin']) {
    const result = await handlePostgresInventoryRequest({ path, storage, context: { ...context(), actorRole } });
    assert.equal(result.status, 200);
    assert.equal(result.body.mode, 'shared');
    assert.equal(result.body.database.connection, 'ok');
    assert.ok(result.body.version);
    assert.ok(Number.isFinite(Date.parse(result.body.observedAt)));
    assert.equal(Object.hasOwn(result.body, 'backup'), false);
  }
  assert.deepEqual(storage.calls, [tenantId, tenantId]);
});

test('bootstrap uses full-ledger statistics and excludes archived inventory from alerts', async () => {
  const archivedMaterial = { id: randomUUID(), name: 'Archived', category: 'old', quantity: 0, safetyStock: 1, active: false, trackingMode: 'quantity' };
  const emptyMaterial = { id: materialId, name: 'Empty', category: 'reagents', quantity: 0, safetyStock: 1, active: true, trackingMode: 'quantity' };
  const trackedMaterial = { id: randomUUID(), name: 'Tracked', category: 'reagents', quantity: 9, safetyStock: 1, active: true, trackingMode: 'tracked', unit: 'box' };
  const unitId = randomUUID();
  const statusId = randomUUID();
  const storage = fakeStorage({
    async readSettings() { return {}; },
    async listMaterials({ includeInactive }) {
      assert.equal(includeInactive, true);
      return [emptyMaterial, trackedMaterial, archivedMaterial];
    },
    async listInventoryExportDetails() {
      return [{
        material: trackedMaterial,
        statuses: [{ id: statusId, material_id: trackedMaterial.id, name: '可用', usable: true, active: true, sort_order: 0 }],
        units: [{ id: unitId, material_id: trackedMaterial.id, unit_type: 'lot', label: 'A', expiry_date: '2020-01-01', active: true }],
        balances: [{ inventory_unit_id: unitId, status_id: statusId, access_scope: 'shared', quantity: '9' }],
      }];
    },
    async listTransactions({ limit }) { assert.equal(limit, 30); return []; },
  });
  storage.withRead = async (receivedContext, read, options) => {
    assert.equal(receivedContext.tenantId, tenantId);
    assert.deepEqual(options, { consistentSnapshot: true });
    return read({
      async query(sql, values) {
        assert.equal(values[0], tenantId);
        if (/^with report/u.test(sql)) return { rows: [{ month: 12, in_count: '43', out_count: '12', in_materials: '4', out_materials: '2' }] };
        if (/count\(\*\) as total/u.test(sql)) return { rows: [{ total: '90' }] };
        return { rows: [] };
      },
    }, receivedContext);
  };
  const result = await handlePostgresInventoryRequest({ path: '/api/shared/bootstrap', storage, context: ownerContext() });
  assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.materials.length, 3);
  assert.equal(result.body.materials.find((material) => material.id === trackedMaterial.id).availableQuantity, 0);
  assert.equal(result.body.expiryAlerts[0].quantity, 9);
  assert.deepEqual(result.body.stats.dashboard, { outOfStock: 2, lowStock: 0, expiry: 1, total: 2 });
  assert.equal(result.body.stats.items, 2);
  assert.equal(result.body.stats.monthInRecords, 43);
  assert.equal(result.body.transactionTotal, 90);
  assert.deepEqual(result.body.trend, [{ label: '12月', in: 43, out: 12 }]);
});

test('lists materials and parses includeInactive from URLSearchParams', async () => {
  let options;
  const storage = fakeStorage({
    listMaterials: async (receivedOptions) => {
      options = receivedOptions;
      return [{ id: materialId, team_id: tenantId, active: false }];
    },
  });
  const result = await handlePostgresInventoryRequest({
    path: '/api/shared/materials/',
    query: new URLSearchParams('includeInactive=true'),
    context: context(),
    storage,
  });
  assert.equal(result.status, 200);
  assert.deepEqual(options, { includeInactive: true });
  assert.equal(result.body.materials[0].team_id, tenantId);
});

test('opens tracked material and exact unit QR details in a read transaction', async () => {
  const activeUnitId = randomUUID();
  const archivedUnitId = randomUUID();
  const statusId = randomUUID();
  const archivedStatusId = randomUUID();
  const unitRow = {
    team_id: tenantId, material_id: materialId, unit_type: 'container',
    position_code: 'A', capacity: '5', expiry_date: null, note: '',
  };
  const detailCalls = [];
  const storage = fakeStorage({
    async readInventoryDetail(options) {
      detailCalls.push(options);
      return {
        material: { id: materialId, name: 'Sample Slides', trackingMode: 'tracked', expiryWarningDays: 30, active: true },
        statuses: [
          { id: statusId, material_id: materialId, code: 'new', name: '新建', usable: true, active: true, terminal: false, sort_order: 0 },
          { id: archivedStatusId, material_id: materialId, code: 'used', name: '已停用', usable: false, active: false, terminal: false, sort_order: 1 },
        ],
        units: [
          { ...unitRow, id: activeUnitId, label: 'Box 1', active: true },
          { ...unitRow, id: archivedUnitId, label: 'Box 2', active: false },
        ],
        balances: [{
          inventory_unit_id: activeUnitId, status_id: statusId, access_scope: 'user',
          owner_user_id: actorUserId, owner_name: '库存成员', position_code: '4', quantity: '2.500',
        }],
      };
    },
    async listInventoryUnits() { return [{ ...unitRow, id: activeUnitId }]; },
  });
  const read = (query, receivedContext = context()) => handlePostgresInventoryRequest({
    path: '/api/inventory-units', query: new URLSearchParams(query), context: receivedContext, storage,
  });
  const material = await read(`materialId=${materialId}&includeInactive=true`);
  assert.equal(material.status, 200);
  assert.deepEqual(Object.keys(material.body), ['material', 'summary', 'statuses', 'units', 'total']);
  assert.equal(material.body.material.id, materialId);
  assert.equal(material.body.summary.total, 2.5);
  assert.equal(material.body.summary.reservedUsable, 2.5);
  assert.deepEqual(material.body.statuses.map(({ id }) => id), [statusId]);
  assert.equal(material.body.total, 1);
  const [box] = material.body.units;
  assert.equal(box.id, activeUnitId);
  assert.equal(box.material_id, materialId);
  assert.equal(box.materialId, materialId);
  assert.equal(box.displayLabel, 'Box 1-A');
  assert.equal(box.expiry.status, 'none');
  assert.equal(box.quantity, 2.5);
  assert.deepEqual(box.balances.map(({ statusName, ownerName, displayCode }) => ({ statusName, ownerName, displayCode })), [
    { statusName: '新建', ownerName: '库存成员', displayCode: 'Box 1-A-4' },
  ]);
  const archived = await read(`unitId=${archivedUnitId.toUpperCase()}`);
  assert.equal(archived.status, 200);
  assert.deepEqual(archived.body.units.map(({ id, active }) => ({ id, active })), [{ id: archivedUnitId, active: false }]);
  assert.equal(archived.body.summary.total, 2.5);
  const admin = await read(`materialId=${materialId}`, ownerContext());
  assert.equal(admin.body.total, 2);
  assert.deepEqual(admin.body.statuses.map(({ id }) => id), [statusId, archivedStatusId]);
  assert.deepEqual(detailCalls, [
    { materialId, unitId: null },
    { materialId: null, unitId: archivedUnitId.toUpperCase() },
    { materialId, unitId: null },
  ]);
  assert.deepEqual((await read('')).body, { units: [{ ...unitRow, id: activeUnitId }] });
  assert.equal(storage.calls.filter(({ mode }) => mode === 'read').length, 4);
  assert.ok(storage.calls.every(({ mode, context: receivedContext }) => mode !== 'write' && receivedContext.tenantId === tenantId));
});

test('creates materials through a write transaction and returns 201', async () => {
  let receivedBody;
  const storage = fakeStorage({
    createMaterial: async (body) => {
      receivedBody = body;
      return { id: materialId, team_id: tenantId, name: body.name };
    },
  });
  const result = await handlePostgresInventoryRequest({
    method: 'POST',
    path: '/api/shared/materials',
    body: { name: 'Buffer', category: 'chemistry', unit: 'mL' },
    context: context(),
    storage,
  });
  assert.equal(result.status, 201);
  assert.equal(receivedBody.name, 'Buffer');
  assert.equal(result.body.material.id, materialId);
  assert.equal(storage.calls[0].mode, 'write');
});

test('reads and writes transactions with bounded pagination options', async () => {
  let readOptions;
  let writeBody;
  const storage = fakeStorage({
    listTransactions: async (options) => {
      readOptions = options;
      return [{ id: '44444444-4444-4444-8444-444444444444', team_id: tenantId }];
    },
    registerStock: async (body) => {
      writeBody = body;
      return { transaction: { applied: true, transactionId: '55555555-5555-4555-8555-555555555555' } };
    },
  });
  const first = await handlePostgresInventoryRequest({
    path: '/api/shared/transactions',
    query: { limit: '25', beforeOccurredAt: '2026-11-22T00:00:00Z', beforeId: '44444444-4444-4444-8444-444444444444' },
    context: context(),
    storage,
  });
  const second = await handlePostgresInventoryRequest({
    method: 'POST',
    path: '/api/shared/transactions',
    body: { type: 'out', materialId, quantity: 1 },
    context: context(),
    storage,
  });
  assert.equal(first.status, 200);
  assert.equal(readOptions.limit, 25);
  assert.equal(readOptions.beforeId, '44444444-4444-4444-8444-444444444444');
  assert.equal(second.status, 201);
  assert.equal(writeBody.materialId, materialId);
});

test('shared registration submits first intake once in a scoped write and maps the receipt', async () => {
  let input;
  const transactionId = randomUUID();
  const storage = fakeStorage({
    registerStock: async (body) => {
      input = body;
      return {
        transaction: { applied: true, transactionId, materialQuantity: 2 },
        material: { id: materialId, name: 'Buffer', quantity: 2, unit: 'mL' },
        createdMaterial: true,
      };
    },
  });
  const requestContext = ownerContext();
  const body = { type: 'in', materialName: 'Buffer', quantity: 2, unit: 'mL', category: 'chemistry', safetyStock: 1, occurredAt: '2026-11-20T03:04:05.000Z' };
  const result = await handlePostgresInventoryRequest({
    method: 'POST',
    path: '/api/shared/transactions',
    body, context: requestContext, storage,
  });
  assert.equal(result.status, 201);
  assert.equal(result.body.createdMaterial, true);
  assert.deepEqual(result.body.material, { id: materialId, name: 'Buffer', quantity: 2, unit: 'mL', availableQuantity: 2 });
  assert.equal(result.body.transaction.transactionId, transactionId);
  assert.deepEqual(input, body);
  assert.deepEqual(storage.calls.map((call) => call.mode), ['write', 'commands']);
  assert.deepEqual(storage.calls[1].context, { ...requestContext, supportGrantId: null });
});

test('shared unit operation maps state-change permission and concurrency errors to workbench responses', async () => {
  const inventoryUnitId = randomUUID();
  const request = {
    method: 'POST', path: `/api/inventory-units/${encodeURIComponent(inventoryUnitId)}/operation`,
    context: ownerContext(), body: { operation: 'state_change', inventoryUnitId: materialId },
  };
  for (const [code, status, message] of [['42501', 403, /没有.*权限/u], ['40P01', 409, /刷新后重试/u], ['40001', 409, /刷新后重试/u]]) {
    const storage = fakeStorage({ transitionInventoryUnit: async (operation) => {
      assert.equal(operation.inventoryUnitId, inventoryUnitId);
      throw Object.assign(new Error('internal PostgreSQL detail'), { code });
    } });
    const result = await handlePostgresInventoryRequest({ ...request, storage });
    assert.equal(result.status, status);
    assert.match(result.body.error, message);
  }
});

test('stocktake responses supply the workbench with complete progress and current counts', async () => {
  const stocktakeId = randomUUID();
  const itemId = randomUUID();
  const item = {
    id: itemId, stocktake_id: stocktakeId, scope_type: 'material', material_id: materialId,
    material_name: 'Gloves', material_unit: 'box', tracking_mode: 'quantity',
    expected_quantity: '4.000', counted_quantity: '2.000', current_quantity: '4.000', reason: 'Physical count',
  };
  const header = {
    id: stocktakeId, title: 'Glove count', status: 'open', created_by_name: 'Inventory manager',
    item_count: '1', counted_count: '1', difference_count: '1', adjustment_count: '0',
  };
  let createInput;
  let current = header;
  const storage = fakeStorage({
    listStocktakes: async () => [current],
    createStocktake: async (input) => { createInput = input; return current; },
    readStocktake: async () => ({ ...current, items: [item] }),
    updateStocktakeItem: async () => item,
    cancelStocktake: async () => { current = { ...header, status: 'cancelled', cancellation_reason: 'Refresh' }; },
    completeStocktake: async () => {
      current = { ...header, status: 'completed', adjustment_count: '1' };
      return { applied: true, stocktakeId, adjustmentTransactionIds: ['adjustment'] };
    },
  });
  const root = '/api/stocktakes';
  const request = (method, path, body, requestContext = ownerContext()) =>
    handlePostgresInventoryRequest({ method, path, body, context: requestContext, storage });

  const scope = { title: header.title, category: 'Consumables', materialId: '' };
  const created = await request('POST', root, scope);
  assert.equal(created.status, 201);
  assert.deepEqual(createInput, scope);
  assert.equal(created.body.stocktake.itemCount, 1);
  assert.equal(created.body.stocktake.createdByName, 'Inventory manager');
  assert.equal(created.body.stocktake.items[0].currentQuantity, 4);
  const counted = await request('PATCH', `${root}/${stocktakeId}/items/${itemId}`, { countedQuantity: '2' });
  assert.equal(counted.status, 200);
  assert.equal(counted.body.item.counted_quantity, '2.000');
  assert.equal(counted.body.stocktake.items[0].countedQuantity, 2);
  assert.equal(counted.body.stocktake.differenceCount, 1);
  const cancelled = await request('POST', `${root}/${stocktakeId}/cancel`, { reason: 'Refresh' });
  assert.equal(cancelled.body.stocktake.cancellationReason, 'Refresh');
  assert.equal(cancelled.body.stocktake.items[0].id, itemId);
  const completed = await request('POST', `${root}/${stocktakeId}/complete`);
  assert.deepEqual(completed.body.adjustmentTransactionIds, ['adjustment']);
  assert.equal(completed.body.stocktake.adjustmentCount, 1);
  const listed = await request('GET', root);
  assert.equal(listed.body.stocktakes[0].countedCount, 1);
  const denied = await request('PATCH', `${root}/${stocktakeId}/items/${itemId}`, { countedQuantity: 3 }, context());
  assert.equal(denied.status, 403);
  assert.equal(storage.calls.filter(({ mode }) => mode === 'write').length, 4);
});

test('locks group writes for one team and clears its previous default before promoting the target', async () => {
  const targetGroupId = randomUUID();
  const queries = [];
  const storage = fakeStorage({});
  storage.withWrite = async (receivedContext, callback) => callback({
    async query(sql, values) {
      queries.push({ sql, values });
      if (sql.includes('for update')) {
        return { rows: [{ id: targetGroupId, name: 'New group', is_default: false }] };
      }
      return { rows: [] };
    },
  }, receivedContext);
  const request = { method: 'PATCH', path: `/api/groups/${targetGroupId}`, body: { isDefault: true }, storage };
  const denied = await handlePostgresInventoryRequest({ ...request, context: context() });
  assert.equal(denied.status, 403);
  assert.equal(queries.length, 0);
  const result = await handlePostgresInventoryRequest({ ...request, context: ownerContext() });
  assert.equal(result.status, 200);
  const [lock, target, clearDefault, promoteTarget, audit] = queries;
  assert.match(lock.sql, /pg_advisory_xact_lock\(hashtextextended\('okklab\.groups:'/u);
  assert.deepEqual(lock.values, [tenantId]);
  assert.match(target.sql, /where team_id = \$1 and id = \$2 for update/u);
  assert.deepEqual(target.values, [tenantId, targetGroupId]);
  assert.match(clearDefault.sql, /set is_default = false[\s\S]*where team_id = \$1 and is_default/u);
  assert.deepEqual(clearDefault.values, [tenantId]);
  assert.match(promoteTarget.sql, /set name = \$3, is_default = is_default or \$4::boolean[\s\S]*where team_id = \$1 and id = \$2/u);
  assert.deepEqual(promoteTarget.values, [tenantId, targetGroupId, 'New group', true]);
  assert.equal(audit.values[3], 'team.group_update');
});

test('omitting a member group uses a typed null and selects the tenant default', async () => {
  const defaultGroupId = randomUUID();
  const queries = [];
  const storage = fakeStorage({});
  storage.withWrite = async (receivedContext, callback) => callback({
    async query(sql, values) {
      queries.push({ sql, values });
      if (sql.includes('from okklab_shared.groups')) return { rows: [{ id: defaultGroupId }] };
      if (sql.includes('insert into okklab_shared.accounts')) {
        assert.equal(values[6], defaultGroupId);
        return { rows: [{ id: values[0], team_id: tenantId, group_id: defaultGroupId, role: 'member' }] };
      }
      return { rows: [] };
    },
  }, receivedContext);
  const result = await handlePostgresInventoryRequest({
    method: 'POST', path: '/api/users', context: ownerContext(), storage,
    body: { username: 'new-member', name: 'New member', password: 'synthetic-test-password' },
  });
  assert.equal(result.status, 201);
  assert.equal(result.body.user.groupId, defaultGroupId);
  assert.match(queries[0].sql, /pg_advisory_xact_lock/u);
  assert.match(queries[1].sql, /where team_id = \$1 and \(id = \$2::uuid or is_default\)/u);
  assert.deepEqual(queries[1].values, [tenantId, null]);
});

test('maps command errors to stable HTTP statuses', async () => {
  for (const [code, status] of [['INVALID_INPUT', 400], ['NOT_FOUND', 404], ['CONFLICT', 409], ['FORBIDDEN', 403]]) {
    const storage = fakeStorage({
      createMaterial: async () => { throw new PostgresCommandError(code, code); },
    });
    const result = await handlePostgresInventoryRequest({
      method: 'POST', path: '/api/shared/materials', body: { name: 'x' }, context: context(), storage,
    });
    assert.equal(result.status, status);
    assert.equal(result.body.error, code);
  }
});

test('rejects missing or non-canonical tenant context before storage access', async () => {
  const storage = fakeStorage({ readSettings: async () => ({}) });
  const missing = await handlePostgresInventoryRequest({ path: '/api/shared/settings', storage });
  const malformed = await handlePostgresInventoryRequest({
    path: '/api/shared/settings', context: { ...context(), tenantId: 'tenant-a' }, storage,
  });
  assert.equal(missing.status, 400);
  assert.equal(malformed.status, 400);
  assert.equal(storage.calls.length, 0);
});

test('rejects unsupported methods, paths, and malformed query values', async () => {
  const storage = fakeStorage({ readSettings: async () => ({}) });
  const method = await handlePostgresInventoryRequest({ method: 'DELETE', path: '/api/shared/settings', context: context(), storage });
  const path = await handlePostgresInventoryRequest({ path: '/api/shared/users', context: context(), storage });
  const query = await handlePostgresInventoryRequest({ path: '/api/shared/materials', query: { includeInactive: 'maybe' }, context: context(), storage });
  assert.equal(method.status, 405);
  assert.equal(path.status, 404);
  assert.equal(query.status, 400);
});

test('hides unexpected database errors behind a generic 500 response', async () => {
  const storage = fakeStorage({ readSettings: async () => { throw new Error('connection secret should not leak'); } });
  const result = await handlePostgresInventoryRequest({ path: '/api/shared/settings', context: context(), storage });
  assert.equal(result.status, 500);
  assert.deepEqual(result.body, { error: '共享库存服务暂时不可用' });
});



test('changing a team account password requires a fresh login', async () => {
  const current = hashPassword('current-pass-123');
  const queries = [];
  const storage = fakeStorage({});
  storage.withWrite = async (receivedContext, callback) => callback({
    async query(sql, values) {
      queries.push({ sql: String(sql), values });
      if (/select salt, password_hash/u.test(String(sql))) {
        return { rows: [{ salt: current.salt, password_hash: current.passwordHash }] };
      }
      if (/internal_account_set_password/u.test(String(sql))) return { rows: [{ ok: true }] };
      return { rows: [] };
    },
  }, receivedContext);

  const response = await handlePostgresInventoryRequest({
    method: 'POST', path: '/api/shared/password', context: context(), storage,
    body: { currentPassword: 'current-pass-123', newPassword: 'replacement-pass-123' },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ok: true, reauthenticate: true });
  assert.match(queries.find(({ sql }) => /select salt, password_hash/u.test(sql)).sql, /for update/u);
  assert.equal(queries.filter(({ sql }) => /internal_account_set_password/u.test(sql)).length, 1);
  assert.equal(queries.filter(({ sql }) => /insert into okklab_shared\.audit_logs/u.test(sql)).length, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPostgresCommands, PostgresCommandError } from '../src/storage/postgres-commands.mjs';

const tenantId = '11111111-1111-4111-8111-111111111111';
const actorUserId = '22222222-2222-4222-8222-222222222222';
const materialId = '33333333-3333-4333-8333-333333333333';

function context() {
  return { tenantId, actorUserId, requestId: randomUUID(), sourceIp: '127.0.0.1' };
}

function fakeClient() {
  const queries = [];
  return {
    queries,
    async query(text, values) {
      queries.push({ text, values });
      if (text.includes('from okklab_shared.audit_logs')) return { rows: [] };
      if (text.includes('returning id, team_id, name')) {
        return { rows: [{ id: materialId, team_id: tenantId, name: 'Buffer', category: 'chemistry', quantity: '2', safety_stock: '1', expiry_warning_days: 30, unit: 'mL', spec: '', tracking_mode: 'quantity', position_code_help: '', usage_context_help: '', active: true, updated_at: '2026-11-22T00:00:00Z' }] };
      }
      if (text.includes('returning id')) return { rows: [{ id: 9 }] };
      return { rows: [] };
    },
  };
}

test('team settings save a versioned logo and keep it on metadata-only updates', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJd8AAAAASUVORK5CYII=', 'base64');
  const brandIcon = `data:image/png;base64,${png.toString('base64')}`;
  const row = { team_id: tenantId, app_name: 'Lab', lab_name: 'Research group', brand_icon_path: null, brand_icon_version: null };
  const queries = [];
  const client = {
    async query(sql, values) {
      queries.push({ sql, values });
      if (sql.includes('insert into okklab_shared.settings')) {
        if (values[6]) {
          [row.brand_icon_path, row.brand_icon_data, row.brand_icon_version] = values.slice(3, 6);
        }
        const { brand_icon_data, ...safeSettings } = row;
        return { rows: [safeSettings] };
      }
      if (sql.includes('and brand_icon_version = $2')) {
        return { rows: values[1] === row.brand_icon_version ? [row] : [] };
      }
      return { rows: [{ brand_icon_path: row.brand_icon_path }] };
    },
  };
  const commands = createPostgresCommands(client, context());
  const settings = { appName: row.app_name, labName: row.lab_name };
  const saved = await commands.upsertSettings({ ...settings, brandIcon });
  const version = saved.brand_icon_path.split('=')[1];
  assert.match(version, /^[a-f0-9]{16}$/u);
  assert.equal(saved.brand_icon_data, undefined);
  assert.equal(saved.brand_icon_version, undefined);
  assert.deepEqual(queries[0].values, [tenantId, 'Lab', 'Research group', null, brandIcon, version, true, null, null, null]);
  assert.equal((await commands.upsertSettings(settings)).brand_icon_path, saved.brand_icon_path);
  assert.equal((await commands.upsertSettings({ ...settings, brandIcon: saved.brand_icon_path })).brand_icon_path, saved.brand_icon_path);
  assert.equal(queries.at(-1).values[6], false);
  const icon = await commands.readBrandIcon(version);
  assert.deepEqual(icon.body, png);
  assert.deepEqual(queries.at(-1).values, [tenantId, version]);
  await assert.rejects(commands.upsertSettings({ ...settings, brandIcon: 'data:image/svg+xml;base64,PHN2Zz4=' }), { statusCode: 400 });
  assert.equal((await commands.upsertSettings({ ...settings, brandIcon: '' })).brand_icon_path, null);
  assert.equal(await commands.readBrandIcon(version), null);
  const legacyPath = '/storage/logo.png';
  assert.equal((await commands.upsertSettings({ ...settings, brandIconPath: legacyPath })).brand_icon_path, legacyPath);
  assert.equal((await commands.upsertSettings({ ...settings, brandIcon: legacyPath })).brand_icon_path, legacyPath);
  assert.equal(queries.at(-1).values[6], false);
});

test('team alert preference patches distinguish false from omitted values', async () => {
  const client = fakeClient();
  const commands = createPostgresCommands(client, context());
  await commands.readSettings();
  assert.match(client.queries[0].text, /show_out_of_stock_alerts, show_low_stock_alerts, show_expiry_alerts/u);
  assert.deepEqual(client.queries[0].values, [tenantId]);

  await commands.upsertSettings({ alertPreferences: { showOutOfStock: false, showExpiry: true } });
  const update = client.queries[1];
  assert.deepEqual(update.values, [tenantId, null, null, null, null, null, false, false, null, true]);
  assert.match(update.text, /coalesce\(\$2::text, settings.app_name\)/u);
  assert.match(update.text, /coalesce\(\$9::boolean, settings.show_low_stock_alerts\)/u);

  for (const alertPreferences of [null, [], { showExpiry: 'false' }]) {
    await assert.rejects(commands.upsertSettings({ alertPreferences }), { code: 'INVALID_INPUT' });
  }
  assert.equal(client.queries.length, 2);
});

test('material commands always scope reads and writes to the resolved team', async () => {
  const client = fakeClient();
  const commands = createPostgresCommands(client, context());
  await commands.listMaterials();
  await commands.createMaterial({ name: 'Buffer', category: 'chemistry', unit: 'mL' });
  assert.equal(client.queries[0].values[0], tenantId);
  assert.equal(client.queries[1].values[0], tenantId);
  assert.match(client.queries[0].text, /where team_id = \$1/);
  assert.match(client.queries[1].text, /insert into okklab_shared\.materials/);
});

test('material unit changes respect the locked team row and all remaining stock', async (t) => {
  const cases = [
    { name: 'same unit with existing stock', unit: 'mL', quantity: '2.000', statements: 2 },
    { name: 'different unit with no stock', unit: 'L', quantity: '0.000', balances: '0.000', statements: 3 },
    { name: 'different unit with ordinary stock', unit: 'L', quantity: '2.000', error: 'CONFLICT', statements: 1 },
    { name: 'different unit with tracked balances and no material quantity', unit: 'L', quantity: '0.000', balances: '2.000', error: 'CONFLICT', statements: 2 },
    { name: 'material missing in the resolved team', unit: 'L', error: 'NOT_FOUND', statements: 1 },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const queries = [];
      const client = {
        async query(sql, values) {
          queries.push(sql);
          assert.deepEqual(values.slice(0, 2), [tenantId, materialId]);
          if (sql.includes('for no key update')) {
            return { rows: scenario.quantity === undefined ? [] : [{ unit: 'mL', quantity: scenario.quantity }] };
          }
          if (sql.includes('inventory_unit_balances')) {
            assert.match(sql, /balance.team_id = item.team_id/u);
            assert.match(sql, /where item.team_id = \$1 and item.material_id = \$2/u);
            assert.doesNotMatch(sql, /\b(usable|active)\b/u);
            return { rows: [{ quantity: scenario.balances }] };
          }
          assert.match(sql, /update okklab_shared\.materials/u);
          assert.equal(values[4], 1.25);
          assert.equal(values[6], scenario.unit);
          return { rows: [{ unit: values[6], safety_stock: '1.250' }] };
        },
      };
      const commands = createPostgresCommands(client, context());
      const update = commands.updateMaterial(materialId, { name: 'New name', unit: scenario.unit, safetyStock: '1.25' });
      if (scenario.error) {
        await assert.rejects(update, { code: scenario.error });
      } else {
        const result = await update;
        assert.equal(result.unit, scenario.unit);
        assert.equal(result.safetyStock, 1.25);
      }
      assert.match(queries[0], /where team_id = \$1 and id = \$2 for no key update/u);
      assert.equal(queries.length, scenario.statements);
    });
  }
});

test('findMaterialByName uses a case-insensitive team-scoped read without requiring UPDATE rights', async () => {
  const client = fakeClient();
  client.query = async function query(text, values) {
    this.queries.push({ text, values });
    return { rows: [{ id: materialId, team_id: context().tenantId, name: 'Buffer' }] };
  };
  const commands = createPostgresCommands(client, context());
  assert.equal((await commands.findMaterialByName(' buffer ')).id, materialId);
  assert.match(client.queries[0].text, /team_id = \$1 and lower\(btrim\(name\)\) = lower\(btrim\(\$2\)\)/u);
  assert.doesNotMatch(client.queries[0].text, /for update/u);
  assert.deepEqual(client.queries[0].values, [context().tenantId, 'buffer']);
});

test('first intake creates the catalog item once and records stock against its returned UUID', async () => {
  const transactionId = randomUUID();
  const client = fakeClient();
  const query = client.query;
  client.query = async (sql, values) => {
    if (sql.includes('record_stock_transaction')) {
      client.queries.push({ text: sql, values });
      return { rows: [{ applied: true, transaction_id: transactionId, audit_id: '10', material_quantity: '5.000' }] };
    }
    return query(sql, values);
  };
  const commands = createPostgresCommands(client, { ...context(), actorRole: 'inventory' });
  const result = await commands.registerStock({ type: 'in', materialName: ' Buffer ', quantity: 5, unit: 'mL' });
  assert.equal(result.createdMaterial, true);
  assert.equal(result.transaction.transactionId, transactionId);
  assert.equal(result.material.quantity, 5);
  assert.match(client.queries[0].text, /pg_advisory_xact_lock.*\n\s*'okklab\.stock:'/u);
  assert.match(client.queries[2].text, /pg_advisory_xact_lock.*\n\s*'okklab\.first-intake:'/u);
  assert.deepEqual(client.queries[2].values, [tenantId, 'Buffer']);
  assert.match(client.queries[4].text, /insert into okklab_shared\.materials/u);
  assert.equal(client.queries[5].values[0], materialId);
  assert.equal(JSON.parse(client.queries[5].values[5]).expected_unit, 'mL');
});

test('a first-intake retry binds to the original material even after its name is reused', async () => {
  const transactionId = randomUUID();
  const request = { ...context(), actorRole: 'inventory' };
  const client = fakeClient();
  client.query = async (text, values) => {
    client.queries.push({ text, values });
    if (text.includes('from okklab_shared.audit_logs')) {
      assert.deepEqual(values.slice(0, 3), [tenantId, request.requestId, actorUserId]);
      return { rows: [{ id: materialId, name: 'Renamed buffer', name_matches: values[3] === 'Buffer', quantity: '5' }] };
    }
    if (text.includes('record_stock_transaction')) {
      assert.equal(values[0], materialId);
      return { rows: [{ applied: false, transaction_id: transactionId, audit_id: '10' }] };
    }
    assert.match(text, /pg_advisory_xact_lock/u);
    return { rows: [] };
  };
  const commands = createPostgresCommands(client, request);
  const input = { type: 'in', materialName: 'Buffer', quantity: 5, unit: 'mL' };
  const result = await commands.registerStock(input);
  assert.deepEqual(result.transaction, { applied: false, transactionId, auditId: '10' });
  assert.equal(result.createdMaterial, false);
  assert.equal(result.material.name, 'Renamed buffer');
  await assert.rejects(commands.registerStock({ ...input, materialName: 'Other' }), { code: 'CONFLICT' });
  assert.equal(client.queries.filter(({ text }) => text.includes('record_stock_transaction')).length, 1);
});

test('members can register existing stock by name and cannot create new catalog entries', async () => {
  const client = fakeClient();
  const transactionId = randomUUID();
  let existing = true;
  client.query = async (text, values) => {
    client.queries.push({ text, values });
    if (text.includes('record_stock_transaction')) {
      return { rows: [{ applied: true, transaction_id: transactionId, audit_id: '9', material_quantity: '4.000' }] };
    }
    if (existing && text.includes('from okklab_shared.materials')) {
      return { rows: [{ id: materialId, team_id: tenantId, name: 'Buffer', quantity: '2', unit: 'mL', tracking_mode: 'quantity', active: true }] };
    }
    return { rows: [] };
  };
  const commands = createPostgresCommands(client, context());
  const result = await commands.registerStock({ type: 'in', materialName: 'buffer', quantity: 2 });
  assert.equal(result.createdMaterial, false);
  assert.equal(result.material.id, materialId);
  assert.equal(result.transaction.transactionId, transactionId);
  existing = false;
  await assert.rejects(commands.registerStock({ type: 'in', materialName: 'other', quantity: 2 }),
    (error) => error instanceof PostgresCommandError && error.code === 'FORBIDDEN' && /联系库存管理员/u.test(error.message));
  assert.equal(client.queries.some(({ text }) => /insert into okklab_shared\.materials/u.test(text)), false);
});

test('recordTransaction calls the atomic stock operation without user-supplied actor information', async () => {
  const client = fakeClient();
  const transactionId = randomUUID();
  client.query = async function query(text, values) {
    this.queries.push({ text, values });
    return { rows: [{ applied: true, transaction_id: transactionId, audit_id: '9', material_quantity: '3.000' }] };
  };
  const commands = createPostgresCommands(client, context());
  const result = await commands.recordTransaction({
    type: 'out', materialId, quantity: 1, counterparty: 'room A', note: 'test',
    occurredAt: '2026-11-20T11:04:05+08:00', unit: 'mL',
    actorName: 'untrusted name', groupId: 'untrusted id', groupName: 'untrusted group',
  });
  assert.deepEqual(result, { applied: true, transactionId, auditId: '9', materialQuantity: 3 });
  assert.equal(client.queries.length, 1);
  const [{ text, values }] = client.queries;
  assert.match(text, /record_stock_transaction\(\$1::uuid, \$2::text, \$3::numeric, \$4::text, \$5::text, \$6::jsonb, \$7::timestamptz\)/);
  assert.deepEqual(values.slice(0, 5), [materialId, 'out', 1, 'room A', 'test']);
  assert.deepEqual(JSON.parse(values[5]), {
    source_type: 'manual', operation: 'stock', expected_unit: 'mL', inventory_unit_id: null, inventory_unit_label: '',
    status_id: null, status_name: '', access_scope: '', owner_user_id: null, owner_name: '', position_code: '',
  });
  assert.equal(values[6], '2026-11-20T03:04:05.000Z');
});

test('recordTransaction preserves the response for an existing request', async () => {
  const transactionId = randomUUID();
  const client = { query: async () => ({ rows: [{ applied: false, transaction_id: transactionId, audit_id: '9' }] }) };
  const commands = createPostgresCommands(client, context());
  assert.deepEqual(await commands.recordTransaction({ type: 'in', materialId, quantity: 1 }), {
    applied: false, transactionId, auditId: '9',
  });
});

test('recordTransaction rejects invalid quantity before issuing SQL', async () => {
  const client = fakeClient();
  const commands = createPostgresCommands(client, context());
  await assert.rejects(
    commands.recordTransaction({ type: 'in', materialId, quantity: 0 }),
    (error) => error instanceof PostgresCommandError && error.code === 'INVALID_INPUT',
  );
  assert.equal(client.queries.length, 0);
});

test('recordTransaction rejects an invalid occurrence time before issuing SQL', async () => {
  const client = fakeClient();
  const commands = createPostgresCommands(client, context());
  for (const occurredAt of ['not-a-date', '2026-11-20T11:04', '2026-02-30T11:04:05Z', true]) {
    await assert.rejects(commands.recordTransaction({ type: 'in', materialId, quantity: 1, occurredAt }),
      (error) => error instanceof PostgresCommandError && error.code === 'INVALID_INPUT');
  }
  assert.equal(client.queries.length, 0);
});

test('inventory unit creation and status listing remain team-scoped', async () => {
  const client = fakeClient();
  client.query = async function query(text, values) {
    this.queries.push({ text, values });
    if (text.includes('select id, active from okklab_shared.materials')) return { rows: [{ id: materialId, active: true }] };
    if (text.includes('returning id, team_id, material_id, unit_type')) {
      return { rows: [{ id: '44444444-4444-4444-8444-444444444444', team_id: tenantId, material_id: materialId, unit_type: 'container' }] };
    }
    return { rows: [] };
  };
  const commands = createPostgresCommands(client, context());
  await commands.listInventoryStatuses(materialId);
  await commands.createInventoryUnit({ materialId, unitType: 'container', label: 'Box A', capacity: 5 });
  assert.equal(client.queries[0].values[0], tenantId);
  assert.equal(client.queries[0].values[1], materialId);
  const insert = client.queries.find((item) => item.text.includes('insert into okklab_shared.inventory_units'));
  assert.equal(insert.values[0], tenantId);
  assert.equal(insert.values[1], materialId);
});

test('tracked label lookup scopes the unit, material, balances and owner name to the session team', async () => {
  const client = fakeClient();
  const commands = createPostgresCommands(client, context());
  const unknownUnitId = randomUUID();
  await assert.rejects(commands.readInventoryDetail({ unitId: unknownUnitId }), { code: 'NOT_FOUND' });
  assert.equal(client.queries.length, 1);
  assert.deepEqual(client.queries[0].values, [tenantId, null, unknownUnitId]);
  assert.ok(client.queries[0].text.includes('from okklab_shared.inventory_units where team_id = $1 and id = $3::uuid'));
  assert.ok(client.queries[0].text.includes('where m.team_id = $1'));
  assert.ok(client.queries[0].text.includes('on b.team_id = u.team_id and b.inventory_unit_id = u.id'));
  assert.ok(client.queries[0].text.includes('on a.team_id = b.team_id'));
  await assert.rejects(commands.readInventoryDetail({ unitId: 'invalid' }), { code: 'INVALID_INPUT' });
  assert.equal(client.queries.length, 1);
});

test('inventory transition locks source balance and writes one event for the resolved team', async () => {
  const client = fakeClient();
  client.query = async function query(text, values) {
    this.queries.push({ text, values });
    if (text.includes('from okklab_shared.audit_logs')) return { rows: [] };
    if (text.includes('from okklab_shared.inventory_units') && text.includes('for update')) {
      return { rows: [{ id: '44444444-4444-4444-8444-444444444444', material_id: materialId, label: 'Box A', active: true }] };
    }
    if (text.includes('from okklab_shared.inventory_unit_balances')) return { rows: [{ quantity: '3' }] };
    if (text.includes('insert into okklab_shared.audit_logs')) return { rows: [{ id: 12 }] };
    return { rows: [] };
  };
  const commands = createPostgresCommands(client, context());
  const result = await commands.transitionInventoryUnit({
    inventoryUnitId: '44444444-4444-4444-8444-444444444444',
    quantity: 1,
    eventType: 'state_change',
    fromStatusId: '55555555-5555-4555-8555-555555555555',
    toStatusId: '66666666-6666-4666-8666-666666666666',
    fromAccessScope: 'shared',
    toAccessScope: 'shared',
    fromPositionCode: 'A-1',
    toPositionCode: 'B-1',
  });
  assert.equal(result.applied, true);
  const unitLock = client.queries.find((item) => item.text.includes('from okklab_shared.inventory_units') && item.text.includes('for update'));
  const balanceLock = client.queries.find((item) => item.text.includes('from okklab_shared.inventory_unit_balances'));
  const eventInsert = client.queries.find((item) => item.text.includes('insert into okklab_shared.inventory_events'));
  assert.equal(unitLock.values[0], tenantId);
  assert.equal(balanceLock.values[0], tenantId);
  assert.equal(eventInsert.values[1], tenantId);
});

const statusChangeBase = {
  operation: 'state_change',
  inventoryUnitId: '44444444-4444-4444-8444-444444444444',
  fromStatusId: '55555555-5555-4555-8555-555555555555',
  toStatusId: '66666666-6666-4666-8666-666666666666',
  fromAccessScope: 'user',
  fromOwnerUserId: actorUserId,
  fromPositionCode: 'A-1',
  expectedQuantity: 3,
  quantity: 3,
  note: '盘点后确认可用',
};

function fakeStateChangeClient({ allowed = true, materialActive = true, unitActive = true, balanceQuantity = '3', statusCount = 2 } = {}) {
  let audit;
  const client = fakeClient();
  client.query = async function query(text, values) {
    this.queries.push({ text, values });
    if (text.includes('current_team_role')) return { rows: [{ allowed }] };
    if (text.includes('from okklab_shared.audit_logs')) return { rows: audit ? [audit] : [] };
    if (text.includes('for share of m')) return { rows: [{ id: materialId, active: materialActive, tracking_mode: 'tracked' }] };
    if (text.includes('from okklab_shared.inventory_units')) {
      return { rows: [{ material_id: materialId, active: unitActive, unit_type: 'container' }] };
    }
    if (text.includes('from okklab_shared.inventory_statuses')) {
      return { rows: [
        { id: statusChangeBase.fromStatusId, name: '待复核' },
        { id: statusChangeBase.toStatusId, name: '可用' },
      ].slice(0, statusCount) };
    }
    if (text.includes('select quantity')) return { rows: [{ quantity: balanceQuantity }] };
    if (text.includes('insert into okklab_shared.audit_logs')) {
      audit = { id: 12, actor_user_id: values[1], action: 'inventory.unit_transition', object_id: values[3], detail: JSON.parse(values[4]) };
      return { rows: [{ id: audit.id }] };
    }
    return { rows: [] };
  };
  return client;
}

test('shared status changes preserve the full position, access and owner and replay only the same request', async () => {
  const client = fakeStateChangeClient();
  const requestContext = context();
  const commands = createPostgresCommands(client, requestContext);
  const result = await commands.transitionInventoryUnit({
    ...statusChangeBase, eventType: 'dispose', toAccessScope: 'shared', toOwnerUserId: materialId, toPositionCode: 'B-1',
  });
  assert.equal(result.applied, true);
  const getQuery = (fragment) => client.queries.find(({ text }) => text.includes(fragment));
  assert.match(getQuery('current_team_role').text, /'owner', 'admin', 'inventory'/u);
  assert.deepEqual(getQuery('pg_advisory_xact_lock').values, [tenantId, requestContext.requestId]);
  assert.doesNotMatch(getQuery('from okklab_shared.audit_logs').text, /for update/iu);
  assert.match(getQuery('from okklab_shared.inventory_statuses').text, /material_id = \$2[\s\S]*active and not terminal/u);
  assert.deepEqual(getQuery('delete from okklab_shared.inventory_unit_balances').values,
    [tenantId, statusChangeBase.inventoryUnitId, statusChangeBase.fromStatusId, 'user', actorUserId, 'A-1']);
  assert.deepEqual(getQuery('insert into okklab_shared.inventory_unit_balances').values,
    [tenantId, statusChangeBase.inventoryUnitId, statusChangeBase.toStatusId, 'user', actorUserId, 'A-1', 3]);
  const event = getQuery('insert into okklab_shared.inventory_events');
  assert.equal(event.values[3], 'state_change');
  assert.deepEqual(event.values.slice(-2), ['待复核', '可用']);
  assert.deepEqual(await commands.transitionInventoryUnit({ ...statusChangeBase, expectedQuantity: '3.000' }), { ...result, applied: false });
  await assert.rejects(commands.transitionInventoryUnit({ ...statusChangeBase, note: '其他理由' }), { code: 'CONFLICT' });
  await assert.rejects(createPostgresCommands(client, { ...requestContext, actorUserId: materialId }).transitionInventoryUnit(statusChangeBase), { code: 'CONFLICT' });
  assert.equal(client.queries.filter(({ text }) => text.includes('insert into okklab_shared.inventory_events')).length, 1);
});

test('shared status changes reject forbidden or stale writes before touching balances', async () => {
  const scenarios = [
    { fixture: { allowed: false }, code: 'FORBIDDEN', message: /没有.*权限/u },
    { fixture: { materialActive: false }, code: 'CONFLICT', message: /耗材不可更改/u },
    { fixture: { unitActive: false }, code: 'CONFLICT', message: /已归档/u },
    { fixture: { statusCount: 1 }, code: 'CONFLICT', message: /状态不可用/u },
    { fixture: { balanceQuantity: '2' }, code: 'CONFLICT', message: /数量已变化/u },
    { input: { quantity: 1 }, code: 'CONFLICT', message: /须整格/u },
    { input: { quantity: 4 }, code: 'CONFLICT', message: /超过当前库存/u },
    { input: { quantity: 0.1251 }, code: 'INVALID_INPUT', message: /最多保留三位小数/u },
    { input: { toStatusId: statusChangeBase.fromStatusId }, code: 'INVALID_INPUT', message: /请选择不同/u },
    { input: { operation: 'use' }, code: 'INVALID_INPUT', message: /仅支持更改库存状态/u },
  ];
  for (const { fixture, input, code, message } of scenarios) {
    const client = fakeStateChangeClient(fixture);
    await assert.rejects(createPostgresCommands(client, context()).transitionInventoryUnit({ ...statusChangeBase, ...input }), { code, message });
    assert.equal(client.queries.some(({ text }) => /insert into|update okklab_shared|delete from/iu.test(text)), false);
  }
});

test('stocktake workflow keeps header and items in the resolved team', async () => {
  const client = fakeClient();
  client.query = async function query(text, values) {
    this.queries.push({ text, values });
    if (text.includes('insert into okklab_shared.stocktakes')) {
      return { rows: [{ id: '77777777-7777-4777-8777-777777777777', team_id: tenantId, status: 'open' }] };
    }
    return { rows: [] };
  };
  const commands = createPostgresCommands(client, context());
  const result = await commands.createStocktake({
    title: 'November count',
    items: [{ materialId, materialName: 'Buffer', materialUnit: 'mL', expectedQuantity: 2 }],
  });
  assert.equal(result.status, 'open');
  const header = client.queries.find((item) => item.text.includes('insert into okklab_shared.stocktakes'));
  const item = client.queries.find((entry) => entry.text.includes('insert into okklab_shared.stocktake_items'));
  assert.equal(header.values[1], tenantId);
  assert.equal(item.values[1], tenantId);
  await assert.rejects(
    commands.createStocktake({ title: 'Bad item', items: [{ materialId, materialName: 'Buffer', materialUnit: 'mL', expectedQuantity: 1, scopeType: 'inventory_unit' }] }),
    (error) => error instanceof PostgresCommandError && error.code === 'INVALID_INPUT',
  );
});

test('quantity stocktake completion writes one adjustment transaction and audit', async () => {
  const client = fakeClient();
  const stocktakeId = '77777777-7777-4777-8777-777777777777';
  const itemId = '88888888-8888-4888-8888-888888888888';
  const requestContext = context();
  client.query = async function query(text, values) {
    this.queries.push({ text, values });
    if (text.includes('from okklab_shared.audit_logs')) return { rows: [] };
    if (text.includes('from okklab_shared.stocktakes') && text.includes('for update')) {
      return { rows: [{ id: stocktakeId, team_id: tenantId, title: 'November count', status: 'open' }] };
    }
    if (text.includes('from okklab_shared.stocktake_items')) {
      return { rows: [{
        id: itemId, scope_type: 'material', material_id: materialId, material_name: 'Buffer', material_unit: 'mL',
        tracking_mode: 'quantity', inventory_unit_id: null, inventory_unit_label: '', expected_quantity: '4',
        counted_quantity: '6', reason: 'found a reserve bottle', resolution_note: '', adjustment_transaction_id: null,
        resolved_at: null, current_material_name: 'Buffer', current_material_unit: 'mL', current_quantity: '4',
        material_active: true, material_tracking_mode: 'quantity',
      }] };
    }
    if (text.includes('update okklab_shared.stocktakes')) {
      return { rows: [{ id: stocktakeId, team_id: tenantId, status: 'completed' }] };
    }
    if (text.includes('insert into okklab_shared.audit_logs')) return { rows: [{ id: 42, occurred_at: '2026-11-22T00:00:00Z' }] };
    return { rows: [] };
  };
  const commands = createPostgresCommands(client, requestContext);
  const result = await commands.completeStocktake(stocktakeId);
  assert.equal(result.applied, true);
  assert.equal(result.adjustmentTransactionIds.length, 1);
  const transaction = client.queries.find((item) => item.text.includes('insert into okklab_shared.transactions'));
  assert.equal(transaction.values[1], tenantId);
  assert.equal(transaction.values[2], 'in');
  assert.equal(transaction.values[5], 2);
  assert.match(transaction.text, /inventory_adjustment/);
  const materialUpdate = client.queries.find((item) => item.text.includes('update okklab_shared.materials'));
  assert.equal(materialUpdate.values[0], tenantId);
  assert.equal(materialUpdate.values[2], 6);
  const audit = client.queries.find((item) => item.text.includes("'stocktake.complete'"));
  assert.equal(audit.values[0], tenantId);
  assert.equal(audit.values[2], requestContext.requestId);
});

test('tracked stocktake completion requires individual unit resolution', async () => {
  const client = fakeClient();
  const stocktakeId = '77777777-7777-4777-8777-777777777777';
  client.query = async function query(text, values) {
    this.queries.push({ text, values });
    if (text.includes('from okklab_shared.audit_logs')) return { rows: [] };
    if (text.includes('from okklab_shared.stocktakes') && text.includes('for update')) {
      return { rows: [{ id: stocktakeId, team_id: tenantId, title: 'Tracked count', status: 'open' }] };
    }
    if (text.includes('from okklab_shared.stocktake_items')) {
      return { rows: [{
        id: '88888888-8888-4888-8888-888888888888', scope_type: 'inventory_unit', material_id: materialId,
        material_name: 'Probe', material_unit: 'piece', tracking_mode: 'tracked', inventory_unit_id: '99999999-9999-4999-8999-999999999999',
        inventory_unit_label: 'Box A', expected_quantity: '1', counted_quantity: '1', reason: '', resolution_note: '',
        adjustment_transaction_id: null, resolved_at: null, current_material_name: 'Probe', current_material_unit: 'piece',
        current_quantity: '1', material_active: true, material_tracking_mode: 'tracked',
      }] };
    }
    return { rows: [] };
  };
  const commands = createPostgresCommands(client, context());
  await assert.rejects(
    commands.completeStocktake(stocktakeId),
    (error) => error instanceof PostgresCommandError
      && error.code === 'CONFLICT'
      && error.message.includes('individual correction'),
  );
  assert.equal(client.queries.some((item) => item.text.includes('insert into okklab_shared.transactions')), false);
});

test('tracked stocktake item can be resolved only after usable unit balance matches the count', async () => {
  const client = fakeClient();
  const stocktakeId = '77777777-7777-4777-8777-777777777777';
  const itemId = '88888888-8888-4888-8888-888888888888';
  const unitId = '99999999-9999-4999-8999-999999999999';
  client.query = async function query(text, values) {
    this.queries.push({ text, values });
    if (text.includes('from okklab_shared.stocktake_items') && text.includes('join okklab_shared.stocktakes')) {
      return { rows: [{ id: itemId, scope_type: 'inventory_unit', tracking_mode: 'tracked', inventory_unit_id: unitId, counted_quantity: '1', status: 'open' }] };
    }
    if (text.includes('from okklab_shared.inventory_unit_balances')) return { rows: [{ current_quantity: '1' }] };
    if (text.includes('update okklab_shared.stocktake_items')) return { rows: [{ id: itemId, resolved_at: '2026-11-22T00:00:00Z' }] };
    return { rows: [] };
  };
  const commands = createPostgresCommands(client, context());
  const result = await commands.resolveStocktakeItem({ stocktakeId, itemId, resolutionNote: '已在库存单元中修正' });
  assert.equal(result.id, itemId);
  const balance = client.queries.find((item) => item.text.includes('from okklab_shared.inventory_unit_balances'));
  assert.equal(balance.values[0], tenantId);
  assert.equal(balance.values[1], unitId);
});

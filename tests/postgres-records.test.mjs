import test from 'node:test';
import assert from 'node:assert/strict';
import { handlePostgresInventoryRequest } from '../src/server/postgres-inventory-api.mjs';
import { decodeRecordCursor } from '../src/server/record-query.mjs';
import { createPostgresCommands } from '../src/storage/postgres-commands.mjs';

const teamId = '11111111-1111-4111-8111-111111111111';
const actorId = '22222222-2222-4222-8222-222222222222';
const materialId = '33333333-3333-4333-8333-333333333333';
const trackedId = '44444444-4444-4444-8444-444444444444';
const unitId = '55555555-5555-4555-8555-555555555555';
const statusId = '66666666-6666-4666-8666-666666666666';
const eventId = '77777777-7777-4777-8777-777777777777';
const transactionId = '88888888-8888-4888-8888-888888888888';
const context = { tenantId: teamId, actorUserId: actorId, requestId: '99999999-9999-4999-8999-999999999999', sourceIp: '127.0.0.1', authMode: 'internal', actorRole: 'member' };
const occurredAt = '2026-01-01T04:05:06.123499Z';

const transaction = {
  kind: 'transaction', id: transactionId, occurred_at: occurredAt, cursor_time: occurredAt, source_order: 2,
  record: { id: transactionId, material_id: materialId, material_name: 'Sample Bags', type: 'out', quantity: '2', unit: 'pack', actor_user_id: actorId, actor_name: 'Member', occurred_at: occurredAt },
};
const inventoryEvent = {
  kind: 'event', id: eventId, occurred_at: '2026-01-01T04:05:06.123498Z', source_order: 1,
  record: { id: eventId, material_id: trackedId, material_name: 'Probe', inventory_unit_id: unitId, event_type: 'use', quantity: '1', material_unit: 'piece', actor_name: 'Member', occurred_at: occurredAt },
};

function recordsStorage(handleQuery, commands = {}) {
  const calls = [];
  const client = { query: async (sql, values) => handleQuery(sql, values) };
  return {
    calls,
    async withRead(transactionContext, callback, options) {
      calls.push({ transactionContext, options });
      return callback(client, transactionContext);
    },
    async withWrite() { assert.fail('Read-only reports must not open a write transaction'); },
    createCommands() { return commands; },
  };
}

function request(query, storage, requestContext = context) {
  return handlePostgresInventoryRequest({ path: '/api/transactions', query: new URLSearchParams(query), context: requestContext, storage });
}

test('shared records combine both sources and retain exact cursor precision', async () => {
  const calls = [];
  const storage = recordsStorage((sql, values) => {
    calls.push(values);
    assert.match(sql, /transactions t[\s\S]+union all[\s\S]+inventory_events e/u);
    assert.equal(values[0], teamId);
    assert.equal(values[1], actorId);
    assert.equal(values[4], 'all');
    assert.equal(values[5], 'Member');
    assert.equal(values[9], 2);
    return { rows: [{ total: '2', records: values[6] ? [inventoryEvent] : [transaction, inventoryEvent] }] };
  });
  const filters = 'mode=page&pageSize=1&scope=mine&q=Member';
  const first = await request(filters, storage);
  assert.equal(first.status, 200);
  assert.equal(first.body.total, 2);
  assert.equal(first.body.items[0].record.id, transactionId);
  assert.equal(first.body.items[0].record.userName, 'Member');
  assert.equal(first.body.hasMore, true);
  assert.equal(decodeRecordCursor(first.body.nextCursor, { allowMicroseconds: true }).occurredAt, occurredAt);
  const second = await request(`${filters}&cursor=${encodeURIComponent(first.body.nextCursor)}`, storage);
  assert.equal(second.status, 200);
  assert.deepEqual(calls[1].slice(6, 9), [occurredAt, 2, transactionId]);
  assert.equal(second.body.items[0].event.id, eventId);
  assert.equal(second.body.items[0].event.unit, 'piece');
  assert.equal(second.body.total, 2);
  assert.equal(second.body.hasMore, false);
  assert.equal(second.body.nextCursor, '');
});

test('shared CSV returns all filtered records without inventory snapshot or page limit', async () => {
  const from = '2026-01-01T00:00:00.000Z';
  const to = '2026-01-01T23:59:59.999Z';
  const storage = recordsStorage((sql, values) => {
    assert.doesNotMatch(sql, /\blimit\b/iu);
    assert.deepEqual(values, [teamId, actorId, from, to, 'all', 'Sample%']);
    return { rows: [...Array(62).fill(transaction), inventoryEvent] };
  });
  const result = await request(`mode=export&report=records&scope=mine&q=Sample%25&from=${from}&to=${to}`, storage);
  assert.equal(result.status, 200);
  assert.equal(result.body.transactions.length, 62);
  assert.equal(result.body.inventoryEvents[0].userName, 'Member');
  assert.equal(result.body.inventoryEvents[0].unit, 'piece');
  assert.deepEqual(Object.keys(result.body), ['transactions', 'total', 'inventoryEvents', 'eventTotal']);
});

test('shared workbook uses one snapshot, correct tracked balances, and role-specific archive visibility', async () => {
  const quantityMaterial = { id: materialId, quantity: 39, active: true, name: 'Sample Bags', trackingMode: 'quantity', unit: 'pack' };
  const trackedMaterial = { id: trackedId, quantity: 0, active: true, name: 'Probe', trackingMode: 'tracked', expiryWarningDays: 30, unit: 'piece' };
  const archivedMaterial = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', quantity: 0, active: false, name: 'Archive', trackingMode: 'quantity', unit: 'pack' };
  const entry = {
    material: trackedMaterial,
    statuses: [{ id: statusId, material_id: trackedId, name: 'Ready', usable: true, active: true, terminal: false, sort_order: 0 }],
    units: [{ id: unitId, material_id: trackedId, label: 'Box A', unit_type: 'container', active: true, expiry_date: null }],
    balances: [{ inventory_unit_id: unitId, status_id: statusId, access_scope: 'shared', quantity: '7' }],
  };
  const storage = recordsStorage((sql) => ({ rows: sql.includes('union all') ? [transaction] : [] }), {
    readSettings: async () => ({ app_name: 'Fixture' }),
    listMaterials: async ({ includeInactive }) => [quantityMaterial, trackedMaterial, ...(includeInactive ? [archivedMaterial] : [])],
    listInventoryExportDetails: async () => [entry],
  });
  const member = await request('mode=export', storage);
  assert.equal(member.status, 200);
  assert.equal(storage.calls[0].options.consistentSnapshot, true);
  assert.deepEqual(member.body.materials.map(({ quantity, availableQuantity }) => [quantity, availableQuantity]), [[39, 39], [7, 7]]);
  assert.equal(member.body.inventoryUnits[0].quantity, 7);
  assert.equal(member.body.materialStats[0].currentUnit.totalOut, 2);
  assert.equal(member.body.directory.length, 0);
  const owner = await request('mode=export', storage, { ...context, actorRole: 'owner' });
  assert.equal(owner.status, 200);
  assert.equal(owner.body.materials.at(-1).name, 'Archive');
});


test('tracked material history reports its true total when the display is limited', async () => {
  const storage = recordsStorage((sql, values) => {
    assert.match(sql, /count\(\*\) over \(\) as matched_count/u);
    assert.deepEqual(values, [teamId, trackedId, unitId, 1]);
    return { rows: [{ ...inventoryEvent.record, matched_count: '501' }] };
  });
  storage.createCommands = createPostgresCommands;
  const result = await handlePostgresInventoryRequest({
    path: '/api/inventory-events',
    query: new URLSearchParams({ materialId: trackedId, unitId, limit: 1 }),
    context,
    storage,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.total, 501);
  assert.equal(result.body.events.length, 1);
  assert.equal(result.body.events[0].userName, 'Member');
  assert.equal('matched_count' in result.body.events[0], false);
});

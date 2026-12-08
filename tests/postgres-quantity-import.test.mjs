import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { handlePostgresInventoryRequest } from '../src/server/postgres-inventory-api.mjs';

const context = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  actorUserId: '22222222-2222-4222-8222-222222222222',
  actorRole: 'inventory',
  authMode: 'internal',
  sourceIp: '127.0.0.1',
  requestId: randomUUID(),
};
const requestRows = [{ name: 'Sample tube', quantity: 7, safetyStock: 3, unit: 'box' }];

function send({ query, actorRole = context.actorRole, method = 'POST', path = '/api/import', rows = requestRows } = {}) {
  const storage = {
    withRead: () => assert.fail('Import requires one write transaction'),
    createCommands: () => assert.fail('Import writes the batch using the same transaction client'),
    withWrite: (receivedContext, callback) => {
      assert.equal(receivedContext.tenantId, context.tenantId);
      return callback({ query: async (sql, values) => ({ rows: query(sql, values) }) }, receivedContext);
    },
  };
  return handlePostgresInventoryRequest({ path, method, body: { rows }, context: { ...context, actorRole }, storage });
}

const allowed = [{ allowed: true }];

test('shared import accepts both paths, updates ordinary materials, writes the ledger, and returns counts only', async () => {
  for (const path of ['/api/import', '/api/shared/import']) {
    const calls = [];
    const result = await send({ path, query(sql, values) {
      calls.push(sql);
      assert.equal(values[0], context.tenantId);
      if (sql.includes('current_team_role')) return allowed;
      if (sql.includes('pg_advisory_xact_lock') || sql.startsWith('select actor_user_id')) return [];
      if (sql.includes('order by id for update')) {
        return [{ id: randomUUID(), name: 'Sample tube', quantity: '3.000', tracking_mode: 'quantity', active: true, expiry_warning_days: 30, unit: 'box' }];
      }
      if (sql.includes('with batch')) {
        const [material] = JSON.parse(values[2]);
        assert.equal(material.quantity, 7);
        assert.equal(material.safety_stock, 3);
        assert.match(sql, /insert into okklab_shared\.transactions[\s\S]+'inventory_adjustment'/u);
        return [{ imported: 1, adjustments: 1 }];
      }
      assert.deepEqual(values.slice(1, 4), [context.actorUserId, context.requestId, 'inventory.import']);
      assert.equal(JSON.parse(values[4]).adjustments, 1);
      return [];
    } });
    assert.deepEqual(result, { status: 200, body: { imported: 1, adjustments: 1 } });
    assert.equal(calls.length, 6);
  }
});

test('deny non-inventory roles and recheck the authenticated role against PostgreSQL', async () => {
  for (const actorRole of ['member', 'viewer']) {
    const result = await send({ actorRole, query: () => assert.fail('Forbidden actor reached storage') });
    assert.equal(result.status, 403);
  }
  const result = await send({ query(sql) {
    assert.match(sql, /current_team_role/u);
    return [{ allowed: false }];
  } });
  assert.equal(result.status, 403);
  assert.equal((await send({ method: 'GET' })).status, 405);
});

test('reject an entire upload when a row would overwrite a tracked material', async () => {
  const result = await send({ rows: [...requestRows, { name: 'Tracked sample', quantity: 2 }], query(sql) {
    if (sql.includes('current_team_role')) return allowed;
    if (sql.includes('pg_advisory_xact_lock') || sql.startsWith('select actor_user_id')) return [];
    if (sql.includes('order by id for update')) {
      return [{ id: randomUUID(), name: 'Tracked sample', quantity: '0.000', tracking_mode: 'tracked', active: true, unit: 'piece' }];
    }
    assert.fail('Rejected import attempted to write');
  } });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /状态化库存/u);
});

test('reuse the first receipt only when both the data and its actor match the request ID', async () => {
  let detail;
  let writes = 0;
  const query = (sql, values) => {
    if (sql.includes('current_team_role')) return allowed;
    if (sql.includes('pg_advisory_xact_lock') || sql.includes('order by id for update')) return [];
    if (sql.startsWith('select actor_user_id')) return detail ? [{ actor_user_id: context.actorUserId, action: 'inventory.import', detail }] : [];
    if (sql.includes('with batch')) {
      writes++;
      return [{ imported: 1, adjustments: 1 }];
    }
    detail = JSON.parse(values[4]);
    return [];
  };
  assert.deepEqual(await send({ query }), await send({ query }));
  assert.equal(writes, 1);
  const collision = await send({ query, rows: [{ ...requestRows[0], quantity: 5 }] });
  assert.equal(collision.status, 409);
  assert.equal(writes, 1);
});

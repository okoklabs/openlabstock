import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  TENANT_TRANSFER_VERSION,
  exportTenantSnapshot,
  planTenantRestore,
  validateTenantSnapshot,
  TenantTransferError,
} from '../src/storage/postgres-transfer.mjs';

const tenantId = '11111111-1111-4111-8111-111111111111';
const actorUserId = '22222222-2222-4222-8222-222222222222';
const materialId = '33333333-3333-4333-8333-333333333333';

function context() {
  return { tenantId, actorUserId, requestId: randomUUID(), sourceIp: '127.0.0.1' };
}

function emptySnapshot() {
  return {
    version: TENANT_TRANSFER_VERSION,
    tenantId,
    exportedAt: new Date().toISOString(),
    tables: {
      settings: [], materials: [], inventory_statuses: [], inventory_units: [],
      inventory_unit_balances: [], inventory_events: [], transactions: [],
      stocktakes: [], stocktake_items: [], audit_logs: [],
    },
  };
}

test('tenant transfer rejects mixed team rows and references outside the snapshot', () => {
  const snapshot = emptySnapshot();
  snapshot.tables.materials.push({ team_id: tenantId, id: materialId });
  snapshot.tables.transactions.push({
    team_id: tenantId,
    id: '44444444-4444-4444-8444-444444444444',
    material_id: '55555555-5555-4555-8555-555555555555',
  });
  assert.throws(
    () => validateTenantSnapshot(snapshot, context()),
    (error) => error instanceof TenantTransferError && error.code === 'CROSS_TENANT_REFERENCE',
  );
  snapshot.tables.transactions = [];
  snapshot.tables.materials[0].team_id = '66666666-6666-4666-8666-666666666666';
  assert.throws(
    () => validateTenantSnapshot(snapshot, context()),
    (error) => error instanceof TenantTransferError && error.code === 'CROSS_TENANT_REFERENCE',
  );
});

test('tenant transfer produces a count plan for a valid snapshot', () => {
  const snapshot = emptySnapshot();
  snapshot.tables.materials.push({ team_id: tenantId, id: materialId });
  const plan = planTenantRestore(snapshot, context());
  assert.equal(plan.tenantId, tenantId);
  assert.equal(plan.counts.materials, 1);
  assert.equal(plan.counts.transactions, 0);
});

test('tenant export reads every prototype table with the resolved tenant', async () => {
  const queries = [];
  const client = {
    async query(sql, values) {
      queries.push({ sql, values });
      return { rows: [] };
    },
  };
  const snapshot = await exportTenantSnapshot(client, context());
  assert.equal(snapshot.version, TENANT_TRANSFER_VERSION);
  assert.equal(snapshot.tenantId, tenantId);
  assert.equal(queries.length, 10);
  assert(queries.every((query) => query.values[0] === tenantId));
});

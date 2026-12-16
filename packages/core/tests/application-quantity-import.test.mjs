import assert from 'node:assert/strict';
import test from 'node:test';
import { executeQuantityImport } from '../src/application/inventory/execute-quantity-import.mjs';

const user = { id: 'user-1', name: 'Member', groupId: 'group-1' };
const material = {
  id: 'material-1', name: 'Filter', category: 'Lab', quantity: 5, safetyStock: 1,
  unit: 'box', spec: '50 per box', trackingMode: 'quantity', positionCodeHelp: '', usageContextHelp: '',
  active: true, updatedAt: '2026-01-01T00:00:00.000Z',
};

function createRepository({ materials = [material], group = { id: 'group-1', name: 'Lab group' } } = {}) {
  const writes = [];
  return {
    writes,
    readMaterials: () => materials,
    readGroup: (groupId) => group?.id === groupId ? group : null,
    write: async (command) => writes.push(command),
  };
}

test('quantity import commits one complete command after the plan is valid', async () => {
  const repository = createRepository();
  let id = 0;
  const result = await executeQuantityImport({
    rows: [{ name: 'Filter', quantity: 8, unit: 'box' }],
    repository,
    user,
    occurredAt: '2026-12-15T00:00:00.000Z',
    createId: () => `id-${++id}`,
  });

  assert.deepEqual(result, { ok: true, imported: 1, adjustments: 1 });
  assert.equal(repository.writes.length, 1);
  assert.equal(repository.writes[0].operation, 'quantityImport');
  assert.equal(repository.writes[0].materials[0].quantity, 8);
  assert.equal(repository.writes[0].transactions[0].groupId, 'group-1');
  assert.equal(repository.writes[0].transactions[0].sourceType, 'inventory_adjustment');
});

test('quantity import does not write when any row conflicts', async () => {
  const repository = createRepository();
  const result = await executeQuantityImport({
    rows: [{ name: 'New material', quantity: 2 }, { name: 'Filter', quantity: 3, unit: 'roll' }],
    repository,
    user,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'conflict');
  assert.equal(repository.writes.length, 0);
});

test('quantity import awaits repository reads and propagates a failed write', async () => {
  const repository = createRepository();
  const failure = new Error('write failed');
  await assert.rejects(executeQuantityImport({
    rows: [{ name: 'Filter', quantity: 8, unit: 'box' }], user,
    repository: {
      readMaterials: async () => repository.readMaterials(),
      readGroup: async (id) => repository.readGroup(id),
      write: async (command) => { await repository.write(command); throw failure; },
    },
    occurredAt: '2026-12-15T00:00:00.000Z', createId: () => 'transaction-1',
  }), (error) => error === failure);
  assert.equal(repository.writes.length, 1);
  const [transaction] = repository.writes[0].transactions;
  assert.equal(transaction.quantity, 3);
  assert.equal(transaction.groupName, 'Lab group');
});

test('quantity import requires a complete repository port', async () => {
  await assert.rejects(
    executeQuantityImport({ rows: [], repository: {}, user }),
    { name: 'TypeError', message: /readMaterials, readGroup and write/ },
  );
});

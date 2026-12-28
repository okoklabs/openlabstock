import assert from 'node:assert/strict';
import test from 'node:test';
import { executeQuantityImport } from '../src/application/inventory/execute-quantity-import.mjs';
import { reviewQuantityImport } from '../src/application/inventory/quantity-import.mjs';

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

test('blank counts never clear existing inventory, optional blanks preserve data and explicit zeros still work', async () => {
  for (const quantity of ['', ' ', undefined, null, false]) {
    const repository = createRepository();
    const result = await executeQuantityImport({ rows: [{ name: 'Filter', quantity }], repository, user });
    assert.equal(result.ok, false);
    assert.equal(repository.writes.length, 0);
  }
  const repository = createRepository();
  const rows = [{ name: 'Filter', quantity: 0, spec: '', safetyStock: '' }];
  await executeQuantityImport({ rows, repository, user });
  assert.equal(repository.writes[0].materials[0].safetyStock, 1);
  assert.equal(repository.writes[0].materials[0].spec, '50 per box');
  assert.equal(repository.writes[0].transactions[0].quantity, 5);
  assert.equal(repository.writes[0].transactions[0].sourceType, 'inventory_adjustment');
  assert.equal(reviewQuantityImport([{ ...rows[0], safetyStock: 0 }], [material]).entries[0].safetyStock, 0);
});

test('preview reports worksheet row numbers together and stale snapshots reject the entire import', async () => {
  const review = reviewQuantityImport([{ name: 'A', unit: 'box', quantity: '', sheetRow: 4 }, { name: 'a', unit: 'box', quantity: 2, sheetRow: 8 }], []);
  assert.deepEqual(review.errors.map(issue => issue.number), [4, 8]);
  for (const expected of [null, { ...material, quantity: 6 }, { ...material, updatedAt: 'old' }, { ...material, id: 'old' }]) {
    const repository = createRepository();
    const result = await executeQuantityImport({ rows: [{ name: 'new', unit: 'box', quantity: 1 }, { name: 'Filter', quantity: 7, expected }], repository, user });
    assert.equal(result.reason, 'conflict');
    assert.equal(repository.writes.length, 0);
  }
  const batch = Array.from({ length: 500 }, (_, i) => ({ name: 'item' + i, quantity: i, unit: 'box' }));
  assert.equal(reviewQuantityImport(batch, []).entries.length, 500);
  assert.equal(reviewQuantityImport([...batch, material], []).ok, false);
});

test('new rows require units, while recounts inherit the unit and reject ambiguous counts', async () => {
  const repository = createRepository();
  const rows = [{ name: 'Filter', quantity: '２.５' }, { name: 'New', quantity: 0, unit: ' ', sheetRow: 9 }];
  const result = await executeQuantityImport({ rows, repository, user });
  assert.equal(result.ok, false);
  assert.match(result.error, /第 9 行.*单位/);
  assert.equal(repository.writes.length, 0);
  const first = reviewQuantityImport([rows[0]], [material]).entries[0];
  assert.equal(first.quantity, 2.5);
  assert.equal(first.unit, 'box');
  for (const quantity of ['0x10', '2 boxes', '1,5', '1e-900', -1, new Date(), true]) {
    assert.equal(reviewQuantityImport([{ name: 'Filter', quantity }], [material]).ok, false);
  }
});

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
    rows: [{ name: 'New material', quantity: 2, unit: 'box' }, { name: 'Filter', quantity: 3, unit: 'roll' }],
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

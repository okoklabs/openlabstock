import assert from 'node:assert/strict';
import test from 'node:test';
import { executeQuantityRegistration, executeWarehouseQuantityRegistration, planQuantityRegistration, planWarehouseQuantityRegistration } from '../src/application/inventory/quantity-registration.mjs';
import { createStockCorrection, executeQuantityCorrection, parseStockCorrection } from '../src/application/inventory/stock-correction.mjs';

const user = { id: 'member-uuid', name: 'Student' };
const group = { id: 'group-uuid', name: 'Research group' };
const now = new Date('2026-12-16T12:00:00.000Z');
const material = Object.freeze({ id: 'material-uuid', name: 'Lab filters', quantity: 0.3, unit: 'box', active: true, trackingMode: 'quantity' });

function plan(input, materials = [material]) {
  let id = 0;
  return planQuantityRegistration({ input, materials, user, group, now, createId: () => `new-id-${++id}` });
}

test('one catalog, independent balances: no borrowing from another warehouse or overwriting the catalog', () => {
  const catalog = Object.freeze({ ...material, quantity: 11 });
  const balance = Object.freeze({ warehouseId: 'A', materialId: material.id, quantity: 1 });
  const input = { type: 'out', quantity: 2, materialId: material.id };
  const args = { warehouseId: 'A', balance, material: catalog, input, user, group, now, createId: () => 'txn' };
  assert.match(planWarehouseQuantityRegistration(args).error, /当前仅 1 box/);
  const result = planWarehouseQuantityRegistration({ ...args, warehouseId: 'B', balance: { ...balance, warehouseId: 'B', quantity: 10 } });
  assert.equal(result.balance.quantity, 8);
  assert.equal(result.balance.warehouseId, 'B');
  assert.equal(result.transaction.warehouseId, 'B');
  assert.equal(result.transaction.groupId, group.id);
  assert.equal(result.transaction.materialId, material.id);
  assert.equal(result.material, undefined);
  assert.equal(balance.quantity, 1);
  assert.equal(catalog.quantity, 11);
});

test('warehouse registration requires a matching balance and preserves decimal arithmetic', () => {
  const balance = { warehouseId: 'A', materialId: material.id, quantity: 0.1 };
  const input = { type: 'in', quantity: 0.2, materialId: material.id };
  const args = { warehouseId: 'A', balance, material, input, user, group, now, createId: () => 'txn' };
  assert.equal(planWarehouseQuantityRegistration(args).balance.quantity, 0.3);
  for (const override of [
    { balance: undefined }, { balance: { ...balance, quantity: -1 } }, { balance: { ...balance, quantity: NaN } },
    { balance: { ...balance, materialId: 'other' } }, { warehouseId: 'B' }, { input: { ...input, warehouseId: 'B' } },
    { input: { ...input, materialId: '', materialName: material.name } }, { material: { ...material, active: false } },
  ]) assert.equal(planWarehouseQuantityRegistration({ ...args, ...override }).ok, false);
});

test('warehouse write port rereads the last item and never writes a failed plan', async () => {
  const writes = [];
  const repository = {
    readMaterial: async () => material,
    readGroup: async () => group,
    readBalanceForUpdate: async (warehouseId, materialId) => {
      assert.equal(warehouseId, 'A');
      assert.equal(materialId, material.id);
      return writes.at(-1)?.balance ?? { warehouseId, materialId, quantity: 1 };
    },
    writeWarehouseMovement: async movement => writes.push(movement),
  };
  const input = { type: 'out', quantity: 1, materialId: material.id };
  const args = { warehouseId: 'A', repository, user, now, createId: () => 'txn', input };
  assert.equal((await executeWarehouseQuantityRegistration({ ...args, repository: {}, input: { ...input, warehouseId: 'B' } })).ok, false);
  assert.equal((await executeWarehouseQuantityRegistration(args)).ok, true);
  assert.equal((await executeWarehouseQuantityRegistration(args)).ok, false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].balance.quantity, 0);
  assert.equal(writes[0].transaction.warehouseId, 'A');
});

test('selected material registration and correction never load the entire catalog or fall back to a name', async () => {
  let current = material;
  const reads = [];
  const writes = [];
  const repository = {
    readMaterial: async (id) => {
      reads.push(id);
      return id === current.id ? current : null;
    },
    readMaterials: () => assert.fail('unexpected catalog scan'),
    readGroup: async () => group,
    hasTransactionCorrection: async () => false,
    write: async (command) => {
      current = command.material;
      writes.push(command.transaction);
    },
  };
  const register = (materialId) => executeQuantityRegistration({
    input: { type: 'out', materialId, materialName: material.name, quantity: 0.1 },
    repository, user, now, createId: () => 'movement',
  });
  assert.equal((await register('missing')).reason, 'not_found');
  const movement = await register(material.id);
  assert.equal(current.quantity, 0.2);
  const correction = await executeQuantityCorrection({
    original: movement.transaction, readInput: () => ({ reason: 'Recounted' }), repository, user,
    now: () => now, createId: () => 'correction',
  });
  assert.equal(correction.ok, true);
  assert.equal(current.quantity, material.quantity);
  assert.deepEqual(reads, ['missing', material.id, material.id]);
  assert.deepEqual(writes.map((entry) => entry.id), ['movement', 'correction']);
});

test('registration rejects a stale unit before any ordinary or warehouse movement', async () => {
  const balance = { warehouseId: 'A', materialId: material.id, quantity: 2 };
  for (const type of ['in', 'out']) {
    const input = { type, materialId: material.id, quantity: 0.1, unit: 'piece' };
    const repository = {
      readMaterial: () => material, readGroup: () => group, readBalanceForUpdate: () => balance,
      write: () => assert.fail('unexpected write'), writeWarehouseMovement: () => assert.fail('unexpected warehouse write'),
    };
    const args = { input, repository, user, now, createId: () => assert.fail('unexpected transaction') };
    for (const result of [await executeQuantityRegistration(args),
      await executeWarehouseQuantityRegistration({ ...args, warehouseId: 'A' }),
      plan({ ...input, materialId: undefined, materialName: material.name })]) {
      assert.equal(result.reason, 'conflict');
      assert.match(result.error, /单位/);
    }
    for (const unit of [' ', null, 5]) assert.equal(plan({ ...input, unit }).reason, 'invalid');
    assert.equal(plan({ ...input, unit: undefined }).transaction.unit, 'box');
  }
});

test('registration snapshots the authoritative material, member, and group without mutating input', () => {
  const result = plan({ type: 'out', materialId: material.id, materialName: 'Old displayed name',
    unit: ' box ', quantity: 0.1, counterparty: ' Room 2 ', occurredAt: '2026-12-16T11:00:00.000Z' });
  assert.equal(result.ok, true);
  assert.equal(result.createdMaterial, false);
  assert.equal(result.material.quantity, 0.2);
  assert.equal(material.quantity, 0.3);
  const { userId, groupId, groupName, materialId, materialName, unit, counterparty, occurredAt } = result.transaction;
  assert.deepEqual({ userId, groupId, groupName, materialId, materialName, unit, counterparty, occurredAt }, {
    userId: user.id, groupId: group.id, groupName: group.name, materialId: material.id,
    materialName: material.name, unit: 'box', counterparty: 'Room 2', occurredAt: '2026-12-16T11:00:00.000Z',
  });
});

test('new stock can create a missing material only with no explicit selection', () => {
  const input = { type: 'in', materialName: 'New filters', quantity: 2 };
  const result = plan(input);
  assert.equal(result.createdMaterial, true);
  assert.equal(result.material.id, result.transaction.materialId);
  assert.equal(result.material.quantity, 2);
  assert.equal(plan({ ...input, materialId: 'missing' }).reason, 'not_found');
  assert.equal(plan({ ...input, materialName: 'lab-filters' }).reason, 'conflict');
  assert.equal(plan({ ...input, occurredAt: '2026-12-16T12:11:00Z' }).reason, 'invalid');
  assert.equal(plan({ type: 'out', materialId: material.id, quantity: 0.4 }).reason, 'conflict');
});

test('a correction preserves the original material and tracking snapshots and uses the correcting actor', () => {
  const original = Object.freeze({ ...plan({ type: 'in', materialId: material.id, quantity: 2 }).transaction,
    inventoryUnitId: 'unit-uuid', inventoryUnitLabel: 'Batch A', statusId: 'available', positionCode: 'A1' });
  assert.equal(parseStockCorrection(original, { quantity: 2.0000001, reason: 'Recounted' }).ok, false);
  assert.equal(parseStockCorrection(original, { reason: ' ' }).ok, false);
  const input = parseStockCorrection(original, { reason: ' Recounted ' });
  const correction = createStockCorrection({ id: 'correction-id', original, input,
    user: { id: 'owner-uuid', name: 'Owner' }, groupId: '', groupName: '', occurredAt: now.toISOString() });
  assert.equal(correction.userId, 'owner-uuid');
  assert.equal(correction.groupId, '');
  assert.equal(correction.correctionOfId, original.id);
  assert.equal(correction.type, 'out');
  for (const field of ['quantity', 'materialId', 'materialName', 'unit', 'inventoryUnitId', 'inventoryUnitLabel', 'statusId', 'positionCode']) {
    assert.equal(correction[field], original[field]);
  }
  assert.match(correction.note, /Recounted$/);
  assert.equal(original.type, 'in');
});

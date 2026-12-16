import assert from 'node:assert/strict';
import test from 'node:test';
import { executeQuantityRegistration, planQuantityRegistration } from '../src/application/inventory/quantity-registration.mjs';
import { createStockCorrection, executeQuantityCorrection, parseStockCorrection } from '../src/application/inventory/stock-correction.mjs';

const user = { id: 'member-uuid', name: 'Student' };
const group = { id: 'group-uuid', name: 'Research group' };
const now = new Date('2026-12-16T12:00:00.000Z');
const material = Object.freeze({ id: 'material-uuid', name: 'Lab filters', quantity: 0.3, unit: 'box', active: true, trackingMode: 'quantity' });

function plan(input, materials = [material]) {
  let id = 0;
  return planQuantityRegistration({ input, materials, user, group, now, createId: () => `new-id-${++id}` });
}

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

test('registration snapshots the authoritative material, member, and group without mutating input', () => {
  const result = plan({ type: 'out', materialId: material.id, materialName: 'Old displayed name',
    unit: 'wrong', quantity: 0.1, counterparty: ' Room 2 ', occurredAt: '2026-12-16T11:00:00.000Z' });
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

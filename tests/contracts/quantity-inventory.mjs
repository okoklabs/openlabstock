import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executeQuantityImport } from '../../packages/core/src/application/inventory/execute-quantity-import.mjs';
import { executeQuantityRegistration } from '../../packages/core/src/application/inventory/quantity-registration.mjs';
import { executeQuantityCorrection } from '../../packages/core/src/application/inventory/stock-correction.mjs';

const now = new Date('2026-01-01T00:00:00Z');

function register({ run, actor }, input, user = actor) {
  return run((repository) => executeQuantityRegistration({ input, repository, user, now, createId: randomUUID }));
}

function correct({ run, actor }, id, user = actor) {
  return run(async (repository) => executeQuantityCorrection({
    original: await repository.readTransaction(id), readInput: () => ({ reason: '核对实物' }), repository, user,
    now: () => now, createId: randomUUID,
  }));
}

export function quantityInventoryContract(test, openFixture) {
  test('quantity contract: two simultaneous withdrawals of the last item produce one receipt', async (t) => {
    const lab = await openFixture(t);
    const { material } = await register(lab, { type: 'in', materialName: '最后一件', quantity: 1 });
    const results = await Promise.all([lab.actor, lab.other].map((user) =>
      register(lab, { type: 'out', materialId: material.id, quantity: 1 }, user)));
    assert.deepEqual(results.map((result) => result.ok ? 'ok' : result.reason).sort(), ['conflict', 'ok']);
    const winner = results.findIndex((result) => result.ok);
    const receipt = await lab.read.transaction(results[winner].transaction.id);
    assert.equal(receipt.userId, [lab.actor, lab.other][winner].id);
    assert.equal(receipt.type, 'out');
    assert.equal(receipt.quantity, 1);
    assert.equal(await lab.read.balance(material.id), 0);
    assert.equal(await lab.read.transactionCount(), 2);
  });

  test('quantity contract: concurrent corrections of one withdrawal restore stock exactly once', async (t) => {
    const lab = await openFixture(t);
    const { material } = await register(lab, { type: 'in', materialName: '并发冲销', quantity: 3 });
    const { transaction } = await register(lab, { type: 'out', materialId: material.id, quantity: 1 });
    const original = await lab.read.transaction(transaction.id);
    const results = await Promise.all([correct(lab, transaction.id), correct(lab, transaction.id, lab.other)]);
    assert.deepEqual(results.map((result) => result.ok ? 'ok' : result.reason).sort(), ['conflict', 'ok']);
    const receipt = await lab.read.transaction(results.find((result) => result.ok).transaction.id);
    assert.equal(receipt.correctionOfId, transaction.id);
    assert.equal(receipt.quantity, 1);
    assert.equal(receipt.type, 'in');
    assert.deepEqual(await lab.read.transaction(transaction.id), original);
    assert.equal(await lab.read.balance(material.id), 3);
    assert.equal(await lab.read.transactionCount(), 3);
  });

  test('quantity contract: separate labs can keep the same material name with independent ledgers', async (t) => {
    const first = await openFixture(t);
    const second = await openFixture(t);
    const materialName = '同名耗材';
    const [a, b] = await Promise.all([
      register(first, { type: 'in', materialName, quantity: 3 }),
      register(second, { type: 'in', materialName, quantity: 6 }),
    ]);
    assert.notEqual(a.material.id, b.material.id);
    await Promise.all([register(first, { type: 'out', materialId: a.material.id, quantity: 1 }),
      register(second, { type: 'out', materialId: b.material.id, quantity: 3 })]);
    assert.equal(await first.read.balance(a.material.id), 2);
    assert.equal(await second.read.balance(b.material.id), 3);
    assert.equal(await first.read.transactionCount(), 2);
    assert.equal(await second.read.transactionCount(), 2);
  });

  test('quantity contract: UUID, decimal balance, original snapshots and correction permissions', async (t) => {
    const lab = await openFixture(t);
    const { actor, other, read } = lab;
    const first = await register(lab, { type: 'in', materialName: '甲耗材', quantity: 1 });
    const second = await register(lab, { type: 'in', materialName: '乙耗材', quantity: 0.3 });
    const materialId = second.material.id;
    assert.equal((await register(lab, { type: 'out', materialId: randomUUID(), materialName: '甲耗材', quantity: 1 })).reason, 'not_found');
    const movement = await register(lab, { type: 'out', materialId, materialName: '甲耗材', quantity: 0.2 });
    assert.equal(movement.transaction.materialId, materialId);
    assert.equal(movement.material.quantity, 0.1);
    const id = movement.transaction.id;
    const original = await read.transaction(id);
    assert.equal(original.groupId, actor.groupId);
    assert.ok(original.groupName);
    assert.equal(original.sourceType, 'manual');

    assert.equal((await correct(lab, id, { ...other, role: 'inventory' })).reason, 'forbidden');
    const result = await correct(lab, id, other);
    assert.equal(result.ok, true);
    assert.equal(result.transaction.correctionOfId, id);
    assert.equal(result.transaction.groupId, other.groupId);
    assert.notEqual(result.transaction.groupName, original.groupName);
    assert.equal((await correct(lab, id, other)).reason, 'conflict');
    assert.equal((await correct(lab, result.transaction.id, other)).reason, 'conflict');
    assert.deepEqual(await read.transaction(id), original);
    assert.equal(await read.balance(materialId), 0.3);
    assert.equal(await read.balance(first.material.id), 1);
    assert.equal(await read.transactionCount(), 4);
  });

  test('quantity contract: a rejected ledger insert rolls back the balance and permits a retry', async (t) => {
    const { actor, run, read, duplicateLedgerError } = await openFixture(t);
    const receipt = await run((repository) => executeQuantityRegistration({
      input: { type: 'in', materialName: '回滚测试耗材', quantity: 2 }, repository, user: actor, now, createId: randomUUID,
    }));
    const materialId = receipt.material.id;
    const id = receipt.transaction.id;
    const original = await read.transaction(id);
    const correct = (createId) => run(async (repository) => executeQuantityCorrection({
      original: await repository.readTransaction(id), readInput: () => ({ quantity: 1, reason: '核对实物' }),
      repository, user: actor, now: () => now, createId,
    }));

    await assert.rejects(correct(() => id), duplicateLedgerError);
    assert.equal(await read.balance(materialId), 2);
    assert.equal(await read.transactionCount(), 1);
    assert.deepEqual(await read.transaction(id), original);
    const result = await correct(randomUUID);
    assert.equal(await read.balance(materialId), 1);
    assert.equal((await read.transaction(result.transaction.id)).correctionOfId, id);
    assert.equal(await read.transactionCount(), 2);
  });

  test('quantity contract: import uses target balance and appends an adjustment', async (t) => {
    const { actor, run, read } = await openFixture(t);
    const receipt = await run((repository) => executeQuantityRegistration({
      input: { type: 'in', materialName: '导入测试耗材', quantity: 0.3, unit: '升' }, repository, user: actor, now, createId: randomUUID,
    }));
    const adjustmentId = randomUUID();
    const result = await run((repository) => executeQuantityImport({
      rows: [{ name: receipt.material.name, quantity: 0.1, unit: '升' }], repository, user: actor,
      occurredAt: now.toISOString(), createId: () => adjustmentId,
    }));
    assert.deepEqual(result, { ok: true, imported: 1, adjustments: 1 });
    const adjustment = await read.transaction(adjustmentId);
    assert.equal(adjustment.sourceType, 'inventory_adjustment');
    assert.equal(adjustment.type, 'out');
    assert.equal(adjustment.quantity, 0.2);
    assert.equal(adjustment.groupId, actor.groupId);
    assert.equal(await read.balance(receipt.material.id), 0.1);
    assert.equal(await read.transactionCount(), 2);
  });
}

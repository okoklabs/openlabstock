import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const receivePath = '/api/warehouse-sync/receive';
const baselinePath = '/api/warehouse-sync/baseline';

function upload(fixture, content) {
  const { warehouseId, deviceId } = fixture.pairing;
  return { warehouseId, deviceId, operationId: randomUUID(), memberId: fixture.member.id,
    groupId: fixture.member.groupId, occurredAt: new Date().toISOString(), ...content };
}

function send(fixture, body, token) {
  const path = body.review ? '/api/warehouse-sync/resolve' : receivePath;
  return fixture.deviceRequest(path, { method: 'POST', body, token });
}

function baseline(fixture, afterOperation = '', token) {
  const { warehouseId, deviceId } = fixture.pairing;
  const query = new URLSearchParams({ warehouseId, deviceId, afterOperation });
  return fixture.deviceRequest(`${baselinePath}?${query}`, { token });
}

function withdrawal(materialId, quantity = 1) {
  return { kind: 'quantity', id: materialId, input: { type: 'out', quantity, counterparty: '合同登记' } };
}

export function warehouseReceiverContract(test, openFixture) {
  test('warehouse receiver contract: concurrent retries return the same durable receipt', async (t) => {
    const warehouse = await openFixture(t);
    const id = await warehouse.seedMaterial(2);
    const operation = upload(warehouse, { registration: withdrawal(id) });
    const before = await warehouse.readLedger(id);
    const [first, second] = await Promise.all([send(warehouse, operation), send(warehouse, operation)]);
    assert.equal(first.status, 200);
    assert.equal(first.body.state, 'applied');
    assert.deepEqual(second, first);
    const after = await warehouse.readLedger(id);
    assert.equal(after.length, before.length + 1);
    assert.equal(after.find(({ id }) => id === first.body.recordIds[0])?.userId, warehouse.member.id);
    assert.equal(await warehouse.readBalance(id), 1);
    assert.equal((await send(warehouse, { ...operation, registration: withdrawal(id, 2) })).status, 409);
    assert.deepEqual(await warehouse.readLedger(id), after);
    const synced = await baseline(warehouse, operation.operationId);
    assert.equal(synced.status, 200);
    assert.equal(synced.body.afterOperation, operation.operationId);
    assert.equal(synced.body.baseline.inventory.materials.find((item) => item.id === id)?.quantity, 1);
  });

  test('warehouse receiver contract: an online withdrawal and a delayed upload cannot both take the last item', async (t) => {
    const warehouse = await openFixture(t);
    const id = await warehouse.seedMaterial(1);
    const before = await warehouse.readLedger(id);
    const operation = upload(warehouse, { registration: withdrawal(id) });
    const [online, delayed] = await Promise.all([warehouse.moveStock(id, 'out', 1), send(warehouse, operation)]);
    assert.equal(delayed.status, 200);
    if (online.status === 201) assert.equal(delayed.body.state, 'conflict');
    else {
      assert.ok([400, 409].includes(online.status), `Unexpected online withdrawal status: ${online.status}`);
      assert.equal(delayed.body.state, 'applied');
    }
    assert.equal(await warehouse.readBalance(id), 0);
    assert.equal((await warehouse.readLedger(id)).length, before.length + 1);
  });

  test('warehouse receiver contract: a failed batch rolls back, then an explicit retry posts it once', async (t) => {
    const warehouse = await openFixture(t);
    const first = await warehouse.seedMaterial(2);
    const second = await warehouse.seedMaterial(1);
    assert.equal((await warehouse.moveStock(second, 'out', 1)).status, 201);
    const before = await warehouse.readLedger(first);
    const operation = upload(warehouse, { batch: { requestId: randomUUID(), type: 'out', counterparty: '合同登记',
      lines: [first, second].map((id) => ({ kind: 'material', id, quantity: 1 })) } });
    const result = await send(warehouse, operation);
    assert.equal(result.status, 200);
    assert.equal(result.body.state, 'conflict');
    assert.deepEqual(await warehouse.readLedger(first), before);
    assert.equal(await warehouse.readBalance(first), 2);
    assert.equal(await warehouse.readBalance(second), 0);
    assert.equal((await baseline(warehouse, operation.operationId)).status, 409);
    assert.equal((await warehouse.moveStock(second, 'in', 1)).status, 201);
    assert.deepEqual(await send(warehouse, operation), result);
    const retry = { ...operation, attempt: 1 };
    const applied = await send(warehouse, retry);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.state, 'applied');
    assert.equal(applied.body.transactionIds.length, 2);
    assert.deepEqual(await send(warehouse, retry), applied);
    assert.equal(await warehouse.readBalance(first), 1);
    assert.equal(await warehouse.readBalance(second), 0);
    assert.equal((await warehouse.readLedger(first)).length, before.length + 1);
    assert.equal((await baseline(warehouse, operation.operationId)).status, 200);
  });

  test('warehouse receiver contract: competing reviews commit only the winning decision', async (t) => {
    const warehouse = await openFixture(t);
    const id = await warehouse.seedMaterial(1);
    const before = await warehouse.readLedger(id);
    const operation = upload(warehouse, { registration: withdrawal(id, 2) });
    assert.equal((await send(warehouse, operation)).body.state, 'conflict');
    const decisions = [{ action: 'reduce', quantity: 0.5 }, { action: 'void' }].map((decision) => ({
      ...operation, attempt: 1, review: { ...decision, note: '现场核对', reviewerId: randomUUID(),
        reviewerName: '登记机管理员', reviewedAt: new Date().toISOString() },
    }));
    const results = await Promise.all(decisions.map((body) => send(warehouse, body)));
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
    const winner = results.findIndex(({ status }) => status === 200);
    assert.equal(results[winner].body.state, 'applied');
    assert.deepEqual(results[winner].body.review, decisions[winner].review);
    assert.deepEqual(await send(warehouse, decisions[winner]), results[winner]);
    assert.equal((await send(warehouse, decisions[1 - winner])).status, 409);
    const reduced = decisions[winner].review.action === 'reduce';
    assert.equal(await warehouse.readBalance(id), reduced ? 0.5 : 1);
    assert.equal((await warehouse.readLedger(id)).length, before.length + Number(reduced));
  });

  test('warehouse receiver contract: a reduced withdrawal and a void are recorded once after review', async (t) => {
    const warehouse = await openFixture(t);
    const id = await warehouse.seedMaterial(1);
    const before = await warehouse.readLedger(id);
    const operation = upload(warehouse, { registration: withdrawal(id, 2) });
    const review = { action: 'reduce', quantity: 0.75, note: '现场核对', reviewerId: randomUUID(),
      reviewerName: '登记机管理员', reviewedAt: new Date().toISOString() };
    const reduced = { ...operation, attempt: 1, review };
    const invalidQuantity = 1e-20;
    assert.equal((await send(warehouse, reduced)).status, 409);
    assert.equal((await send(warehouse, operation)).body.state, 'conflict');
    assert.equal((await send(warehouse, { ...reduced, review: { ...review, quantity: invalidQuantity } })).status, 400);
    assert.equal((await send(warehouse, { ...reduced, attempt: 2 })).status, 409);
    const applied = await send(warehouse, reduced);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.state, 'applied');
    assert.deepEqual(applied.body.review, review);
    assert.deepEqual(await send(warehouse, reduced), applied);
    assert.equal((await send(warehouse, { ...reduced, review: { ...review, quantity: 0.5 } })).status, 409);
    assert.equal(await warehouse.readBalance(id), 0.25);
    assert.equal((await warehouse.readLedger(id)).length, before.length + 1);

    const notTaken = upload(warehouse, { registration: withdrawal(id) });
    assert.equal((await send(warehouse, notTaken)).body.state, 'conflict');
    const { quantity: _, ...reviewMetadata } = review;
    const voided = await send(warehouse, { ...notTaken, attempt: 1, review: { ...reviewMetadata, action: 'void' } });
    assert.equal(voided.status, 200);
    assert.equal(voided.body.state, 'applied');
    assert.deepEqual(voided.body.recordIds, []);
    assert.equal((await baseline(warehouse, notTaken.operationId)).status, 200);
    assert.equal(await warehouse.readBalance(id), 0.25);
    assert.equal((await warehouse.readLedger(id)).length, before.length + 1);
  });

  test('warehouse receiver contract: a stale member group cannot post under the wrong group', async (t) => {
    const warehouse = await openFixture(t);
    const id = await warehouse.seedMaterial(2);
    const before = await warehouse.readLedger(id);
    const valid = upload(warehouse, { registration: withdrawal(id) });
    const stale = { ...valid, operationId: randomUUID(), groupId: randomUUID() };
    const blocked = await send(warehouse, stale);
    assert.equal(blocked.status, 200);
    assert.equal(blocked.body.state, 'conflict');
    assert.match(blocked.body.reason, /成员|课题组/u);
    assert.deepEqual(await send(warehouse, stale), blocked);
    assert.equal((await send(warehouse, { ...stale, groupId: valid.groupId })).status, 409);
    assert.equal(await warehouse.readBalance(id), 2);
    assert.deepEqual(await warehouse.readLedger(id), before);
    const applied = await send(warehouse, valid);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.state, 'applied');
    assert.equal(await warehouse.readBalance(id), 1);
    assert.equal((await warehouse.readLedger(id)).length, before.length + 1);
  });

  test('warehouse receiver contract: credentials, receipts, member directories and stock stay within the assigned warehouse', async (t) => {
    const first = await openFixture(t);
    const second = await openFixture(t);
    const id = await first.seedMaterial(2);
    const otherId = await second.seedMaterial(3);
    const operation = upload(first, { registration: withdrawal(id) });
    assert.ok([401, 403].includes((await send(first, operation, second.pairing.token)).status));
    assert.ok([401, 403].includes((await baseline(first, '', second.pairing.token)).status));
    const foreign = upload(second, { registration: withdrawal(id) });
    const blocked = await send(second, foreign);
    assert.equal(blocked.status, 200);
    assert.equal(blocked.body.state, 'conflict');
    assert.deepEqual(blocked.body.balances, []);
    assert.equal(await first.readBalance(id), 2);
    assert.equal((await send(first, operation)).body.state, 'applied');
    assert.equal((await baseline(second, operation.operationId)).status, 409);

    // The operation ID alone does not identify a receipt. Both devices can
    // submit that ID for their own warehouse without seeing or replaying the other result.
    const secondOperation = upload(second, { operationId: operation.operationId, registration: withdrawal(otherId) });
    const secondReceipt = await send(second, secondOperation);
    assert.equal(secondReceipt.status, 200);
    assert.equal(secondReceipt.body.state, 'applied');
    assert.deepEqual(await send(second, secondOperation), secondReceipt);

    for (const [own, other, materialId, foreignMaterialId, quantity] of [
      [first, second, id, otherId, 1],
      [second, first, otherId, id, 2],
    ]) {
      const result = await baseline(own, operation.operationId);
      assert.equal(result.status, 200);
      assert.equal(result.body.afterOperation, operation.operationId);
      const { members, groups, inventory } = result.body.baseline;
      assert.equal(members.find((row) => row.id === own.member.id)?.group_id, own.member.groupId);
      assert.equal(members.some((row) => row.id === other.member.id), false);
      assert.equal(groups.some((row) => row.id === own.member.groupId), true);
      assert.equal(groups.some((row) => row.id === other.member.groupId), false);
      assert.ok(members.every((row) => Object.keys(row).sort().join(',') === 'active,group_id,id,name'),
        'routine sync sends member identity for warehouse registration, not account or credential fields');
      assert.equal(inventory.materials.some((item) => item.id === foreignMaterialId), false);
      assert.equal(inventory.materials.find((item) => item.id === materialId)?.quantity, quantity);
    }
    assert.equal(await first.readBalance(id), 1);
    assert.equal(await second.readBalance(otherId), 2);
  });
}

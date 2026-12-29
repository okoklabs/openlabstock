import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isRegularBaseline, restoreBaseline } from '../../packages/contracts/src/warehouse/baseline.mjs';
import { withTerminal } from './warehouse-terminal.mjs';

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

function baseline(fixture, afterOperation = '', token, options = {}) {
  const { warehouseId, deviceId } = fixture.pairing;
  const query = new URLSearchParams({ ...options, warehouseId, deviceId, afterOperation });
  return fixture.deviceRequest(`${baselinePath}?${query}`, { token });
}

function withdrawal(materialId, quantity = 1) {
  return { kind: 'quantity', id: materialId, input: { type: 'out', quantity, counterparty: '合同登记' } };
}

export function warehouseReceiverContract(test, openFixture) {
  test('warehouse receiver contract: members own their fixed code and can revoke or replace it after printing', { timeout: 60000 }, async t => {
    const warehouse = await openFixture(t);
    const self = async (action, revision, status = 200) => {
      const currentPassword = ['replace', 'revoke'].includes(action) ? warehouse.memberPassword : undefined;
      const response = await warehouse.myBadge({ action, revision, currentPassword });
      assert.equal(response.status, status);
      return response.body;
    };
    assert.equal((await warehouse.myBadge({ action: 'view', userId: randomUUID() })).status, 400);
    assert.equal((await self('status')).badgeStatus, 'ready');
    const [a, b] = await Promise.all([self('view'), self('view')]);
    assert.match(a.code, /^OLS2[A-F0-9]{32}$/);
    assert.deepEqual(a, b);
    for (const action of ['replace', 'revoke']) {
      for (const currentPassword of [undefined, 'wrong-password']) {
        const denied = await warehouse.myBadge({ action, revision: a.revision, currentPassword });
        assert.equal(denied.status, 400);
        assert.deepEqual(await self('view'), a);
      }
    }
    const projection = await baseline(warehouse, '', undefined, { memberBadges: '1' });
    assert.ok(!JSON.stringify(projection).includes(a.code));
    assert.ok(!JSON.stringify(projection).includes(a.revision));
    assert.deepEqual(Object.values(projection.body.memberBadges), [warehouse.member.id]);
    assert.equal((await baseline(warehouse)).body.memberBadges, undefined);
    await withTerminal(warehouse, async ({ request, status, until, link, restart }) => {
      const scan = (code, expected = 200) => request('/api/warehouse/identify', { code }, '', expected);
      await until('initial digest sync', async () => (await status()).connection === 'online');
      const first = await scan(a.code);
      link.offline = true;
      await restart();
      assert.equal((await scan(a.code)).name, first.name);
      const dead = await self('revoke', a.revision);
      assert.equal(dead.badgeStatus, 'revoked');
      assert.equal((await self('view')).code, undefined);
      await self('replace', a.revision, 409);
      assert.equal((await scan(a.code)).name, first.name);
      link.offline = false;
      await request('/api/warehouse-sync/settings', { action: 'test' });
      await until('reconnect after revocation', async () => (await status()).connection === 'online');
      await scan(a.code, 401);
      const next = await self('replace', dead.revision);
      assert.notEqual(next.code, a.code);
      assert.equal((await self('view')).code, next.code);
      const last = await self('replace', next.revision);
      assert.notEqual(last.code, next.code);
      await request('/api/warehouse-sync/settings', { action: 'test' });
      await until('new code sync', async () => (await status()).connection === 'online');
      await scan(a.code, 401);
      await scan(next.code, 401);
      assert.equal((await scan(last.code)).name, first.name);
    });
  });

  test('warehouse receiver contract: paired SQLite terminal resumes a lost receipt behind a conflict after restart', { timeout: 60000 }, async t => {
    const warehouse = await openFixture(t);
    const blocked = await warehouse.seedMaterial(1);
    const free = await warehouse.seedMaterial(3);
    const before = await warehouse.readLedger(free);
    await withTerminal(warehouse, async ({ request, link, status, until, restart }) => {
      const bootstrap = () => request('/api/bootstrap');
      const member = async () => (await bootstrap()).members.find(row => row.id === warehouse.member.id);
      const stock = async id => (await bootstrap()).materials.find(row => row.id === id)?.quantity;
      const user = await member();
      assert.equal(user.role, 'member');
      assert.equal(user.groupId, warehouse.member.groupId);
      const password = warehouse.memberPassword;
      const { deviceId, warehouseId } = warehouse.pairing;
      const authenticate = (fields = {}, token) => warehouse.deviceRequest('/api/warehouse-sync/member-login', {
        method: 'POST', body: { deviceId, warehouseId, username: user.username, password, ...fields }, token,
      });
      assert.equal((await authenticate({}, '00'.repeat(32))).status, 403);
      assert.equal((await authenticate({ password: randomUUID() })).status, 401);
      const identity = await authenticate();
      assert.equal(identity.status, 200);
      assert.equal(identity.body.memberId, user.id);
      assert.deepEqual(Object.keys(identity.body).sort(), ['deviceId', 'memberId', 'stamp', 'username', 'version', 'warehouseId']);
      const access = await baseline(warehouse, '', undefined, { memberAccess: '1' });
      assert.equal(access.body.memberAccess[user.id], identity.body.stamp);
      await request('/api/users/' + user.id + '/reset-password', { newPassword: randomUUID() }, undefined, 403);
      const session = await request('/api/login', { username: user.username, password }, '');
      link.offline = true;
      for (const materialId of [blocked, free]) {
        await request('/api/transactions', { type: 'out', materialId, quantity: 1, counterparty: '离线登记' }, session, 201);
      }
      assert.equal((await status()).pending, 2);
      assert.equal(await stock(free), 2);
      assert.equal(await warehouse.readBalance(free), 3);
      assert.equal((await warehouse.moveStock(blocked, 'out', 1)).status, 201);
      const blockedLedger = await warehouse.readLedger(blocked);
      // The unrelated item commits, but the terminal never receives its receipt.
      link.dropNextApplied = true;
      link.offline = false;
      await until('receiver committed before disconnect', () => !link.dropNextApplied);
      assert.deepEqual(link.receipts.map(row => row.state), ['conflict', 'applied']);
      assert.equal(await warehouse.readBalance(free), 2);
      assert.equal((await status()).pending, 1);
      await warehouse.updateMember({ active: false });
      assert.equal((await warehouse.moveStock(blocked, 'in', 2)).status, 201);
      await restart();
      assert.equal((await status()).pending, 1);
      assert.equal((await status()).blocked.operationId, link.receipts[0].operationId);
      link.offline = false;
      await until('same committed receipt replayed', async () => (await status()).applied === 1);
      assert.equal(link.receipts.length, 3);
      assert.deepEqual(link.receipts[2], link.receipts[1]);
      const ledger = await warehouse.readLedger(free);
      assert.equal(ledger.length, before.length + 1);
      assert.equal(ledger.find(row => row.id === link.receipts[1].recordIds[0])?.userId, user.id);
      assert.equal(await warehouse.readBalance(free), 2);
      await until('disabled member while stock is held', async () => (await member())?.active === false);
      assert.equal(await stock(blocked), 0);
      assert.equal(await warehouse.readBalance(blocked), 2);
      const { operationId, attempt } = (await status()).blocked;
      await request('/api/warehouse/sync-retry', { operationId, attempt, action: 'void', note: '实物未发出' });
      await until('reconciled inventory after review', async () => (await status()).voided === 1 && await stock(blocked) === 2);
      assert.equal((await warehouse.readLedger(blocked)).length, blockedLedger.length + 1);
      assert.equal(await stock(free), 2);
      const final = await status();
      assert.deepEqual([final.pending, final.conflict, final.applied, final.voided], [0, 0, 1, 1]);
    });
  });

  test('warehouse receiver contract: directory follows renames, deactivation and reactivation without changing the ledger', async t => {
    const warehouse = await openFixture(t);
    const id = await warehouse.seedMaterial(2);
    const before = await warehouse.readLedger(id);
    let current, revision;
    async function refresh() {
      const options = { accounts: '1' };
      if (revision) Object.assign(options, { revision, delta: '1', sparseMembers: '1' });
      const { status, body } = await baseline(warehouse, '', undefined, options);
      assert.equal(status, 200);
      assert.ok(body.revision && body.revision !== revision);
      if (body.delta) {
        assert.equal(body.delta.baseRevision, revision);
        current = restoreBaseline(current, body.delta.changes);
      } else current = body.baseline;
      assert.ok(isRegularBaseline(current));
      revision = body.revision;
      const members = current.members.filter(row => row.id === warehouse.member.id);
      assert.equal(members.length, 1);
      assert.equal(members[0].group_id, warehouse.member.groupId);
      return members[0];
    }
    assert.equal((await refresh()).active, 1);
    const name = '目录联验成员';
    await warehouse.updateMember({ name });
    assert.equal((await refresh()).name, name);
    await warehouse.updateMember({ active: false });
    assert.equal((await refresh()).active, 0);
    const refused = await send(warehouse, upload(warehouse, { registration: withdrawal(id) }));
    assert.equal(refused.body.state, 'conflict');
    await warehouse.updateMember({ active: true });
    const active = await refresh();
    assert.equal(active.active, 1);
    assert.equal(active.name, name);
    assert.equal(await warehouse.readBalance(id), 2);
    assert.deepEqual(await warehouse.readLedger(id), before);
  });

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

  test('warehouse receiver contract: a stale unit pauses workbench and batch uploads without writes', async t => {
    const warehouse = await openFixture(t);
    const first = await warehouse.seedMaterial(2);
    const second = await warehouse.seedMaterial(2);
    const before = await warehouse.readLedger(first);
    const registration = withdrawal(first);
    registration.input.unit = 'wrong-unit';
    const stale = upload(warehouse, { registration });
    const response = await send(warehouse, stale);
    assert.equal(response.status, 200);
    assert.equal(response.body.state, 'conflict');
    assert.deepEqual(await send(warehouse, stale), response);
    const batch = upload(warehouse, { batch: { requestId: randomUUID(), type: 'in', counterparty: '合同登记',
      lines: [{ kind: 'material', id: first, quantity: 1 }, { kind: 'material', id: second, quantity: 1, unit: 'wrong-unit' }] } });
    assert.equal((await send(warehouse, batch)).body.state, 'conflict');
    assert.deepEqual(await warehouse.readLedger(first), before);
    assert.equal(await warehouse.readBalance(first), 2);
    assert.equal(await warehouse.readBalance(second), 2);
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

  test('warehouse receiver contract: mixed destinations survive replay and cannot be reassigned', async t => {
    const warehouse = await openFixture(t);
    const first = await warehouse.seedMaterial(3);
    const second = await warehouse.seedMaterial(4);
    const setup = await baseline(warehouse, '', undefined, { initialize: '1' });
    assert.equal(setup.body.mixedBatchSync, true);
    const current = await baseline(warehouse, '');
    const unchanged = await baseline(warehouse, '', undefined, { revision: current.body.revision });
    assert.equal(unchanged.body.baseline, null);
    assert.equal(unchanged.body.mixedBatchSync, true);
    const lines = [
      { kind: 'material', id: first, quantity: 1, counterparty: 'A302' },
      { kind: 'material', id: second, quantity: 2, counterparty: 'B305' },
    ];
    const batch = { requestId: randomUUID(), type: 'out', counterparty: null, lines };
    const operation = upload(warehouse, { batch });
    const receipt = await send(warehouse, operation);
    assert.equal(receipt.status, 200);
    assert.equal(receipt.body.state, 'applied');
    assert.equal(receipt.body.transactionIds.length, 2);
    assert.deepEqual(await send(warehouse, operation), receipt);
    const changed = { ...batch, lines: [lines[0], { ...lines[1], counterparty: 'C407' }] };
    assert.equal((await send(warehouse, { ...operation, batch: changed })).status, 409);
    for (const [index, line] of lines.entries()) {
      const records = await warehouse.readLedger(line.id);
      const record = records.find(row => row.id === receipt.body.transactionIds[index]);
      assert.equal(record?.counterparty, line.counterparty);
      assert.equal(record.userId, warehouse.member.id);
      assert.equal(await warehouse.readBalance(line.id), 2);
    }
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
      // Verify both the setup directory and the optional username projection.
      for (const options of [{ initialize: '1' }, { accounts: '1', revision: result.body.revision, delta: '1', sparseMembers: '1' }]) {
        const scoped = await baseline(own, options.initialize ? '' : operation.operationId, undefined, options);
        assert.equal(scoped.status, 200);
        let snapshot = scoped.body.baseline;
        if (scoped.body.delta) {
          assert.equal(scoped.body.delta.baseRevision, options.revision);
          snapshot = restoreBaseline(result.body.baseline, scoped.body.delta.changes);
        } else if (snapshot === null && !options.initialize) {
          assert.equal(scoped.body.revision, options.revision);
          snapshot = result.body.baseline;
        }
        assert.ok(isRegularBaseline(snapshot));
        assert.equal(snapshot.members.some(row => row.id === other.member.id), false);
        assert.equal(snapshot.groups.some(row => row.id === other.member.groupId), false);
        assert.equal(snapshot.inventory.materials.some(row => row.id === foreignMaterialId), false);
        const member = snapshot.members.find(row => row.id === own.member.id);
        assert.equal(member?.group_id, own.member.groupId);
        if (options.initialize) assert.ok(member.username);
      }
    }
    assert.equal(await first.readBalance(id), 1);
    assert.equal(await second.readBalance(otherId), 2);
  });
}

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withTerminal } from './warehouse-terminal.mjs';

// Each receiver provides two warehouses holding 1 and 10 of one item.
// Only terminal actions use local login; the receiver supplies its own identities.
export function warehouseBalanceContract(test, openFixture) {
  async function setup(t) {
    const fixture = await openFixture(t);
    const { member, item, a, b } = fixture;
    assert.notEqual(a, b);
    assert.deepEqual(await fixture.balances(), { total: 11, transactions: 0, byWarehouse: { [a]: 1, [b]: 10 } });
    const stock = async desk => (await desk.request('/api/bootstrap')).materials.find(m => m.id === item).quantity;
    const login = desk => desk.request('/api/login', { username: member.username, password: fixture.memberPassword }, '');
    const withdraw = async (desk, quantity) => {
      const session = await login(desk);
      await desk.request('/api/transactions', { type: 'out', materialId: item, quantity, counterparty: 'Lab' }, session, 201);
      assert.equal((await desk.status()).pending, 1);
    };
    return { ...fixture, stock, withdraw, login };
  }

  test('分仓争用：调拨与网页出库不能同时扣走最后一件，成功方重试不重复扣减', async t => {
    const { a, b, transfer, onlineWithdrawal, balances } = await setup(t);
    const transferId = randomUUID();
    const withdrawalId = randomUUID();
    const move = () => transfer(a, b, 1, transferId);
    const take = () => onlineWithdrawal(a, withdrawalId);
    const statuses = await Promise.all([move(), take()]);
    assert.deepEqual([...statuses].sort(), [201, 409]);
    const moved = statuses[0] === 201;
    const expected = moved
      ? { total: 11, transactions: 0, byWarehouse: { [a]: 0, [b]: 11 } }
      : { total: 10, transactions: 1, byWarehouse: { [a]: 0, [b]: 10 } };
    assert.deepEqual(await balances(), expected);
    assert.equal(await (moved ? move() : take()), 200);
    assert.deepEqual(await balances(), expected);
  });

  test('同仓最后一件：网页已出库，离线重复领用作废后不回增余额，也不借用其他仓库存', { timeout: 60000 }, async t => {
    const { a, b, site, stock, withdraw, login, onlineWithdrawal, balances } = await setup(t);
    await withTerminal(await site(a), async desk => {
      await login(desk);
      desk.link.offline = true;
      await withdraw(desk, 1);
      const id = randomUUID();
      const online = () => onlineWithdrawal(a, id);
      assert.equal(await online(), 201);
      desk.link.offline = false;
      const conflict = await desk.until('offline duplicate needs review', async () => (await desk.status()).blocked);
      assert.equal(await stock(desk), 0);
      await desk.request('/api/warehouse/sync-retry', {
        operationId: conflict.operationId, attempt: conflict.attempt, action: 'void', note: '已核实为网页重复登记',
      });
      await desk.until('void reconciled', async () => (await desk.status()).voided === 1 && await stock(desk) === 0);
      await desk.restart();
      assert.equal((await desk.status()).pending, 0);
      assert.equal(await stock(desk), 0);
      assert.equal(await online(), 200);
      assert.deepEqual(await balances(), { total: 10, transactions: 1, byWarehouse: { [a]: 0, [b]: 10 } });
    });
  });

  test('分仓联验：双机断网领用与调拨冲突，重启后复核原单并恢复两仓余额', { timeout: 75000 }, async t => {
    const { a, b, site, stock, transfer, withdraw, login, balances } = await setup(t);
    const firstSite = await site(a);
    const secondSite = await site(b);
    await withTerminal(firstSite, first => withTerminal(secondSite, async second => {
      await Promise.all([login(first), login(second)]);
      first.link.offline = second.link.offline = true;
      await Promise.all([withdraw(first, 1), withdraw(second, 2)]);
      assert.equal(await transfer(a, b, 0.5, randomUUID()), 201);
      assert.deepEqual(await Promise.all([stock(first), stock(second)]), [0, 8]);
      second.link.dropNextApplied = true;
      first.link.offline = second.link.offline = false;
      const blocked = await first.until('first warehouse conflict', async () => (await first.status()).blocked);
      await second.until('second warehouse applied, reply lost', () => second.link.offline);
      assert.equal(first.link.receipts[0].balances[0].quantity, 0.5);
      await Promise.all([first.restart(), second.restart()]);
      assert.equal((await first.status()).blocked.operationId, blocked.operationId);
      assert.equal((await second.status()).pending, 1);
      second.link.offline = false;
      await second.until('second warehouse catches up', async () => (await second.status()).applied === 1 && await stock(second) === 8.5);
      assert.deepEqual(second.link.receipts[1], second.link.receipts[0]);
      assert.equal(await stock(first), 0);
      assert.equal(await transfer(b, a, 0.5, randomUUID()), 201);
      await second.until('transfer alone refreshes other warehouse', async () => await stock(second) === 8);
      assert.equal(await stock(first), 0);
      await first.request('/api/warehouse/sync-retry', { operationId: blocked.operationId, attempt: blocked.attempt,
        action: 'retry', note: '已核对调拨退回和实际领用数量' });
      await first.until('original movement accepted', async () => (await first.status()).applied === 1);
      assert.equal(first.link.receipts.at(-1).operationId, blocked.operationId);
      assert.deepEqual(await balances(), { total: 8, transactions: 2, byWarehouse: { [a]: 0, [b]: 8 } });
      assert.deepEqual(await Promise.all([stock(first), stock(second)]), [0, 8]);
    }));
  });
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { checkWarehouseEnvelope, matchesWarehouseReceipt } from '../src/warehouse/sync.mjs';

test('conflicts only report unique balances for quantity items on the original ticket', () => {
  const identity = { operationId: 'order', warehouseId: 'a', deviceId: 'desk', attempt: 0 };
  const operation = { ...identity, batch: { lines: [{ kind: 'material', id: 'm' }, { kind: 'unit', id: 'u' }] } };
  const receipt = { ...identity, state: 'conflict', reason: '库存不足', processedAt: '2026-12-14T00:00:00.000Z' };
  const matches = (fields) => matchesWarehouseReceipt({ ...receipt, ...fields }, operation, assert.fail);
  const item = { id: 'm', quantity: 0.25 };
  for (const balances of [undefined, [], [item]]) assert.equal(matches({ balances }), true);
  for (const balances of [null, {}, [null], [item, item], [{ ...item, id: 'u' }], [{ ...item, id: 'other' }],
    ...[-1, '1', NaN, Infinity].map((quantity) => [{ ...item, quantity }])]) {
    assert.equal(matches({ balances }), false);
  }
  assert.equal(matches({ recordIds: ['one'] }), false);
  assert.equal(matches({ transactionIds: ['one'] }), false);
});

test('receipts match the device, attempt, review and individual records of the operation', () => {
  const isId = (value) => typeof value === 'string' && /^[a-z]+$/i.test(value);
  const config = { warehouseId: 'a', deviceId: 'desk' };
  const occurredAt = '2026-12-14T00:00:00.000Z';
  const batch = { lines: [{}, {}] };
  const input = { ...config, operationId: 'order', groupId: 'group', memberId: 'member', occurredAt, batch };
  const identity = checkWarehouseEnvelope(config, input, false, isId);
  const receipt = { ...identity, state: 'applied', processedAt: occurredAt, transactionIds: ['one', 'two'] };
  const matches = (fields) => matchesWarehouseReceipt({ ...receipt, ...fields }, { ...identity, batch }, isId);
  assert.equal(matches({}), true);
  for (const fields of [{ attempt: 1 }, { deviceId: 'other' }, { review: { action: 'void' } }, { processedAt: 'invalid' },
    { transactionIds: ['one', 'ONE'] }, { transactionIds: ['one'] }, { transactionIds: [null, 'two'] }]) {
    assert.equal(matches(fields), false);
  }
  assert.throws(() => checkWarehouseEnvelope(config, { ...input, attempt: -1 }, false, isId), { statusCode: 400 });
  assert.throws(() => checkWarehouseEnvelope(config, { ...input, warehouseId: 'b' }, false, isId), { statusCode: 403 });
});

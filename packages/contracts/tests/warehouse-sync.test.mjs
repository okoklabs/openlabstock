import assert from 'node:assert/strict';
import test from 'node:test';
import { checkWarehouseEnvelope, matchesWarehouseReceipt } from '../src/warehouse/sync.mjs';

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

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { StorageContextError, assertStorageAdapter, validateStorageContext } from '../src/storage/port.mjs';

const context = () => ({
  tenantId: 'team-a',
  actorUserId: 'user-a',
  requestId: randomUUID(),
  sourceIp: '127.0.0.1',
});

test('storage context requires tenant, actor, and request identity', () => {
  const valid = validateStorageContext(context());
  assert.equal(valid.tenantId, 'team-a');
  assert.equal(valid.actorUserId, 'user-a');
  assert.match(valid.requestId, /^[0-9a-f-]{36}$/i);
  assert.equal(valid.sourceIp, '127.0.0.1');
  assert.equal(valid.supportGrantId, null);
  for (const field of ['tenantId', 'actorUserId', 'requestId']) {
    const invalid = context();
    invalid[field] = '';
    assert.throws(() => validateStorageContext(invalid), (error) => error instanceof StorageContextError && error.code === 'INVALID_STORAGE_CONTEXT');
  }
});

test('a resolved context without a source IP can be validated again by storage commands', () => {
  const { sourceIp, ...request } = context();
  const resolved = validateStorageContext(request);
  assert.equal(resolved.sourceIp, '');
  assert.deepEqual(validateStorageContext(resolved), resolved);
  assert.throws(() => validateStorageContext({ ...resolved, sourceIp: 'bad\nip' }), StorageContextError);
});

test('candidate tenant cannot override the server-resolved tenant', () => {
  assert.throws(() => validateStorageContext(context(), { candidateTenantId: 'team-b' }), (error) => {
    assert.equal(error.code, 'TENANT_CONTEXT_MISMATCH');
    assert.equal(error.statusCode, 403);
    return true;
  });
  assert.equal(validateStorageContext(context(), { candidateTenantId: 'team-a' }).tenantId, 'team-a');
});

test('adapter contract rejects a partial implementation', () => {
  assert.throws(() => assertStorageAdapter({}), /missing withRead/);
  const adapter = Object.fromEntries(['withRead', 'withWrite', 'exportTenant', 'restoreTenant', 'healthCheck', 'close']
    .map((method) => [method, async () => undefined]));
  assert.equal(assertStorageAdapter(adapter), adapter);
});

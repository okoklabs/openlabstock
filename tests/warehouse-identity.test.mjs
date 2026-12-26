import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { hashPassword } from '../password.mjs';
import { activeGrant, checkMemberLogin, memberVersions, prepareMemberLogin } from '../src/server/warehouse-identity.mjs';

test('warehouse login: offline proof is bound to this member, device and the last successful online check', async t => {
  const config = { warehouseId: randomUUID(), deviceId: randomUUID(), destination: 'https://inventory.example.test', token: randomUUID() };
  const input = { username: 'test-member', password: randomUUID() };
  const account = { id: randomUUID(), username: input.username, ...hashPassword(input.password) };
  const key = randomBytes(32);
  const identity = checkMemberLogin(config, account, { ...config, ...input });
  const versions = memberVersions(config.deviceId, [account]);
  assert.equal(identity.stamp, versions[account.id]);
  assert.notEqual(versions[account.id], memberVersions(randomUUID(), [account])[account.id]);
  assert.deepEqual(Object.keys(identity).sort(), ['deviceId', 'memberId', 'stamp', 'username', 'version', 'warehouseId']);
  const sync = { accessEpoch: () => 'directory', findLogin: name => name === input.username && grant };
  let grant;
  let reply = () => Response.json(identity);
  t.mock.method(globalThis, 'fetch', (_url, options) => {
    assert.equal(options.redirect, 'error');
    return reply();
  });
  const login = (fields = {}, device = config, localKey = key) => prepareMemberLogin(device, sync, { ...input, ...fields }, () => localKey);
  const online = await login();
  grant = online.grant;
  assert.equal(online.id, account.id);
  for (const secret of [account.passwordHash, account.salt, input.password, config.token]) {
    assert.ok(!JSON.stringify({ grant, identity, versions }).includes(secret));
  }
  const until = grant.checkedAt + 24 * 60 * 60 * 1000;
  assert.equal(grant.expiresAt, until);
  assert.ok(activeGrant(grant, until - 1));
  assert.ok(!activeGrant(grant, until));
  assert.ok(!activeGrant(grant, grant.checkedAt - 1));
  reply = () => { throw new Error('offline', { cause: { code: 'ENOTFOUND' } }); };
  assert.deepEqual(await login(), { id: account.id, grant, epoch: 'directory', offline: true });
  assert.equal((await login({ password: 'wrong' })).denied, true);
  assert.equal((await login({}, { ...config, deviceId: randomUUID() })).denied, true);
  assert.equal((await login({}, config, randomBytes(32))).denied, true);
  await assert.rejects(login({ username: 'not-activated' }), { statusCode: 503 });
  await assert.rejects(login({}, { ...config, destination: 'http://inventory.example.test' }), { statusCode: 503 });
  reply = () => { throw new Error('TLS', { cause: { code: 'CERT_HAS_EXPIRED' } }); };
  await assert.rejects(login(), { statusCode: 503 });
  reply = () => new Response(null, { status: 401 });
  assert.equal((await login({ password: 'typo' })).rejected, null);
  assert.deepEqual((await login()).rejected, grant);
  reply = () => new Response(null, { status: 403 });
  assert.equal((await login()).revoked, true);
  const firstLogin = () => prepareMemberLogin(config, { accessEpoch: () => undefined, findLogin: () => undefined },
    input, () => assert.fail('A server error must never enable offline access'));
  reply = () => Response.json({ error: '请先登录' }, { status: 401 });
  await assert.rejects(firstLogin(), { statusCode: 503, message: /更新库存服务器.*校园卡/ });
  reply = () => Response.json({ error: '账号或密码不正确。' }, { status: 401 });
  assert.deepEqual(await firstLogin(), { denied: true, rejected: null });
  for (const status of [302, 404, 429, 503]) {
    reply = () => new Response(null, { status });
    await assert.rejects(login(), { statusCode: status === 429 ? 429 : 503 });
  }
});

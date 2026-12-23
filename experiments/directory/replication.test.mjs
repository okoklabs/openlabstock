import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { firstValueFrom } from 'rxjs';
import { startPackagedServer, stopChild, waitForHealth } from '../../scripts/packaged-server.mjs';
import { freePort } from '../../scripts/test-http-port.mjs';
import { readWarehousePairingCode } from '../../src/server/warehouse-sync.mjs';
import { openDirectoryReplica } from './rxdb-directory.mjs';

test('RxDB 试验：只读同步成员，断网后恢复，不复制服务器密码或权限', { timeout: 20_000 }, async (t) => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'ols-directory-'));
  const password = randomUUID();
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  let child, replica, cookie;
  t.after(async () => {
    await replica?.close();
    if (child) await stopChild(child);
    await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 });
  });
  async function request(route, body, expected = 200, method = body ? 'POST' : 'GET') {
    const response = await fetch(origin + route, {
      method, headers: { Cookie: cookie ?? '', 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, expected, route);
    if (route === '/api/login') cookie = response.headers.get('set-cookie').split(';')[0];
    return response.json();
  }
  async function start() {
    const server = startPackagedServer({
      applicationRoot: fileURLToPath(new URL('../../', import.meta.url)),
      temporaryRoot, port, password, dataDir: join(temporaryRoot, 'data'),
    });
    child = server.child;
    await waitForHealth(origin, child, server.output);
  }
  await start();
  await request('/api/login', { username: 'admin', password });
  const add = username => request('/api/users', { name: username, username, role: 'admin', password: randomUUID() }, 201);
  await add('initial-member');
  const settings = await request('/api/warehouse-sync/settings', { action: 'pairing-code', origin });
  const config = readWarehousePairingCode(settings.code);
  replica = await openDirectoryReplica(config, { batchSize: 1, retryTime: 200 });
  const { state, members } = replica;
  await state.awaitInitialReplication();
  const initial = await members.find().exec();
  const expected = (await request('/api/bootstrap')).members;
  assert.ok(initial.length > 1);
  assert.deepEqual(initial.map(doc => doc.id).sort(), expected.map(row => row.id).sort());
  const { user } = await add('directory-test');
  await stopChild(child);
  const failed = firstValueFrom(state.error$);
  state.reSync();
  await failed;
  assert.equal((await members.find().exec()).length, initial.length);
  await start();
  await state.awaitInSync();
  const saved = await members.findOne(user.id).exec();
  assert.deepEqual(saved.toJSON(), { id: user.id, name: user.name, groupId: user.groupId, active: true });
  await request('/api/users/' + user.id + '/status', { active: false }, 200, 'PATCH');
  state.reSync();
  await state.awaitInSync();
  assert.equal((await members.findOne(user.id).exec()).active, false);
  assert.equal((await members.find().exec()).length, initial.length + 1);
});

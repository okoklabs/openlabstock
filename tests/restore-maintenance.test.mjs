import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { backupForSync } from '../src/server/sqlite-mutations.mjs';
import { openStorage, validateBackupDatabase } from '../storage.mjs';
import { makeStore } from './contracts/warehouse-store.mjs';
import { freePort } from '../scripts/test-http-port.mjs';
import { fetchForTest, login, request, startServer, stopServer } from './api-server.mjs';

test('同步前备份写入或校验失败时不留空文件或损坏的副本', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-sync-failed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const partial of [true, false]) {
    const storage = { createBackup(file) {
      writeFileSync(file, partial ? '' : 'invalid');
      if (partial) throw new Error('write failed');
    } };
    await assert.rejects(backupForSync(storage, dir), { statusCode: 503, message: partial ? /磁盘空间/ : /未通过检查/ });
    assert.deepEqual(await readdir(dir), []);
  }
});

test('长目录可创建同步前备份、下载和恢复数据库并保留恢复前副本', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ols-recovery-'));
  const dir = path.join(root, '登记机 ' + 'x'.repeat(Math.max(1, 194 - root.length)));
  const backups = path.join(dir, 'backups');
  const origin = 'http://127.0.0.1:' + await freePort();
  let child;
  t.after(async () => {
    await stopServer(child);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await mkdir(dir);
  const db = await openStorage({ dataDir: root, createDefaultStore: () => makeStore(false), normalizeStore: value => value });
  try {
    const copy = await backupForSync(db, backups);
    assert.match(path.basename(copy), /^pre-sync-.*\.sqlite$/);
    assert.ok(validateBackupDatabase(copy).users > 0);
  } finally { db.close(); }
  child = await startServer(origin, dir);
  const session = await login('admin', 'admin123', origin);
  const headers = { Cookie: session.cookie };
  const backup = await fetchForTest(origin + '/api/admin/database-backup', { headers });
  assert.equal(backup.status, 200);
  const bytes = Buffer.from(await backup.arrayBuffer());
  const auth = await request('/api/admin/database-restore/authorize', {
    origin, session, method: 'POST', body: { currentPassword: 'admin123' },
  });
  const response = await fetchForTest(origin + '/api/admin/database-restore', {
    method: 'POST', body: bytes, headers: { ...headers, 'Content-Type': 'application/vnd.sqlite3',
      'X-OpenLabStock-Restore-Token': auth.payload.token },
  });
  assert.equal(response.status, 200);
  const files = await readdir(backups);
  assert.equal(files.length, 2);
  assert.ok(files.some(name => /^pre-restore-.*\.sqlite$/.test(name)));
  assert.equal((await request('/api/bootstrap', { origin, session })).response.status, 401);
  await login('admin', 'admin123', origin);
});

for (const failure of ['upload', 'rollback']) {
  test(`恢复中断时核对原库和回退文件 (${failure})`, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-interrupted-'));
    const origin = 'http://127.0.0.1:' + await freePort();
    let child;
    t.after(async () => {
      await stopServer(child);
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    child = await startServer(origin, dir, { TEST_RESTORE_FAILURE: failure }, ['--import', './tests/fixtures/slow-restore.mjs']);
    const session = await login('admin', 'admin123', origin);
    const backup = await fetchForTest(origin + '/api/admin/database-backup', { headers: { Cookie: session.cookie } });
    assert.equal(backup.status, 200);
    const auth = await request('/api/admin/database-restore/authorize', {
      origin, session, method: 'POST', body: { currentPassword: 'admin123' },
    });
    const response = await fetchForTest(origin + '/api/admin/database-restore', {
      method: 'POST', body: await backup.arrayBuffer(), headers: { Cookie: session.cookie, 'Content-Type': 'application/vnd.sqlite3',
        'X-OpenLabStock-Restore-Token': auth.payload.token },
    });
    const blocked = failure === 'rollback';
    assert.equal(response.status, blocked ? 503 : 400);
    assert.match((await response.json()).error, blocked ? /已暂停服务/ : /原数据库已保留/);
    assert.equal((await request('/api/health', { origin })).response.status, blocked ? 503 : 200);
    assert.equal((await request('/api/bootstrap', { origin, session })).response.status, blocked ? 503 : 200);
    const files = await readdir(dir);
    assert.equal(files.includes('labstock.sqlite'), !blocked);
    assert.equal(files.some(file => file.startsWith('.restore-rollback-')), blocked);
    assert.ok((await readdir(path.join(dir, 'backups'))).some(file => file.startsWith('pre-restore-')));
  });
}

test('数据库恢复跨过同步定时器时保持服务存活，换库期间返回维护提示', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-restore-maintenance-'));
  const origin = 'http://127.0.0.1:' + await freePort();
  let child;
  t.after(async () => {
    await stopServer(child);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  child = await startServer(origin, dir, {}, ['--import', './tests/fixtures/slow-restore.mjs']);
  const session = await login('admin', 'admin123', origin);
  const backup = await fetchForTest(origin + '/api/admin/database-backup', { headers: { Cookie: session.cookie } });
  assert.equal(backup.status, 200);
  const body = await backup.arrayBuffer();
  const auth = await request('/api/admin/database-restore/authorize', {
    origin, session, method: 'POST', body: { currentPassword: 'admin123' },
  });
  assert.equal(auth.response.status, 200);
  const maintenance = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('未进入换库窗口')), 5000);
    t.after(() => clearTimeout(timeout));
    let output = '';
    function onOutput(chunk) {
      output += chunk;
      if (output.includes('restore: storage closed')) {
        // SIGTERM also writes to stdout on Linux. Do not launch a second
        // unobserved health request while the test is shutting down.
        child.stdout.off('data', onOutput);
        clearTimeout(timeout);
        resolve(request('/api/health', { origin }));
      }
    }
    child.stdout.on('data', onOutput);
    t.after(() => child.stdout.off('data', onOutput));
  });
  const restore = fetchForTest(origin + '/api/admin/database-restore', {
    method: 'POST', body, headers: { Cookie: session.cookie, 'Content-Type': 'application/vnd.sqlite3',
      'X-OpenLabStock-Restore-Token': auth.payload.token },
  });
  const [response, health] = await Promise.all([restore, maintenance]);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
  assert.equal(health.response.status, 503);
  assert.equal(health.response.headers.get('retry-after'), '5');
  assert.equal((await request('/api/health', { origin })).response.status, 200);
  assert.equal((await request('/api/bootstrap', { origin, session })).response.status, 401);
});

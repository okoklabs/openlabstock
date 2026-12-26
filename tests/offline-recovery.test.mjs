import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { freePort } from '../scripts/test-http-port.mjs';
import { login, startServer, stopServer } from './api-server.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);

test('离线恢复仅创建新副本，核验清单与会话，不覆盖原库或接受损坏文件', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ols-offline-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const origin = 'http://127.0.0.1:' + await freePort();
  const data = path.join(dir, 'live');
  const server = await startServer(origin, data);
  try {
    await login('admin', 'admin123', origin);
    await run(process.execPath, ['scripts/backup.mjs'], { cwd, env: { ...process.env, DATA_DIR: data, BACKUP_DIR: dir } });
  } finally {
    await stopServer(server);
  }
  const file = path.join(dir, (await readdir(dir)).find(name => name.endsWith('.sqlite')));
  const original = await readFile(file);
  const manifest = await readFile(file + '.json', 'utf8');
  const target = path.join(dir, '恢复副本');
  const restore = (...args) => run(process.execPath, ['scripts/restore-backup.mjs', file, ...args], { cwd });
  const summary = (await restore('--check')).stdout;
  assert.match(summary, /SHA-256/);
  assert.match(summary, /耗材.*流水/);
  await assert.rejects(restore('--into', data), /已存在/);
  await writeFile(file + '.json', JSON.stringify({ ...JSON.parse(manifest), sha256: '0'.repeat(64) }));
  await assert.rejects(restore('--into', target), /不一致/);
  await writeFile(file + '.json', manifest);
  await writeFile(file + '-wal', 'pending');
  await assert.rejects(restore('--into', target), /保留完整目录/);
  await rm(file + '-wal');
  await restore('--into', target);
  await assert.rejects(restore('--into', target), /已存在/);
  assert.deepEqual(await readFile(file), original);
  const sessions = source => {
    const db = new DatabaseSync(source, { readOnly: true });
    try {
      return db.prepare('SELECT count(*) AS n FROM sessions').get().n;
    } finally {
      db.close();
    }
  };
  assert.ok(sessions(file) > 0);
  assert.equal(sessions(path.join(target, 'labstock.sqlite')), 0);
  await rm(file + '.json');
  assert.match((await restore('--check')).stdout, /无配套清单/);
  await writeFile(file, original.subarray(0, 128));
  await assert.rejects(restore('--into', path.join(dir, 'broken')), /恢复失败/);
  assert.ok(!(await readdir(dir)).includes('broken'));
});

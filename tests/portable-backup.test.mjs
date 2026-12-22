import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createPortableBackup } from '../src/server/portable-backup.mjs';

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ols-auto-backup-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const backupDir = path.join(dataDir, 'backups');
  await mkdir(backupDir);
  const db = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'));
  db.exec("CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT); INSERT INTO metadata VALUES ('initialized','1'), ('schema_version','21')");
  db.close();
  return { dataDir, backupDir, enqueueMutation: (task) => task(), canRun: () => true };
}

test('automatic snapshots coalesce, survive restart, and expire only in their own directory', async (t) => {
  const options = await fixture(t);
  const automatic = path.join(options.backupDir, 'automatic');
  await mkdir(automatic);
  const old = 'openlabstock-database-20010101T000000000Z.sqlite';
  for (const dir of [options.backupDir, automatic]) {
    await writeFile(path.join(dir, old), 'fixture');
    await utimes(path.join(dir, old), 1, 1);
  }
  const first = createPortableBackup(options);
  first.start();
  await Promise.all([first.tick(), first.tick()]);
  const snapshot = await first.status();
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.failed, false);
  await first.stop();
  const restarted = createPortableBackup(options);
  await restarted.tick();
  assert.equal((await restarted.status()).createdAt, snapshot.createdAt);
  assert.equal((await readdir(automatic)).length, 2);
  assert.deepEqual(await readdir(options.backupDir), ['automatic', old]);
  const later = createPortableBackup({ ...options, now: () => Date.now() + 86401000 });
  await later.tick();
  assert.equal((await readdir(automatic)).length, 4);
});

test('failed automatic backup retries and shutdown waits for queued work without starting another backup', async (t) => {
  const options = await fixture(t);
  const folder = path.join(options.backupDir, 'automatic');
  await writeFile(folder, 'blocked directory');
  const scheduler = createPortableBackup(options);
  scheduler.start({ freshInstall: true });
  assert.equal((await scheduler.status()).running, false);
  await scheduler.tick();
  assert.equal((await scheduler.status()).failed, true);
  await rm(folder);
  await scheduler.tick();
  assert.equal((await scheduler.status()).failed, false);
  await scheduler.stop();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const waiting = createPortableBackup({ ...options, now: () => Date.now() + 86401000,
    enqueueMutation: (task) => gate.then(task) });
  waiting.tick();
  const drained = waiting.stop();
  release();
  await drained;
  assert.equal((await readdir(folder)).length, 2);
});

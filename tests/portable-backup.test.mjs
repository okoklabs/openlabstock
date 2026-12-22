import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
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

test('external copy survives disconnect, rejects reused drive, and resumes without replacing local backups', async t => {
  const options = await fixture(t);
  const drive = path.join(options.dataDir, '外置 盘');
  await mkdir(drive);
  let owner = 'owner';
  options.isActiveOwner = id => id === owner;
  const first = createPortableBackup(options);
  await first.configureCopy(drive, owner);
  const { directory, latest, failure } = await first.copyStatus();
  assert.equal(failure, '');
  assert.equal(latest, (await first.status()).createdAt);
  const stamp = latest.replace(/[-:.]/g, '');
  const db = path.join(directory, stamp, (await readdir(path.join(directory, stamp))).find(name => name.endsWith('.sqlite')));
  const restored = new DatabaseSync(db, { readOnly: true });
  assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  restored.close();
  const bytes = await readFile(db);
  await writeFile(db, Buffer.alloc(bytes.length));
  await first.tick(true);
  assert.equal((await first.copyStatus()).failure, 'integrity');
  await writeFile(db, bytes);
  await first.stop();
  await rename(drive, drive + '-removed');
  const restarted = createPortableBackup({ ...options, now: () => Date.now() + 86401000 });
  await restarted.tick();
  assert.equal((await restarted.copyStatus()).failure, 'drive');
  assert.equal((await restarted.status()).failed, false);
  assert.equal((await readdir(path.join(options.backupDir, 'automatic'))).length, 4);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, '.ledger'), 'other');
  await restarted.tick();
  assert.deepEqual(await readdir(directory), ['.ledger']);
  await rename(drive, drive + '-other');
  await rename(drive + '-removed', drive);
  owner = 'new-owner';
  await restarted.tick();
  assert.equal((await restarted.copyStatus()).failure, 'owner');
  owner = 'owner';
  await restarted.tick();
  assert.equal((await restarted.copyStatus()).failure, '');
  assert.notEqual((await restarted.copyStatus()).latest, latest);
  await restarted.configureCopy(null, owner);
  assert.equal(await restarted.copyStatus(), null);
  assert.deepEqual(await readFile(db), bytes);
  await restarted.stop();
});

test('restore preserves the prior snapshots without inheriting the copy destination', async t => {
  const options = await fixture(t);
  let maintenance = false;
  const scheduler = createPortableBackup({ ...options, canRun: () => !maintenance, isActiveOwner: () => true });
  await scheduler.configureCopy(options.dataDir, 'same-owner');
  const before = await scheduler.status();
  const target = await scheduler.copyStatus();
  const saved = await readdir(target.directory);
  await assert.rejects(scheduler.archiveBeforeSwitch());
  maintenance = true;
  await scheduler.drain();
  await scheduler.archiveBeforeSwitch();
  assert.equal(await scheduler.copyStatus(), null);
  assert.equal((await scheduler.status()).status, 'missing');
  const archive = (await readdir(options.backupDir)).find(name => name.startsWith('pre-restore-automatic-'));
  assert.equal((await readdir(path.join(options.backupDir, archive))).length, 2);
  const db = new DatabaseSync(path.join(options.dataDir, 'labstock.sqlite'));
  db.exec("INSERT INTO metadata VALUES ('replaced', 'yes')");
  db.close();
  maintenance = false;
  await scheduler.tick();
  assert.notEqual((await scheduler.status()).sha256, before.sha256);
  assert.deepEqual(await readdir(target.directory), saved);
  await scheduler.stop();
});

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

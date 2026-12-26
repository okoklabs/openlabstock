import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { diagnoseBackups, summarizeDoctorReadiness } from '../scripts/instance-agent.mjs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const run = promisify(execFile);
const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function createDatabase(dataDir, { initialized = true } = {}) {
  const database = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'));
  database.exec('CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  if (initialized) database.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run('initialized', 'true');
  database.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run('schema_version', '15');
  database.close();
}

test('doctor 识别自动备份，手动备份损坏时显示降级和可用副本', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ols-doctor-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const root = path.join(dataDir, 'backups');
  const backup = async dir => run(process.execPath, ['scripts/backup.mjs'], {
    cwd: rootDir, env: { ...process.env, DATA_DIR: dataDir, BACKUP_DIR: dir },
  });
  const checks = [];
  async function inspect() {
    checks.length = 0;
    return diagnoseBackups(root, (key, status, message) => checks.push({ key, status, message }));
  }
  await createDatabase(dataDir);
  assert.equal(await inspect(), null);
  assert.equal(summarizeDoctorReadiness(checks), 'degraded');
  await backup(path.join(root, 'automatic'));
  const automatic = await inspect();
  assert.equal(summarizeDoctorReadiness(checks), 'ready');
  assert.match(checks[0].message, /自动备份/);
  await backup(root);
  const manual = await inspect();
  assert.ok(manual.createdAt > automatic.createdAt);
  assert.match(checks[0].message, /手动备份/);
  await writeFile(path.join(root, manual.database), Buffer.alloc(manual.bytes));
  assert.deepEqual(await inspect(), automatic);
  assert.equal(summarizeDoctorReadiness(checks), 'degraded');
  assert.equal(checks.find(c => c.key === 'backup.manual').status, 'degraded');
  assert.equal(JSON.stringify(checks).includes(dataDir), false);
});

test('备份脚本发布带校验清单的原子 SQLite 快照', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-backup-'));
  const backupDir = path.join(dataDir, 'backups');
  try {
    await createDatabase(dataDir);
    await run(process.execPath, ['scripts/backup.mjs'], {
      cwd: rootDir,
      env: { ...process.env, DATA_DIR: dataDir, BACKUP_DIR: backupDir, BACKUP_RETENTION_DAYS: '30' },
    });
    const files = (await readdir(backupDir)).sort();
    assert.equal(files.length, 2);
    const databaseFile = files.find((file) => file.endsWith('.sqlite'));
    const manifestFile = files.find((file) => file.endsWith('.sqlite.json'));
    assert.ok(databaseFile);
    assert.ok(manifestFile);
    assert.match(databaseFile, /^openlabstock-database-\d{8}T\d{9}Z\.sqlite$/);
    assert.equal(manifestFile, `${databaseFile}.json`);
    assert.equal(files.some((file) => file.includes('.partial-')), false);
    const manifest = JSON.parse(await readFile(path.join(backupDir, manifestFile), 'utf8'));
    const bytes = await readFile(path.join(backupDir, databaseFile));
    assert.equal(manifest.database, databaseFile);
    assert.equal(manifest.bytes, bytes.byteLength);
    assert.equal(manifest.sha256, createHash('sha256').update(bytes).digest('hex').toUpperCase());
    assert.equal(manifest.integrity, 'ok');
    assert.equal(manifest.foreignKeys, true);
    assert.equal(manifest.schemaVersion, 15);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('较长的 Windows 备份目录不会因中间文件名过长而失败', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ols-long-backup-'));
  try {
    await createDatabase(dataDir);
    const backupDir = path.join(dataDir, '仓库备份 ' + 'x'.repeat(Math.max(1, 195 - dataDir.length)));
    await run(process.execPath, ['scripts/backup.mjs'], {
      cwd: rootDir, env: { ...process.env, DATA_DIR: dataDir, BACKUP_DIR: backupDir },
    });
    const files = (await readdir(backupDir)).sort();
    assert.equal(files.length, 2);
    assert.match(files[0], /\.sqlite$/);
    assert.equal(files[1], files[0] + '.json');
    const manifest = JSON.parse(await readFile(path.join(backupDir, files[1]), 'utf8'));
    assert.equal(manifest.integrity, 'ok');
    assert.equal(manifest.database, files[0]);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('备份校验失败时不会留下可误用的快照或清单', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-backup-invalid-'));
  const backupDir = path.join(dataDir, 'backups');
  try {
    await createDatabase(dataDir, { initialized: false });
    await assert.rejects(
      run(process.execPath, ['scripts/backup.mjs'], {
        cwd: rootDir,
        env: { ...process.env, DATA_DIR: dataDir, BACKUP_DIR: backupDir, BACKUP_RETENTION_DAYS: '30' },
      }),
      /备份缺少初始化标记/,
    );
    assert.deepEqual(await readdir(backupDir), []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

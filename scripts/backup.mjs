import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { backupDigest } from '../src/server/instance-health.mjs';
import { validateWarehouseBackup } from '../src/storage/warehouse-balances.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(rootDir, 'data'));
const sourcePath = path.join(dataDir, 'labstock.sqlite');
const backupDir = path.resolve(process.env.BACKUP_DIR ?? path.join(dataDir, 'backups'));
const retentionDays = Number(process.env.BACKUP_RETENTION_DAYS ?? 30);
const managedBackupPattern = /^(?:openlabstock-database|labstock)-\d{8}T\d{9}Z\.sqlite(?:\.json)?$/;

if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
  throw new Error('BACKUP_RETENTION_DAYS 必须是 1-3650 之间的整数');
}

await stat(sourcePath);
await mkdir(backupDir, { recursive: true });

const createdAt = new Date().toISOString();
const timestamp = createdAt.replace(/[-:.]/g, '');
const backupPath = path.join(backupDir, `openlabstock-database-${timestamp}.sqlite`);
// SQLite on Windows may reject a long staging name even when the final
// snapshot fits. Stage in the same directory for a same-volume rename.
const temporaryPath = path.join(backupDir, '.partial-' + randomBytes(12).toString('hex'));
const manifestPath = `${backupPath}.json`;
const temporaryManifestPath = `${temporaryPath}.json`;
const quoteSqlString = (value) => `'${String(value).replaceAll("'", "''")}'`;

const source = new DatabaseSync(sourcePath);
try {
  source.exec('PRAGMA busy_timeout = 10000;');
  source.exec(`VACUUM INTO ${quoteSqlString(temporaryPath)}`);
} catch (error) {
  await unlink(temporaryPath).catch(() => undefined);
  throw error;
} finally {
  source.close();
}

let manifest;
try {
  const backup = new DatabaseSync(temporaryPath, { readOnly: true });
  try {
    const integrity = backup.prepare('PRAGMA integrity_check').get();
    if (integrity?.integrity_check !== 'ok') throw new Error(`备份完整性校验失败：${integrity?.integrity_check ?? '未知错误'}`);
    const foreignKeyViolation = backup.prepare('PRAGMA foreign_key_check').get();
    if (foreignKeyViolation) throw new Error(`备份外键校验失败：${JSON.stringify(foreignKeyViolation)}`);
    const initialized = backup.prepare("SELECT value FROM metadata WHERE key = 'initialized'").get();
    if (!initialized) throw new Error('备份缺少初始化标记');
    validateWarehouseBackup(backup);
    const schemaVersion = Number(backup.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get()?.value ?? 0);
    if (!Number.isInteger(schemaVersion) || schemaVersion < 1) throw new Error('备份缺少有效的数据库结构版本');
    const bytes = (await stat(temporaryPath)).size;
    const sha256 = await backupDigest(temporaryPath);
    manifest = {
      format: 1,
      createdAt,
      database: path.basename(backupPath),
      bytes,
      sha256,
      schemaVersion,
      integrity: 'ok',
      foreignKeys: true,
    };
  } finally {
    backup.close();
  }
  await rename(temporaryPath, backupPath);
  await writeFile(temporaryManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await rename(temporaryManifestPath, manifestPath);
} catch (error) {
  await unlink(temporaryPath).catch(() => undefined);
  await unlink(temporaryManifestPath).catch(() => undefined);
  await unlink(backupPath).catch(() => undefined);
  await unlink(manifestPath).catch(() => undefined);
  throw error;
}

const cutoff = Date.now() - retentionDays * 86_400_000;
let removed = 0;
const keepExisting = process.argv.includes('--keep-existing');
if (!keepExisting) {
  for (const entry of await readdir(backupDir, { withFileTypes: true })) {
    if (!entry.isFile() || !managedBackupPattern.test(entry.name)) continue;
    const candidate = path.join(backupDir, entry.name);
    if ((await stat(candidate)).mtimeMs < cutoff) {
      await unlink(candidate);
      removed += 1;
    }
  }
}

console.log(`备份完成：${backupPath}`);
console.log(`SQLite integrity_check：ok`);
console.log(`SHA-256：${manifest.sha256}`);
console.log(`备份清单：${manifestPath}`);
console.log(keepExisting ? '本次保留所有旧备份。' : `保留策略：${retentionDays} 天，本次清理 ${removed} 个旧备份`);

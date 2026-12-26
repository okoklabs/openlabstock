import { constants } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateBackupDatabase } from '../storage.mjs';
import { backupDigest } from '../src/server/instance-health.mjs';

async function inspect(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function main(args) {
  const [backup, mode, destination] = args;
  if (!backup || !((mode === '--check' && args.length === 2) || (mode === '--into' && destination && args.length === 3))) {
    throw new Error('用法：node scripts/restore-backup.mjs 备份.sqlite --check 或 --into 不存在的新目录');
  }
  const source = path.resolve(backup);
  const target = destination && path.resolve(destination);
  if (target && await inspect(target)) throw new Error('目标目录已存在，请另选新目录。原目录不会被覆盖。');
  const info = await inspect(source);
  if (!info?.isFile() || !info.size) throw new Error('请选择非空的独立 SQLite 备份文件。');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (await inspect(source + suffix)) throw new Error('发现数据库日志或共享内存文件。请保留完整目录，改用一致性备份，切勿单独复制主库。');
  }

  // All validation and session cleanup happen on an isolated copy. Publish only
  // after SQLite has closed the database, without replacing any existing path.
  const parent = target ? path.dirname(target) : tmpdir();
  const staging = await mkdtemp(path.join(parent, '.openlabstock-check-'));
  const file = path.join(staging, 'labstock.sqlite');
  try {
    await copyFile(source, file, constants.COPYFILE_EXCL);
    await chmod(file, 0o600);
    const manifestFile = source + '.json';
    const manifest = await inspect(manifestFile);
    const expected = process.env.OPENLABSTOCK_EXPECTED_BACKUP_SHA256;
    if (expected && !manifest) throw new Error('自动验证缺少配套清单。');
    if (manifest) {
      if (!manifest.isFile() || manifest.size > 65536) throw new Error('备份清单无效。');
      const saved = JSON.parse(await readFile(manifestFile, 'utf8'));
      if (saved.format !== 1 || saved.database !== path.basename(source) || saved.bytes !== info.size ||
          (expected && saved.sha256 !== expected) || saved.sha256 !== await backupDigest(file)) {
        throw new Error('备份与清单不一致，请使用同一批次的原始文件。');
      }
    }
    // A check never starts a server or publishes a database. Bound ledgers still
    // need coordinated recovery, even when the isolated copy passes every check.
    const allowWarehouseBinding = mode === '--check';
    const result = validateBackupDatabase(file, { clearSessions: true, allowWarehouseBinding });
    if (validateBackupDatabase(file, { allowWarehouseBinding }).transactions !== result.transactions) {
      throw new Error('复核失败，请另选备份。');
    }
    if (expected && !target) {
      console.log(JSON.stringify({ warehouseRecovery: result.warehouseRecovery }));
      return;
    }
    if (result.warehouseRecovery) console.log('仅检查了备份副本。恢复前需核对仓库配对、待上传记录和服务器回执。');
    console.log(manifest ? '备份清单与 SHA-256 一致。' : '无配套清单，仅验证数据库结构、完整性及所有者。');
    console.log(`账号 ${result.users} 个，耗材 ${result.materials} 种，流水 ${result.transactions} 笔，结构版本 ${result.schemaVersion}。`);
    if (!target) return;
    await mkdir(target, { mode: 0o700 });
    try {
      await link(file, path.join(target, 'labstock.sqlite'));
    } catch (error) {
      await rmdir(target).catch(() => {});
      throw new Error('无法发布副本，请使用支持硬链接的本地磁盘和不存在的新目录。', { cause: error });
    }
    console.log(`已在 ${target} 创建恢复副本，登录会话已清除。请隔离启动并核对库存，确认前不要切换服务。`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

main(process.argv.slice(2)).catch(error => {
  const reason = /malformed|not a database/i.test(error.message)
    ? '备份文件损坏或不完整，请换一份备份。' : error.message;
  console.error('备份检查或恢复失败：' + reason);
  process.exitCode = 1;
});

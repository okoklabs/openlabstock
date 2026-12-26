import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { validateBackupDatabase } from '../../storage.mjs';

// Run on the writer queue before opening a transaction. SQLite needs room for
// journal suffixes on Windows. Only publish a finished copy in the same folder.
async function withSnapshot(storage, backupDir, consume, { verify = true } = {}) {
  const temporary = path.join(backupDir, '.tmp-' + randomBytes(12).toString('base64url'));
  let checking = false;
  try {
    await mkdir(backupDir, { recursive: true });
    storage.createBackup(temporary);
    checking = verify;
    const summary = verify ? validateBackupDatabase(temporary) : undefined;
    checking = false;
    return await consume(temporary, summary);
  } catch (cause) {
    const message = checking
      ? '这次备份未通过检查，操作已停止。请保留原账本，联系管理员核对最近一次可用的备份。'
      : '未能创建备份，操作已停止。请检查磁盘空间和备份文件夹的写入权限，再重试。';
    throw Object.assign(new Error(message, { cause }), { statusCode: 503 });
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export function backupForDownload(storage, backupDir) {
  return withSnapshot(storage, backupDir, async (file, summary) => ({ summary, body: await readFile(file) }));
}

export function backupForSync(storage, backupDir) {
  return withSnapshot(storage, backupDir, async file => {
    const destination = path.join(backupDir, 'pre-sync-' + randomBytes(12).toString('base64url') + '.sqlite');
    await rename(file, destination);
    return destination;
  });
}

export function backupBeforeRestore(storage, backupDir) {
  // Preserve the original even when the purpose of restoring is to repair it.
  const stamp = new Date().toISOString().replaceAll(/[-:.]/g, '');
  const destination = path.join(backupDir, `pre-restore-${stamp}-${randomBytes(12).toString('base64url')}.sqlite`);
  return withSnapshot(storage, backupDir, file => rename(file, destination), { verify: false });
}

// Backups and restores share the writer queue. Resolve the active handle only
// after preceding tasks finish, since a restore can replace the database.
export function createSqliteMutations(getStorage, context = new AsyncLocalStorage()) {
  let tail = Promise.resolve();
  function enqueueMutation(task) {
    const result = tail.then(() => task());
    tail = result.catch(() => undefined);
    return result;
  }

  async function transaction(task, afterCommit) {
    const storage = getStorage();
    storage.beginWrite();
    let result;
    try {
      result = await context.run(storage.writeView, task, storage.writeView);
      storage.commitWrite();
    } catch (error) {
      storage.rollbackWrite();
      throw error;
    }
    await afterCommit?.();
    return result;
  }

  // A transfer reserves its queue position, but releases SQLite locks before
  // network I/O. Never recursively enqueue a transaction on the same queue.
  const withExclusiveWriter = task => enqueueMutation(() => task(transaction));
  const withStorageMutation = (task, afterCommit) => withExclusiveWriter(write => write(task, afterCommit));
  return { enqueueMutation, withStorageMutation, withExclusiveWriter };
}

export function quantityRepository(view, write) {
  return {
    readMaterial: (id) => view.readMaterial(id),
    readMaterials: () => view.readMaterials(),
    readGroup: (id) => view.readGroup(id),
    readTransaction: (id) => view.readTransaction(id),
    hasTransactionCorrection: (id) => view.hasTransactionCorrection(id),
    write,
  };
}

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { validateBackupDatabase } from '../../storage.mjs';

// Call from the writer queue, before opening a write transaction (VACUUM INTO).
export async function backupForSync(storage, backupDir) {
  await mkdir(backupDir, { recursive: true });
  const file = path.join(backupDir, `pre-sync-${randomUUID()}.sqlite`);
  storage.createBackup(file);
  validateBackupDatabase(file);
  return file;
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

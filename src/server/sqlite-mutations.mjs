import { AsyncLocalStorage } from 'node:async_hooks';

// Backups and restores share the writer queue. Resolve the active handle only
// after preceding tasks finish, since a restore can replace the database.
export function createSqliteMutations(getStorage, context = new AsyncLocalStorage()) {
  let tail = Promise.resolve();
  function enqueueMutation(task) {
    const result = tail.then(() => task());
    tail = result.catch(() => undefined);
    return result;
  }

  function withStorageMutation(task, afterCommit) {
    return enqueueMutation(async () => {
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
    });
  }

  return { enqueueMutation, withStorageMutation };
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

import { openSqliteStorage } from './sqlite.mjs';

/**
 * Select the storage backend without changing the existing default.  The
 * SQLite remains the default. PostgreSQL is opt-in while the business command
 * surface is migrated and its tenant schema is being validated.
 */
export async function openStorageBackend(options = {}, adapters = {}) {
  const backend = String(options.backend ?? process.env.STORAGE_BACKEND ?? 'sqlite').toLowerCase();
  if (backend === 'sqlite') return (adapters.openSqliteStorage ?? openSqliteStorage)(options);
  if (backend === 'postgres' || backend === 'postgresql') {
    const openPostgresStorage = adapters.openPostgresStorage;
    if (typeof openPostgresStorage !== 'function') {
      throw Object.assign(new Error('PostgreSQL storage must be supplied by an explicitly installed adapter'), {
        code: 'STORAGE_BACKEND_ADAPTER_REQUIRED',
      });
    }
    return openPostgresStorage(options);
  }
  throw Object.assign(new Error(`Unsupported storage backend: ${backend}`), { code: 'STORAGE_BACKEND_UNSUPPORTED' });
}


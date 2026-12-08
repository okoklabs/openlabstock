import { openSqliteStorage } from './sqlite.mjs';
import { openPostgresStorage } from './postgres.mjs';

/**
 * Select the storage backend without changing the existing default.  The
 * SQLite remains the default. PostgreSQL is opt-in while the business command
 * surface is migrated and its tenant schema is being validated.
 */
export async function openStorageBackend(options = {}) {
  const backend = String(options.backend ?? process.env.STORAGE_BACKEND ?? 'sqlite').toLowerCase();
  if (backend === 'sqlite') return openSqliteStorage(options);
  if (backend === 'postgres' || backend === 'postgresql') return openPostgresStorage(options);
  throw Object.assign(new Error(`Unsupported storage backend: ${backend}`), { code: 'STORAGE_BACKEND_UNSUPPORTED' });
}


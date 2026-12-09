import { openStorage as openLegacySqliteStorage } from '../../storage.mjs';
import { assertStorageAdapter, validateStorageContext } from '@openlabstock/contracts/storage-port';

/**
 * Compatibility adapter.  Existing OpenLabStock routes still use the legacy
 * readView/writeView transaction surface.  The wrapper exposes capabilities
 * and validates a tenant context for the first shared-storage callers while
 * preserving the SQLite database, backup, and migration behavior.
 */
export async function openSqliteStorage(options) {
  const legacy = await openLegacySqliteStorage(options);
  const adapter = {
    capabilities: {
      backend: 'sqlite',
      tenantMode: 'dedicated',
      supportsTenantExport: true,
      supportsTenantRestore: true,
    },
    validateContext: validateStorageContext,
    async withRead(context, callback) {
      const resolved = validateStorageContext(context);
      return callback(legacy.readView, resolved);
    },
    async withWrite(context, callback) {
      const resolved = validateStorageContext(context);
      legacy.beginWrite();
      try {
        const result = await callback(legacy.writeView, resolved);
        legacy.commitWrite();
        return result;
      } catch (error) {
        legacy.rollbackWrite();
        throw error;
      }
    },
    async exportTenant(context, options = {}) {
      const resolved = validateStorageContext(context);
      if (typeof legacy.exportTenant === 'function') return legacy.exportTenant(resolved, options);
      throw Object.assign(new Error('SQLite tenant export is not available through the compatibility adapter'), { code: 'UNSUPPORTED_OPERATION' });
    },
    async restoreTenant(context, input) {
      const resolved = validateStorageContext(context);
      if (typeof legacy.restoreTenant === 'function') return legacy.restoreTenant(resolved, input);
      throw Object.assign(new Error('SQLite tenant restore is not available through the compatibility adapter'), { code: 'UNSUPPORTED_OPERATION' });
    },
    healthCheck: () => legacy.readView.healthCheck(),
    close: () => legacy.close(),
    legacy,
  };
  return Object.freeze(assertStorageAdapter(adapter));
}


import { registerHooks } from 'node:module';

// Replace only the process-local adapter, leaving HTTP routing and serialization intact.
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith('/src/server/composition/runtime.mjs')) return result;
    return { ...result, source: `
      export const fineAuthConfiguration = () => ({ enabled: false });
      export const loadSupabaseContext = () => null;
      export const openHostedRuntime = () => ({
        resolveTeamSlugFromHost: () => 'fixture',
        ...(process.env.TEST_HOSTED_MIGRATION === '1' ? {
          authorizeWarehouseMigration({ teamSlug, authorization, ticket }) {
            if (teamSlug !== 'fixture' || authorization !== 'Bearer fixture' || !['fixture', 'mismatch'].includes(ticket)) return null;
            return {
              commit(snapshot) {
                return { digest: ticket === 'fixture' ? snapshot.digest : 'mismatch', privateResult: true };
              },
            };
          },
        } : {}),
        handleWarehouseDevice() {
          return { status: 200, body: { migrationAvailable: true, migrationReady: true } };
        },
        handle(request, { body }) {
          const role = request.headers['x-test-role'];
          if (!role) return { status: 401, body: { error: 'sign in' } };
          if (request.url.startsWith('/api/shared/warehouse-sync/settings')) {
            if (role !== 'receiver') return { status: 403, body: { error: 'permission' } };
            return { status: 200, body: request.method === 'GET' ? { canMigrate: true } : { code: body.action } };
          }
          return { status: 200, body: role === 'receiver' ? { warehouseSettings: 'receiver' } : {} };
        },
        close() {},
      });
    ` };
  },
});

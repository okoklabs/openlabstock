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
        handle(request) {
          const role = request.headers['x-test-role'];
          if (!role) return { status: 401, body: { error: 'sign in' } };
          return { status: 200, body: role === 'receiver' ? { warehouseSettings: 'receiver' } : {} };
        },
        close() {},
      });
    ` };
  },
});

const ENABLED = new Set(['1', 'true', 'yes']);

function envValue(environment, key) {
  return String(environment?.[key] ?? '').trim();
}

/**
 * The public application is self-hosted by default. Hosted OKK Lab behavior
 * is an explicit composition concern, so the default process does not import
 * the Supabase or shared-Postgres adapters at startup.
 */
export function hostedRuntimeEnabled(environment = process.env) {
  return ENABLED.has(envValue(environment, 'SHARED_POSTGRES_API').toLowerCase());
}

/**
 * The OAuth contract test can exercise Fine authentication without opening a
 * database. In real deployments, Fine/Supabase adapters still require the
 * shared hosted runtime opt-in; merely copying those variables into a
 * self-hosted environment must never activate the hosted module graph.
 */
export function hostedAuthEnabled(environment = process.env) {
  return hostedRuntimeEnabled(environment) || envValue(environment, 'NODE_ENV').toLowerCase() === 'test';
}

export function fineAuthConfiguration(environment = process.env) {
  const hosted = hostedAuthEnabled(environment);
  const clientId = hosted ? envValue(environment, 'FINE_LAB_OAUTH_CLIENT_ID') : '';
  const origin = (envValue(environment, 'FINE_OAUTH_ORIGIN') || 'https://id.okkfine.com').replace(/\/$/u, '');
  const internalUrl = hosted ? envValue(environment, 'SUPABASE_INTERNAL_URL').replace(/\/$/u, '') : '';
  const centralStart = hosted ? envValue(environment, 'FINE_OAUTH_CENTRAL_START') : '';
  const directEnabled = hosted && Boolean(clientId && internalUrl);
  return Object.freeze({
    clientId,
    origin,
    internalUrl,
    centralStart,
    directEnabled,
    enabled: hosted && Boolean(centralStart || directEnabled),
  });
}

/**
 * Load the optional authentication implementation only when a deployment has
 * explicitly opted into a hosted identity flow. This keeps the self-hosted
 * package's default module graph local-account/SQLite first.
 */
export async function loadSupabaseContext(environment = process.env) {
  if (!hostedAuthEnabled(environment)) return null;
  return import('../supabase-context.mjs');
}

/**
 * Open the OKK-hosted runtime only for an explicit shared-Postgres deployment.
 * The dynamic import is intentional: self-hosted startup must not require
 * pg, Supabase configuration, or OKK tenant helpers to be present.
 */
export async function openHostedRuntime({ environment = process.env, checkFineSession } = {}) {
  if (!hostedRuntimeEnabled(environment)) return null;
  const { openSharedPostgresRuntime } = await import('../shared-postgres-runtime.mjs');
  return openSharedPostgresRuntime({ env: environment, checkFineSession });
}

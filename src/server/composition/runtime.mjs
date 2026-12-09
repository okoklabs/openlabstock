// PUBLIC_SELF_HOSTED_RUNTIME: this artifact intentionally has no OKK hosted adapters.
function assertSelfHostedOnly(environment = process.env) {
  const enabled = new Set(['1', 'true', 'yes']);
  const hostedMode = String(environment?.SHARED_POSTGRES_API ?? '').trim().toLowerCase();
  if (enabled.has(hostedMode)) {
    throw new Error('This OpenLabStock build supports self-hosted SQLite only; OKK hosted runtime is not included.');
  }
}

export function hostedRuntimeEnabled(environment = process.env) {
  assertSelfHostedOnly(environment);
  return false;
}

export function hostedAuthEnabled(environment = process.env) {
  assertSelfHostedOnly(environment);
  return false;
}

export function fineAuthConfiguration(environment = process.env) {
  assertSelfHostedOnly(environment);
  return Object.freeze({
    clientId: '',
    origin: (String(environment?.FINE_OAUTH_ORIGIN ?? '').trim() || 'https://id.okkfine.com').replace(/\/$/u, ''),
    internalUrl: '',
    centralStart: '',
    directEnabled: false,
    enabled: false,
  });
}

export async function loadSupabaseContext(environment = process.env) {
  assertSelfHostedOnly(environment);
  return null;
}

export async function openHostedRuntime({ environment = process.env } = {}) {
  assertSelfHostedOnly(environment);
  return null;
}

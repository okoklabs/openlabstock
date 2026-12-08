import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fineAuthConfiguration,
  hostedRuntimeEnabled,
  hostedAuthEnabled,
  loadSupabaseContext,
  openHostedRuntime,
} from '../src/server/composition/runtime.mjs';

test('self-hosted defaults keep hosted runtime disabled', async () => {
  const environment = {};
  assert.equal(hostedRuntimeEnabled(environment), false);
  assert.equal(hostedAuthEnabled(environment), false);
  assert.deepEqual(fineAuthConfiguration(environment), {
    clientId: '',
    origin: 'https://id.okkfine.com',
    internalUrl: '',
    centralStart: '',
    directEnabled: false,
    enabled: false,
  });
  assert.equal(await loadSupabaseContext(environment), null);
  assert.equal(await openHostedRuntime({ environment }), null);
});

test('Fine auth bridge is independently opt-in for contract tests', async () => {
  const environment = {
    NODE_ENV: 'test',
    FINE_LAB_OAUTH_CLIENT_ID: 'client',
    SUPABASE_INTERNAL_URL: 'https://supabase.example.test/',
  };
  assert.equal(hostedRuntimeEnabled(environment), false);
  assert.equal(hostedAuthEnabled(environment), true);
  assert.equal(fineAuthConfiguration(environment).enabled, true);
  assert.notEqual(await loadSupabaseContext(environment), null);
  assert.equal(await openHostedRuntime({ environment }), null);
});

test('self-hosted mode ignores hosted Fine configuration unless explicitly enabled', async () => {
  const environment = {
    FINE_LAB_OAUTH_CLIENT_ID: 'accidental-client',
    FINE_OAUTH_ORIGIN: 'https://id.example.test/',
    SUPABASE_INTERNAL_URL: 'https://supabase.example.test/',
    FINE_OAUTH_CENTRAL_START: 'https://okklab.example.test/auth/start',
  };
  assert.deepEqual(fineAuthConfiguration(environment), {
    clientId: '',
    origin: 'https://id.example.test',
    internalUrl: '',
    centralStart: '',
    directEnabled: false,
    enabled: false,
  });
  assert.equal(await loadSupabaseContext(environment), null);
  assert.equal(await openHostedRuntime({ environment }), null);
});

test('hosted runtime is opt-in and configuration is normalized', () => {
  const environment = {
    SHARED_POSTGRES_API: 'true',
    FINE_LAB_OAUTH_CLIENT_ID: 'client',
    FINE_OAUTH_ORIGIN: 'https://id.example.test/',
    SUPABASE_INTERNAL_URL: 'https://supabase.example.test/',
    FINE_OAUTH_CENTRAL_START: 'https://okklab.example.test/auth/start',
  };
  assert.equal(hostedRuntimeEnabled(environment), true);
  assert.deepEqual(fineAuthConfiguration(environment), {
    clientId: 'client',
    origin: 'https://id.example.test',
    internalUrl: 'https://supabase.example.test',
    centralStart: 'https://okklab.example.test/auth/start',
    directEnabled: true,
    enabled: true,
  });
});

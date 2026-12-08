import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash, createHmac } from 'node:crypto';
import { hashPassword } from '../password.mjs';
import {
  openSharedPostgresRuntime,
  resolveSharedTeamId,
  resolveSharedTeamSlug,
  resolveSharedTeamSlugFromHost,
} from '../src/server/shared-postgres-runtime.mjs';

const teamId = '11111111-1111-4111-8111-111111111111';
const actorUserId = '22222222-2222-4222-8222-222222222222';
const secret = 'runtime-test-secret';
const now = 1_800_000_000;

function encode(value) { return Buffer.from(JSON.stringify(value)).toString('base64url'); }
function token() {
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const claims = encode({ sub: actorUserId, role: 'authenticated', aud: 'authenticated', exp: now + 3600, iat: now });
  const body = `${header}.${claims}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}
function fakeStorage() {
  const calls = [];
  return {
    calls,
    async withRead(context, callback) {
      calls.push({ mode: 'read', context });
      return callback({
        async query(sql, values) {
          calls.push({ sql, values });
          if (String(sql).includes('okklab_runtime_team_access')) return { rows: [{ access: { team_id: teamId, team_status: 'active', membership_status: 'active', role: 'inventory', plan_key: 'pro', entitlement_status: 'active' } }] };
          return { rows: [] };
        },
      }, context);
    },
    async withWrite(context, callback) { calls.push({ mode: 'write', context }); return callback({}, context); },
    createCommands() { return { readSettings: async () => ({ team_id: teamId, app_name: 'OpenLabStock' }) }; },
    async close() { calls.push({ mode: 'close' }); },
  };
}

test('shared runtime stays disabled unless explicitly enabled', async () => {
  assert.equal(await openSharedPostgresRuntime({ env: {} }), null);
});

test('requires JWT and PostgreSQL configuration when enabled', async () => {
  await assert.rejects(openSharedPostgresRuntime({ env: { SHARED_POSTGRES_API: '1' } }), (error) => error.code === 'SUPABASE_JWT_SECRET_MISSING');
  await assert.rejects(openSharedPostgresRuntime({ env: { SHARED_POSTGRES_API: '1', SUPABASE_JWT_SECRET: secret } }), (error) => error.code === 'POSTGRES_CONFIG_MISSING');
  await assert.rejects(openSharedPostgresRuntime({
    env: { SHARED_POSTGRES_API: '1', SUPABASE_JWT_SECRET: secret, PGHOST: 'db.internal' },
  }), (error) => error.code === 'POSTGRES_CONFIG_MISSING');
  await assert.rejects(openSharedPostgresRuntime({
    env: {
      SHARED_POSTGRES_API: '1', NODE_ENV: 'production', SUPABASE_JWT_SECRET: secret,
      DATABASE_URL: 'postgresql://db.internal/postgres',
    },
  }), (error) => error.code === 'JWT_BINDING_CONFIG_MISSING');
});

test('fails closed when the shared database contract is not ready', async () => {
  const storage = fakeStorage();
  storage.verifySharedContract = async () => {
    throw Object.assign(new Error('shared schema is incomplete'), { code: 'POSTGRES_SHARED_CONTRACT_NOT_READY' });
  };
  await assert.rejects(openSharedPostgresRuntime({
    env: { SHARED_POSTGRES_API: '1', SUPABASE_JWT_SECRET: secret }, storage,
  }), (error) => error.code === 'POSTGRES_SHARED_CONTRACT_NOT_READY');
});

test('runs the shared provisioner once at startup and supports disabling it', async () => {
  const storage = fakeStorage();
  let runs = 0;
  storage.provisionSharedTeams = async () => { runs += 1; return { status: 'ok', processed: 0, failed: 0, items: [] }; };
  const runtime = await openSharedPostgresRuntime({
    env: { SHARED_POSTGRES_API: '1', SUPABASE_JWT_SECRET: secret }, storage,
  });
  assert.equal(runs, 1);
  await runtime.close();

  const disabledStorage = fakeStorage();
  let disabledRuns = 0;
  disabledStorage.provisionSharedTeams = async () => { disabledRuns += 1; };
  const disabled = await openSharedPostgresRuntime({
    env: { SHARED_POSTGRES_API: '1', SUPABASE_JWT_SECRET: secret, SHARED_POSTGRES_PROVISIONER: '0' },
    storage: disabledStorage,
  });
  assert.equal(disabledRuns, 0);
  await disabled.close();
});

test('resolves team id from a trusted header or query and rejects disagreement', () => {
  assert.equal(resolveSharedTeamId({ headers: { 'x-okk-team-id': teamId }, url: '/' }), teamId);
  assert.equal(resolveSharedTeamId({ headers: {}, url: `/?teamId=${teamId}` }), teamId);
  assert.throws(() => resolveSharedTeamId({ headers: { 'x-okk-team-id': teamId }, url: '/?teamId=33333333-3333-4333-8333-333333333333' }), (error) => error.code === 'TEAM_ID_MISMATCH');
  assert.throws(() => resolveSharedTeamId({ headers: {}, url: '/?teamId=lab-team' }), (error) => error.code === 'TEAM_ID_INVALID');
});

test('normalizes a slug selector without treating it as a tenant id', () => {
  assert.equal(resolveSharedTeamSlug({ headers: { 'x-okk-team-slug': ' Physics-Lab ' }, url: '/' }), 'physics-lab');
  assert.equal(resolveSharedTeamSlug({ headers: {}, url: '/?team_slug=physics-lab' }), 'physics-lab');
  assert.throws(
    () => resolveSharedTeamSlug({ headers: { 'x-okk-team-slug': 'physics-lab' }, url: '/?teamSlug=other-lab' }),
    (error) => error.code === 'TEAM_SELECTOR_MISMATCH',
  );
  assert.throws(() => resolveSharedTeamSlug({ headers: {}, url: '/?teamSlug=bad_slug' }), (error) => error.code === 'TEAM_SLUG_INVALID');
});

test('derives a shared team slug only from a direct okklab.com subdomain', () => {
  assert.equal(resolveSharedTeamSlugFromHost({ headers: { host: 'physics-lab.okklab.com' } }), 'physics-lab');
  assert.equal(resolveSharedTeamSlugFromHost({ headers: { host: 'physics-lab.okklab.com:443' } }), 'physics-lab');
  assert.equal(resolveSharedTeamSlugFromHost({ headers: { host: 'okklab.com' } }), '');
  assert.equal(resolveSharedTeamSlugFromHost({ headers: { host: 'www.okklab.com' } }), '');
  assert.equal(resolveSharedTeamSlugFromHost({ headers: { host: 'admin.okklab.com' } }), '');
  assert.equal(resolveSharedTeamSlugFromHost({ headers: { host: 'a.physics-lab.okklab.com' } }), '');
  assert.equal(resolveSharedTeamSlugFromHost({ headers: { host: 'physics-lab.example.com' } }), '');
});

test('resolves a slug to a UUID only through the authenticated database resolver', async () => {
  const storage = fakeStorage();
  const originalWithRead = storage.withRead;
  storage.withRead = async (context, callback) => originalWithRead.call(storage, context, async (client, resolved) => {
    const wrappedClient = {
      async query(sql, values) {
        if (String(sql).includes('okklab_runtime_team_access_by_slug')) {
          return { rows: [{ access: { team_id: teamId, team_status: 'active', membership_status: 'active', role: 'inventory', plan_key: 'pro', entitlement_status: 'active' } }] };
        }
        return client.query(sql, values);
      },
    };
    return callback(wrappedClient, resolved);
  });
  const runtime = await openSharedPostgresRuntime({
    env: { SHARED_POSTGRES_API: 'true', SUPABASE_JWT_SECRET: secret },
    storage,
  });
  assert.equal(await runtime.resolveTeamIdFromSlug({ teamSlug: 'physics-lab', actorUserId }), teamId);
  await assert.rejects(runtime.resolveTeamIdFromSlug({ teamSlug: 'bad_slug', actorUserId }), (error) => error.code === 'TEAM_ACCESS_ARGUMENT_INVALID');
  await runtime.close();
});

test('shared runtime accepts a slug selector only through the authenticated handler path', async () => {
  const storage = fakeStorage();
  const originalWithRead = storage.withRead;
  storage.withRead = async (context, callback) => originalWithRead.call(storage, context, async (client, resolved) => {
    const wrappedClient = {
      async query(sql, values) {
        if (String(sql).includes('okklab_runtime_team_access_by_slug')) {
          return { rows: [{ access: { team_id: teamId, team_status: 'active', membership_status: 'active', role: 'inventory', plan_key: 'pro', entitlement_status: 'active' } }] };
        }
        return client.query(sql, values);
      },
    };
    return callback(wrappedClient, resolved);
  });
  const runtime = await openSharedPostgresRuntime({
    env: { SHARED_POSTGRES_API: 'true', SUPABASE_JWT_SECRET: secret },
    storage,
  });
  const request = {
    method: 'GET', url: '/api/shared/settings?team_slug=physics-lab',
    headers: { authorization: `Bearer ${token()}`, 'x-okk-team-slug': 'physics-lab' },
    socket: { remoteAddress: '127.0.0.1' },
  };
  const result = await runtime.handle(request, { teamSlug: 'physics-lab' });
  assert.equal(result.status, 200);
  assert.equal(result.body.settings.team_id, teamId);
  await runtime.close();
});

test('composes runtime resolver and shared API with one tenant context', async () => {
  const storage = fakeStorage();
  const runtime = await openSharedPostgresRuntime({
    env: { SHARED_POSTGRES_API: 'true', SUPABASE_JWT_SECRET: secret },
    storage,
  });
  const request = { method: 'GET', url: '/api/shared/settings', headers: { authorization: `Bearer ${token()}`, 'x-okk-team-id': teamId }, socket: { remoteAddress: '127.0.0.1' } };
  const result = await runtime.handle(request, { teamId });
  assert.equal(result.status, 200);
  assert.equal(result.body.settings.team_id, teamId);
  assert.equal(storage.calls.filter((call) => call.mode === 'read').length, 2);
  await runtime.close();
  assert.equal(storage.calls.at(-1).mode, 'close');
});

test('local session resolver preserves the actor id and database expiry', async () => {
  const storage = fakeStorage();
  storage.resolveLabTeamId = async () => teamId;
  storage.resolveLabSession = async () => ({
    actor_user_id: actorUserId,
    team_status: 'active',
    membership_status: 'active',
    role: 'member',
    plan_key: 'pro',
    entitlement_status: 'active',
    expires_at: '2030-01-01T00:00:00.000Z',
  });
  const runtime = await openSharedPostgresRuntime({
    env: { SHARED_POSTGRES_API: 'true', SUPABASE_JWT_SECRET: secret, OKKLAB_LOCAL_AUTH_MODE: 'lab' },
    storage,
  });
  const result = await runtime.resolveLabSession({ teamSlug: 'physics-lab', teamId, token: 'local_token' });
  assert.equal(result.actorUserId, actorUserId);
  assert.equal(result.expiresAt, '2030-01-01T00:00:00.000Z');
  assert.equal(result.access.role, 'member');
  await runtime.close();
});

test('an unavailable team denies inventory and sign-in but can revoke a local session', async (t) => {
  const storage = fakeStorage();
  const teamSlug = 'physics-lab';
  const localToken = 'fixture_token';
  const revocations = [];
  storage.resolveLabTeamId = async () => null;
  storage.resolveLocalTeamId = async (slug) => slug === teamSlug ? teamId : null;
  storage.revokeLocalSession = async (...args) => revocations.push(args);
  const runtime = await openSharedPostgresRuntime({
    env: { SHARED_POSTGRES_API: 'true', SUPABASE_JWT_SECRET: secret, OKKLAB_LOCAL_AUTH_MODE: 'either' },
    storage,
  });
  t.after(() => runtime.close());

  const request = {
    method: 'GET', url: '/api/shared/settings',
    headers: { cookie: `__Host-okk-lab-session=${localToken}` },
  };
  assert.equal((await runtime.handle(request, { teamSlug })).status, 403);
  await assert.rejects(runtime.localLogin({ teamSlug }), { statusCode: 403, code: 'TEAM_ACCESS_DENIED' });
  await assert.rejects(runtime.localAuthStatus({ teamSlug, token: localToken }), { statusCode: 403 });
  assert.equal(storage.calls.length, 0);

  await runtime.localLogout({ teamSlug: 'unknown-team', token: localToken });
  await runtime.localLogout({ teamSlug, token: localToken });
  assert.deepEqual(revocations, [[teamId, createHash('sha256').update(localToken).digest()]]);

  storage.resolveLabTeamId = async () => { throw new Error('database unavailable'); };
  assert.equal((await runtime.handle(request, { teamSlug })).status, 500);
});


test('local login issues a token only after the database accepts the verified credentials', async (t) => {
  const originalPassword = hashPassword('old-pass-123');
  const replacementPassword = hashPassword('new-pass-123');
  let account = {
    id: actorUserId, team_id: teamId, username: 'member', name: 'Member', note: '', role: 'member',
    group_id: randomUUID(), active: true, is_owner: false,
    salt: originalPassword.salt, password_hash: originalPassword.passwordHash, last_login_at: null,
  };
  const storage = fakeStorage();
  storage.resolveLocalTeamId = async (slug) => {
    assert.equal(slug, 'physics-lab');
    return teamId;
  };
  storage.resolveLocalAccountForLogin = async () => ({ ...account });
  const finalizations = [];
  storage.completeLocalLogin = async (resolvedTeamId, verifiedAccount, tokenHash, options) => {
    assert.equal(resolvedTeamId, teamId);
    assert.equal(verifiedAccount.id, actorUserId);
    assert.equal(verifiedAccount.username, 'member');
    assert.equal(tokenHash.length, 32);
    assert.match(options.requestId, /^[0-9a-f-]{36}$/iu);
    finalizations.push({ verifiedAccount, tokenHash, options });
    if (finalizations.length === 1) {
      account = { ...account, salt: replacementPassword.salt, password_hash: replacementPassword.passwordHash };
      assert.equal(verifiedAccount.password_hash, originalPassword.passwordHash);
      return null;
    }
    assert.equal(verifiedAccount.password_hash, replacementPassword.passwordHash);
    return { ...account, name: 'Updated member', last_login_at: '2026-12-02T05:00:00.000Z' };
  };

  const runtime = await openSharedPostgresRuntime({
    env: { SHARED_POSTGRES_API: 'true', SUPABASE_JWT_SECRET: secret, OKKLAB_LOCAL_AUTH_MODE: 'lab' },
    storage,
  });
  t.after(() => runtime.close());

  const invalidLogin = await runtime.localLogin({ teamSlug: 'physics-lab', username: 'member', password: 'invalid' });
  assert.equal(invalidLogin, null);
  assert.equal(finalizations.length, 0);

  const stalePasswordLogin = await runtime.localLogin({ teamSlug: 'physics-lab', username: 'member', password: 'old-pass-123' });
  assert.equal(stalePasswordLogin, null);
  assert.equal(finalizations.length, 1);

  const currentPasswordLogin = await runtime.localLogin({ teamSlug: 'physics-lab', username: 'member', password: 'new-pass-123' });
  assert.equal(finalizations.length, 2);
  assert.equal(currentPasswordLogin.user.username, 'member');
  assert.equal(currentPasswordLogin.user.name, 'Updated member');
  assert.deepEqual(finalizations[1].tokenHash, createHash('sha256').update(currentPasswordLogin.token).digest());
  assert.equal(finalizations[1].options.expiresAt, currentPasswordLogin.expiresAt.toISOString());
});

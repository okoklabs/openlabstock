import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { handleSharedPostgresRequest } from '../src/server/shared-postgres-handler.mjs';

const secret = 'shared-handler-test-secret';
const actorUserId = '11111111-1111-4111-8111-111111111111';
const teamId = '22222222-2222-4222-8222-222222222222';
const materialId = '33333333-3333-4333-8333-333333333333';
const now = 1_800_000_000;

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function token(role = 'authenticated') {
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const claims = encode({ sub: actorUserId, role, aud: 'authenticated', exp: now + 3600, iat: now });
  const body = `${header}.${claims}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

function request(method, path, headers = {}) {
  return {
    method,
    url: path,
    headers: { authorization: `Bearer ${token()}`, ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

function requestWithToken(method, path, jwt, headers = {}) {
  return {
    method,
    url: path,
    headers: { authorization: `Bearer ${jwt}`, ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

function storageFor(commands) {
  const calls = [];
  return {
    calls,
    async withRead(context, callback) {
      calls.push({ mode: 'read', context });
      return callback({}, context);
    },
    async withWrite(context, callback) {
      calls.push({ mode: 'write', context });
      return callback({}, context);
    },
    createCommands() { return commands; },
  };
}

const access = async ({ teamId: resolvedTeam, actorUserId: resolvedActor }) => ({
  team_id: resolvedTeam,
  team_status: 'active',
  membership_status: 'active',
  role: 'inventory',
  plan_key: 'pro',
  entitlement_status: 'active',
  actor_user_id: resolvedActor,
});

test('composes authentication, team resolution and a tenant-scoped read', async () => {
  const storage = storageFor({ readSettings: async () => ({ team_id: teamId, app_name: 'OpenLabStock' }) });
  const result = await handleSharedPostgresRequest({
    request: request('GET', '/api/shared/settings'), teamId, storage, resolveTeamAccess: access,
    jwtOptions: { secret, audience: 'authenticated', now: now * 1000 },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.settings.team_id, teamId);
  assert.equal(storage.calls[0].context.tenantId, teamId);
  assert.equal(storage.calls[0].context.actorUserId, actorUserId);
});

test('resolves a team slug after authentication and keeps the resolved tenant in storage context', async () => {
  let slugInput;
  const storage = storageFor({ readSettings: async () => ({ team_id: teamId, app_name: 'OpenLabStock' }) });
  const result = await handleSharedPostgresRequest({
    request: request('GET', '/api/shared/settings', { 'x-okk-team-slug': 'physics-lab' }),
    teamSlug: 'physics-lab',
    storage,
    resolveTeamIdFromSlug: async (input) => {
      slugInput = input;
      return teamId;
    },
    resolveTeamAccess: access,
    jwtOptions: { secret, audience: 'authenticated', now: now * 1000 },
  });
  assert.equal(result.status, 200);
  assert.equal(slugInput.actorUserId, actorUserId);
  assert.equal(result.body.settings.team_id, teamId);
  assert.equal(storage.calls[0].context.tenantId, teamId);
});

test('does not accept a slug without a server-side resolver', async () => {
  const storage = storageFor({ readSettings: async () => ({}) });
  const result = await handleSharedPostgresRequest({
    request: request('GET', '/api/shared/settings'), teamSlug: 'physics-lab', storage,
    resolveTeamAccess: access, jwtOptions: { secret, now: now * 1000 },
  });
  assert.deepEqual(result, { status: 500, body: { error: '共享库存服务暂时不可用' } });
  assert.equal(storage.calls.length, 0);
});

test('removes top-level tenant fields before handing body to commands', async () => {
  let received;
  const storage = storageFor({ createMaterial: async (body) => { received = body; return { id: materialId, name: body.name }; } });
  const result = await handleSharedPostgresRequest({
    request: request('POST', '/api/shared/materials'), teamId, storage, resolveTeamAccess: access,
    jwtOptions: { secret, now: now * 1000 },
    body: { name: 'Buffer', unit: 'mL', teamId: 'different-team', tenantId: 'different-tenant' },
  });
  assert.equal(result.status, 201);
  assert.equal(received.name, 'Buffer');
  assert.equal(Object.hasOwn(received, 'teamId'), false);
  assert.equal(Object.hasOwn(received, 'tenantId'), false);
});

test('returns authentication and access errors before storage access', async () => {
  const storage = storageFor({ readSettings: async () => ({}) });
  const missing = await handleSharedPostgresRequest({
    request: { method: 'GET', url: '/api/shared/settings', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
    teamId, storage, resolveTeamAccess: access, jwtOptions: { secret, now: now * 1000 },
  });
  const denied = await handleSharedPostgresRequest({
    request: request('GET', '/api/shared/settings'), teamId, storage,
    resolveTeamAccess: async () => ({ team_status: 'active', membership_status: 'removed', role: 'member', plan_key: 'preview', entitlement_status: 'preview' }),
    jwtOptions: { secret, now: now * 1000 },
  });
  assert.equal(missing.status, 401);
  assert.equal(denied.status, 403);
  assert.equal(storage.calls.length, 0);
});

test('rejects Supabase service-role tokens before resolving a tenant', async () => {
  const storage = storageFor({ readSettings: async () => ({}) });
  const serviceToken = (() => {
    const header = encode({ alg: 'HS256', typ: 'JWT' });
    const claims = encode({ sub: actorUserId, role: 'service_role', aud: 'authenticated', exp: now + 3600, iat: now });
    const body = `${header}.${claims}`;
    return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
  })();
  const result = await handleSharedPostgresRequest({
    request: requestWithToken('GET', '/api/shared/settings', serviceToken),
    teamId, storage, resolveTeamAccess: access,
    jwtOptions: { secret, now: now * 1000 },
  });
  assert.equal(result.status, 401);
  assert.equal(storage.calls.length, 0);
});

test('hides resolver and database failures', async () => {
  const storage = storageFor({ readSettings: async () => { throw new Error('database password'); } });
  const database = await handleSharedPostgresRequest({
    request: request('GET', '/api/shared/settings'), teamId, storage, resolveTeamAccess: access,
    jwtOptions: { secret, now: now * 1000 },
  });
  const resolver = await handleSharedPostgresRequest({
    request: request('GET', '/api/shared/settings'), teamId, storage,
    resolveTeamAccess: async () => { throw new Error('private resolver failure'); },
    jwtOptions: { secret, now: now * 1000 },
  });
  assert.deepEqual(database, { status: 500, body: { error: '共享库存服务暂时不可用' } });
  assert.deepEqual(resolver, { status: 500, body: { error: '共享库存服务暂时不可用' } });
});

test('uses the socket address unless the caller explicitly trusts forwarded headers', async () => {
  let received;
  const storage = storageFor({ readSettings: async () => ({}) });
  const resolver = async (input) => { received = input; return access(input); };
  await handleSharedPostgresRequest({
    request: request('GET', '/api/shared/settings', { 'x-forwarded-for': '198.51.100.2, 10.0.0.1' }),
    teamId, storage, resolveTeamAccess: resolver, jwtOptions: { secret, now: now * 1000 },
  });
  assert.equal(received.actorUserId, actorUserId);
  const trusted = storageFor({ readSettings: async () => ({}) });
  await handleSharedPostgresRequest({
    request: request('GET', '/api/shared/settings', { 'x-forwarded-for': '198.51.100.2, 10.0.0.1' }),
    teamId, storage: trusted, resolveTeamAccess: resolver, trustProxy: true,
    jwtOptions: { secret, now: now * 1000 },
  });
  assert.equal(received.actorUserId, actorUserId);
});

test('supports team-local sessions while Fine remains the default auth path', async () => {
  const storage = storageFor({ readSettings: async () => ({ team_id: teamId, app_name: 'OpenLabStock' }) });
  let sessionInput;
  const result = await handleSharedPostgresRequest({
    request: {
      method: 'GET',
      url: '/api/shared/settings',
      headers: { cookie: '__Host-okk-lab-session=local_session_token_123' },
      socket: { remoteAddress: '127.0.0.1' },
    },
    teamSlug: 'physics-lab',
    storage,
    localAuthMode: 'lab',
    resolveLabTeamId: async ({ teamSlug }) => {
      assert.equal(teamSlug, 'physics-lab');
      return teamId;
    },
    resolveLabSession: async (input) => {
      sessionInput = input;
      return {
        actor_user_id: actorUserId,
        team_status: 'active', membership_status: 'active', role: 'admin',
        plan_key: 'pro', entitlement_status: 'active',
        expires_at: new Date((now + 1200) * 1000).toISOString(),
      };
    },
    jwtOptions: { secret, now: now * 1000 },
  });
  assert.equal(result.status, 200);
  assert.equal(sessionInput.teamId, teamId);
  assert.equal(sessionInput.token, 'local_session_token_123');
  assert.equal(storage.calls[0].context.actorUserId, actorUserId);
});

test('either auth mode falls back to Fine when the local cookie is absent', async () => {
  const storage = storageFor({ readSettings: async () => ({ team_id: teamId, app_name: 'OpenLabStock' }) });
  let localCalled = false;
  const result = await handleSharedPostgresRequest({
    request: request('GET', '/api/shared/settings'),
    teamId,
    storage,
    localAuthMode: 'either',
    resolveLabSession: async () => { localCalled = true; return null; },
    resolveTeamAccess: async (input) => ({ ...(await access(input)), role: 'owner' }),
    jwtOptions: { secret, now: now * 1000 },
  });
  assert.equal(result.status, 200);
  assert.equal(localCalled, false);
  assert.equal(storage.calls[0].context.authMode, 'fine-owner');
});

test('either auth mode rejects a Fine member without a local session', async () => {
  const storage = storageFor({ readSettings: async () => ({ team_id: teamId, app_name: 'OpenLabStock' }) });
  const result = await handleSharedPostgresRequest({
    request: request('GET', '/api/shared/settings'),
    teamId,
    storage,
    localAuthMode: 'either',
    resolveTeamAccess: access,
    jwtOptions: { secret, now: now * 1000 },
  });
  assert.equal(result.status, 403);
  assert.equal(storage.calls.length, 0);
});


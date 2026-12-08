import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import {
  DEFAULT_ENTITLEMENT_STATUSES,
  SupabaseContextError,
  resolveLabSessionStorageContext,
  resolveSupabaseStorageContext,
  verifySupabaseJwt,
} from '../src/server/supabase-context.mjs';

const secret = 'test-only-supabase-secret';
const actorUserId = '11111111-1111-4111-8111-111111111111';
const teamId = '22222222-2222-4222-8222-222222222222';
const now = 1_800_000_000;

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function token(claims = {}, header = {}) {
  const encodedHeader = encode({ alg: 'HS256', typ: 'JWT', ...header });
  const encodedClaims = encode({
    sub: actorUserId,
    role: 'authenticated',
    aud: 'authenticated',
    exp: now + 3600,
    iat: now,
    ...claims,
  });
  const body = `${encodedHeader}.${encodedClaims}`;
  const signature = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function headers(jwt, extra = {}) {
  return { authorization: `Bearer ${jwt}`, ...extra };
}

test('verifies Supabase HS256 access tokens and returns normalized claims', () => {
  const claims = verifySupabaseJwt(token({ iss: 'https://example.supabase.co/auth/v1' }), {
    secret,
    issuer: 'https://example.supabase.co/auth/v1',
    audience: 'authenticated',
    now,
  });
  assert.equal(claims.sub, actorUserId);
  assert.equal(claims.role, 'authenticated');
});

test('rejects expired, service-role, wrong-audience, and tampered tokens', () => {
  assert.throws(() => verifySupabaseJwt(token({ exp: now - 120 }), { secret, now }), (error) => error.code === 'JWT_EXPIRED');
  assert.throws(() => verifySupabaseJwt(token({ role: 'service_role' }), { secret, now }), (error) => error.code === 'JWT_INVALID');
  assert.throws(() => verifySupabaseJwt(token({ aud: 'anon' }), { secret, audience: 'authenticated', now }), (error) => error.code === 'JWT_INVALID');
  const tampered = `${token()}.x`;
  assert.throws(() => verifySupabaseJwt(tampered, { secret, now }), (error) => error.code === 'JWT_INVALID');
});

test('resolves an active team into a StorageContext and preserves request identity', async () => {
  const requestId = randomUUID();
  let resolverInput;
  const result = await resolveSupabaseStorageContext({
    headers: headers(token(), { 'x-request-id': requestId }),
    teamId,
    sourceIp: '203.0.113.7',
    secret,
    now: now * 1000,
    resolveTeamAccess: async (input) => {
      resolverInput = input;
      return {
        team_status: 'active',
        membership_status: 'active',
        role: 'inventory',
        plan_key: 'pro',
        entitlement_status: 'active',
        expires_at: new Date((now + 1200) * 1000).toISOString(),
      };
    },
  });
  assert.equal(result.context.tenantId, teamId);
  assert.equal(result.context.actorUserId, actorUserId);
  assert.equal(result.context.requestId, requestId);
  assert.equal(result.context.sourceIp, '203.0.113.7');
  assert.equal(resolverInput.teamId, teamId);
  assert.equal(resolverInput.actorUserId, actorUserId);
  assert.equal(result.access.role, 'inventory');
});

test('resolves a slug to a tenant only after the JWT actor is verified', async () => {
  let slugResolverInput;
  let accessResolverInput;
  const result = await resolveSupabaseStorageContext({
    headers: headers(token()),
    secret,
    now: now * 1000,
    resolveTeamId: async (input) => {
      slugResolverInput = input;
      return teamId;
    },
    resolveTeamAccess: async (input) => {
      accessResolverInput = input;
      return {
        team_id: teamId,
        team_status: 'active', membership_status: 'active', role: 'inventory',
        plan_key: 'pro', entitlement_status: 'active',
      };
    },
  });
  assert.equal(result.context.tenantId, teamId);
  assert.equal(slugResolverInput.actorUserId, actorUserId);
  assert.equal(accessResolverInput.teamId, teamId);
  assert.equal(accessResolverInput.actorUserId, actorUserId);

  let called = false;
  await assert.rejects(resolveSupabaseStorageContext({
    headers: headers(token({ exp: now - 120 })), secret, now: now * 1000,
    resolveTeamId: async () => { called = true; return teamId; },
    resolveTeamAccess: async () => ({
      team_id: teamId, team_status: 'active', membership_status: 'active', role: 'inventory',
      plan_key: 'pro', entitlement_status: 'active',
    }),
  }), (error) => error.code === 'JWT_EXPIRED');
  assert.equal(called, false);
});

test('denies inactive membership and expired entitlement before storage access', async () => {
  const base = {
    headers: headers(token()),
    teamId,
    secret,
    now: now * 1000,
    resolveTeamAccess: async () => ({
      team_status: 'active',
      membership_status: 'removed',
      role: 'member',
      plan_key: 'preview',
      entitlement_status: 'preview',
    }),
  };
  await assert.rejects(resolveSupabaseStorageContext(base), (error) => error instanceof SupabaseContextError && error.code === 'TEAM_ACCESS_DENIED');
  await assert.rejects(resolveSupabaseStorageContext({
    ...base,
    resolveTeamAccess: async () => ({
      team_status: 'active', membership_status: 'active', role: 'member', plan_key: 'pro',
      entitlement_status: 'active', expires_at: new Date((now - 1) * 1000).toISOString(),
    }),
  }), (error) => error.code === 'TEAM_ACCESS_EXPIRED');
});

test('requires a plan for gated operations and generates a safe request id', async () => {
  const result = await resolveSupabaseStorageContext({
    headers: headers(token(), { 'x-request-id': 'client-controlled' }),
    teamId,
    sourceIp: '',
    secret,
    now: now * 1000,
    requiredPlan: 'pro',
    allowedEntitlementStatuses: DEFAULT_ENTITLEMENT_STATUSES,
    resolveTeamAccess: async () => ({
      team_status: 'active', membership_status: 'active', role: 'admin', plan_key: 'pro', entitlement_status: 'active',
    }),
  });
  assert.match(result.context.requestId, /^[0-9a-f-]{36}$/i);
  assert.equal(result.context.sourceIp, 'unknown');
  await assert.rejects(resolveSupabaseStorageContext({
    headers: headers(token()), teamId, secret, now: now * 1000, requiredPlan: 'pro',
    resolveTeamAccess: async () => ({
      team_status: 'active', membership_status: 'active', role: 'member', plan_key: 'preview', entitlement_status: 'preview',
    }),
  }), (error) => error.code === 'TEAM_PLAN_REQUIRED');
});

test('requires a resolver and rejects malformed authorization', async () => {
  await assert.rejects(resolveSupabaseStorageContext({ teamId, secret }), (error) => error.code === 'TEAM_ACCESS_RESOLVER_MISSING');
  await assert.rejects(resolveSupabaseStorageContext({
    teamId, secret, resolveTeamAccess: async () => null,
  }), (error) => error.code === 'AUTHORIZATION_REQUIRED');
});

test('resolves a team-local session cookie into the shared storage context', async () => {
  let resolverInput;
  const result = await resolveLabSessionStorageContext({
    headers: {
      cookie: '__Host-okk-lab-session=local_session_token_123',
      'x-request-id': 'not-a-uuid',
    },
    cookieName: '__Host-okk-lab-session',
    teamId,
    sourceIp: '198.51.100.9',
    now: now * 1000,
    resolveSession: async (input) => {
      resolverInput = input;
      return {
        actor_user_id: actorUserId,
        team_status: 'active',
        membership_status: 'active',
        role: 'admin',
        plan_key: 'pro',
        entitlement_status: 'active',
        expires_at: new Date((now + 1200) * 1000).toISOString(),
      };
    },
  });
  assert.equal(result.context.tenantId, teamId);
  assert.equal(result.context.actorUserId, actorUserId);
  assert.equal(result.context.sourceIp, '198.51.100.9');
  assert.equal(result.access.role, 'admin');
  assert.equal(resolverInput.teamId, teamId);
  assert.equal(resolverInput.token, 'local_session_token_123');
});

test('requires a valid local session and refuses expired local sessions', async () => {
  await assert.rejects(resolveLabSessionStorageContext({
    headers: {}, teamId, now: now * 1000, resolveSession: async () => null,
  }), (error) => error.code === 'LAB_SESSION_INVALID');
  await assert.rejects(resolveLabSessionStorageContext({
    headers: { cookie: 'okk=bad value' }, cookieName: 'okk', teamId, now: now * 1000,
    resolveSession: async () => ({
      actor_user_id: actorUserId, team_status: 'active', membership_status: 'active', role: 'member',
      plan_key: 'pro', entitlement_status: 'active', expires_at: new Date((now - 1) * 1000).toISOString(),
    }),
  }), (error) => error.code === 'LAB_SESSION_INVALID');
  await assert.rejects(resolveLabSessionStorageContext({
    headers: { cookie: 'okk=local_session_token_123' }, cookieName: 'okk', teamId, now: now * 1000,
    resolveSession: async () => ({
      actor_user_id: actorUserId, team_status: 'active', membership_status: 'active', role: 'member',
      plan_key: 'pro', entitlement_status: 'active', expires_at: new Date((now - 1) * 1000).toISOString(),
    }),
  }), (error) => error.code === 'LAB_SESSION_EXPIRED');
});

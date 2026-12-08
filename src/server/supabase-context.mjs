import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { validateStorageContext } from '../storage/port.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_ROLES = Object.freeze(['owner', 'admin', 'inventory', 'member', 'viewer']);
const DEFAULT_ENTITLEMENT_STATUSES = Object.freeze(['preview', 'pending_payment', 'active']);

export class SupabaseContextError extends Error {
  constructor(code, message, statusCode = 401) {
    super(message);
    this.name = 'SupabaseContextError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const wanted = name.toLowerCase();
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === wanted);
  const value = key == null ? '' : headers[key];
  return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');
}

function cookieValue(headers, name) {
  const raw = headerValue(headers, 'cookie');
  const wanted = String(name ?? '').trim();
  if (!raw || !wanted) return '';
  for (const part of raw.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    const key = part.slice(0, separator).trim();
    if (key !== wanted) continue;
    return part.slice(separator + 1).trim();
  }
  return '';
}

function base64UrlDecode(value, field) {
  try {
    const normalized = String(value).replaceAll('-', '+').replaceAll('_', '/').padEnd(Math.ceil(String(value).length / 4) * 4, '=');
    return Buffer.from(normalized, 'base64');
  } catch {
    throw new SupabaseContextError('JWT_INVALID', `${field} is invalid`);
  }
}

function parseJsonPart(value, field) {
  const body = base64UrlDecode(value, field);
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object required');
    return parsed;
  } catch {
    throw new SupabaseContextError('JWT_INVALID', `${field} is invalid`);
  }
}

function safeEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function expectedAudienceMatches(actual, expected) {
  if (expected == null || expected === '') return true;
  const expectedValues = Array.isArray(expected) ? expected.map(String) : [String(expected)];
  const actualValues = Array.isArray(actual) ? actual.map(String) : [String(actual ?? '')];
  return expectedValues.some((value) => actualValues.includes(value));
}

function resolveExpected(options, key, environmentKey) {
  if (options[key] !== undefined) return options[key];
  return process.env[environmentKey] || undefined;
}

function verifyNumericClaim(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new SupabaseContextError('JWT_INVALID', `${name} is invalid`);
  }
  return value;
}

function normalizeUuid(value, field, code = 'TEAM_CONTEXT_INVALID') {
  const result = String(value ?? '').trim();
  if (!UUID.test(result)) throw new SupabaseContextError(code, `${field} must be a UUID`, 400);
  return result;
}

function normalizeRequestId(value) {
  const candidate = String(value ?? '').trim();
  return UUID.test(candidate) ? candidate : randomUUID();
}

function normalizeSourceIp(value) {
  const result = String(value ?? '').trim();
  if (!result || result.length > 128 || /[\u0000-\u001f\u007f]/u.test(result)) return 'unknown';
  return result;
}

function normalizeLabSessionToken(value) {
  const token = String(value ?? '').trim();
  if (!token || token.length > 256 || !/^[a-zA-Z0-9_-]+$/u.test(token)) {
    throw new SupabaseContextError('LAB_SESSION_INVALID', 'Lab session is invalid');
  }
  return token;
}

function normalizeLabSession(session) {
  if (!session || typeof session !== 'object' || Array.isArray(session)) {
    throw new SupabaseContextError('LAB_SESSION_INVALID', 'Lab session is invalid');
  }
  const actorUserId = normalizeUuid(session.actorUserId ?? session.userId ?? session.actor_user_id ?? session.user_id, 'Lab user id', 'LAB_SESSION_INVALID');
  const expiresAtValue = session.expiresAt ?? session.expires_at;
  const expiresAt = typeof expiresAtValue === 'number' ? expiresAtValue : Date.parse(String(expiresAtValue ?? ''));
  if (!Number.isFinite(expiresAt)) throw new SupabaseContextError('LAB_SESSION_INVALID', 'Lab session expiry is invalid');
  return {
    actorUserId,
    expiresAt,
    access: session.access ?? session,
    raw: session,
  };
}

function normalizeAccess(access) {
  if (!access || typeof access !== 'object' || Array.isArray(access)) return null;
  return {
    teamStatus: String(access.teamStatus ?? access.team_status ?? '').trim().toLowerCase(),
    membershipStatus: String(access.membershipStatus ?? access.membership_status ?? '').trim().toLowerCase(),
    role: String(access.role ?? '').trim().toLowerCase(),
    planKey: String(access.planKey ?? access.plan_key ?? '').trim().toLowerCase(),
    entitlementStatus: String(access.entitlementStatus ?? access.entitlement_status ?? '').trim().toLowerCase(),
    expiresAt: access.expiresAt ?? access.expires_at ?? null,
    raw: access,
  };
}

function assertAccess(access, { allowedRoles, requiredPlan, now, allowedEntitlementStatuses }) {
  const normalized = normalizeAccess(access);
  if (!normalized
    || normalized.teamStatus !== 'active'
    || normalized.membershipStatus !== 'active'
    || !allowedRoles.includes(normalized.role)
    || !normalized.planKey
    || !allowedEntitlementStatuses.includes(normalized.entitlementStatus)) {
    throw new SupabaseContextError('TEAM_ACCESS_DENIED', 'team access is unavailable', 403);
  }
  if (normalized.expiresAt != null) {
    const expiresAt = Date.parse(String(normalized.expiresAt));
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      throw new SupabaseContextError('TEAM_ACCESS_EXPIRED', 'team entitlement has expired', 403);
    }
  }
  if (requiredPlan != null) {
    const plans = Array.isArray(requiredPlan) ? requiredPlan.map((value) => String(value).toLowerCase()) : [String(requiredPlan).toLowerCase()];
    if (!plans.includes(normalized.planKey)) {
      throw new SupabaseContextError('TEAM_PLAN_REQUIRED', 'team plan does not include this operation', 403);
    }
  }
  return normalized;
}

/**
 * Verify one Supabase access token with the local HS256 signing secret.
 * The worker must provide SUPABASE_JWT_SECRET and should also provide issuer
 * and audience in production. No service-role token is accepted here.
 */
export function verifySupabaseJwt(token, options = {}) {
  const value = String(token ?? '').trim();
  const parts = value.split('.');
  if (parts.length !== 3 || parts.some((part) => !part)) {
    throw new SupabaseContextError('JWT_INVALID', 'authorization token is invalid');
  }
  const header = parseJsonPart(parts[0], 'JWT header');
  const claims = parseJsonPart(parts[1], 'JWT claims');
  if (header.alg !== 'HS256' || (header.typ != null && String(header.typ).toUpperCase() !== 'JWT')) {
    throw new SupabaseContextError('JWT_INVALID', 'authorization token algorithm is not allowed');
  }
  if (String(claims.role ?? '') === 'service_role') {
    throw new SupabaseContextError('JWT_INVALID', 'service-role tokens are not accepted', 401);
  }
  const secret = String(options.secret ?? process.env.SUPABASE_JWT_SECRET ?? '');
  if (!secret) throw new SupabaseContextError('JWT_SECRET_MISSING', 'Supabase JWT secret is not configured', 500);
  const expected = createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
  const supplied = base64UrlDecode(parts[2], 'JWT signature');
  if (!safeEqual(expected, supplied)) throw new SupabaseContextError('JWT_INVALID', 'authorization token signature is invalid');

  const now = Number(options.now ?? Math.floor(Date.now() / 1000));
  const skew = Number(options.clockSkewSeconds ?? 30);
  if (!Number.isFinite(now) || !Number.isFinite(skew) || skew < 0 || skew > 600) {
    throw new SupabaseContextError('JWT_OPTIONS_INVALID', 'JWT clock options are invalid', 500);
  }
  const exp = verifyNumericClaim(claims.exp, 'JWT exp');
  if (exp <= now - skew) throw new SupabaseContextError('JWT_EXPIRED', 'authorization token has expired');
  if (claims.nbf != null && verifyNumericClaim(claims.nbf, 'JWT nbf') > now + skew) {
    throw new SupabaseContextError('JWT_NOT_ACTIVE', 'authorization token is not active');
  }
  const issuer = resolveExpected(options, 'issuer', 'SUPABASE_JWT_ISSUER');
  const allowedIssuers = issuer == null ? [] : String(issuer).split(',').map((value) => value.trim()).filter(Boolean);
  const actualIssuer = String(claims.iss ?? '');
  const issuerMayBeMissing = allowedIssuers.includes('optional');
  if (allowedIssuers.length > 0 && !allowedIssuers.includes(actualIssuer) && !(issuerMayBeMissing && !actualIssuer)) {
    throw new SupabaseContextError('JWT_INVALID', 'authorization token issuer is invalid');
  }
  const audience = resolveExpected(options, 'audience', 'SUPABASE_JWT_AUDIENCE');
  if (!expectedAudienceMatches(claims.aud, audience)) throw new SupabaseContextError('JWT_INVALID', 'authorization token audience is invalid');
  const role = String(claims.role ?? '').trim().toLowerCase();
  const allowedJwtRoles = (options.allowedJwtRoles ?? ['authenticated']).map((entry) => String(entry).toLowerCase());
  if (!allowedJwtRoles.includes(role)) throw new SupabaseContextError('JWT_INVALID', 'authorization token role is invalid');
  const actorUserId = normalizeUuid(claims.sub, 'JWT sub', 'JWT_INVALID');
  return Object.freeze({ ...claims, sub: actorUserId });
}

function bearerToken(headers) {
  const value = headerValue(headers, 'authorization').trim();
  const match = value.match(/^Bearer\s+([^\s]+)$/i);
  if (!match) throw new SupabaseContextError('AUTHORIZATION_REQUIRED', 'a Bearer token is required');
  return match[1];
}

export function createSupabaseSessionCheck(baseUrl, apiKey, request = fetch) {
  const url = baseUrl ? new URL('/auth/v1/user', baseUrl) : null;
  return async ({ token, claims }) => {
    if (!UUID.test(claims.session_id ?? '')) return false;
    const headers = { Authorization: `Bearer ${token}` };
    if (apiKey) headers.apikey = apiKey;
    const unavailable = () => new SupabaseContextError('FINE_SESSION_UNAVAILABLE', '账号服务暂不可用', 503);
    if (!url) throw unavailable();
    const response = await request(url, {
      headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4000),
    }).catch(() => { throw unavailable(); });
    if (response.status === 401 || response.status === 403) return false;
    if (!response.ok) throw unavailable();
    const user = await response.json().catch(() => { throw unavailable(); });
    return user?.id === claims.sub && Boolean(user?.email_confirmed_at);
  };
}

export function createSupabaseSessionRevocation(baseUrl, apiKey, clientId, request = fetch) {
  const endpoint = new URL('/auth/v1/logout?scope=local', baseUrl);
  const tokenEndpoint = new URL('/auth/v1/oauth/token', baseUrl);
  const options = () => ({ method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4000) });
  const revoke = (token) => request(endpoint, {
    ...options(), headers: { Authorization: `Bearer ${token}`, ...(apiKey && { apikey: apiKey }) },
  });
  async function ended(response) {
    if (response.ok) return true;
    if (response.status !== 403) return false;
    const error = await response.json().catch(() => null);
    return error?.code === 'session_not_found' || error?.error_code === 'session_not_found';
  }
  return async (access, refresh) => {
    try {
      if (access) {
        const result = await revoke(access);
        if (await ended(result)) return true;
        if (result.status !== 401 && result.status !== 403) return false;
      }
      if (!refresh || !clientId) return !access && !refresh;
      const result = await request(tokenEndpoint, {
        ...options(), headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId }),
      });
      if (!result.ok) {
        const error = await result.json().catch(() => null);
        return result.status === 400 && ['invalid_grant', 'refresh_token_not_found', 'session_not_found']
          .includes(error?.error ?? error?.code);
      }
      const grant = await result.json();
      return typeof grant?.access_token === 'string' && await ended(await revoke(grant.access_token));
    } catch {
      return false;
    }
  };
}

/**
 * Resolve a verified Supabase user and active OKK Lab team into StorageContext.
 * `resolveTeamAccess` should call the control-plane RPC or an equivalent
 * server-side query and return team_status, membership_status, role, plan_key,
 * entitlement_status, and optionally expires_at.
 */
export async function resolveSupabaseStorageContext({
  headers = {},
  teamId,
  requestId,
  sourceIp,
  secret,
  issuer,
  audience,
  now = Date.now(),
  clockSkewSeconds = 30,
  requiredRoles = DEFAULT_ROLES,
  requiredPlan = null,
  allowedEntitlementStatuses = DEFAULT_ENTITLEMENT_STATUSES,
  checkSession,
  resolveTeamAccess,
  resolveTeamId,
} = {}) {
  if (typeof resolveTeamAccess !== 'function') {
    throw new SupabaseContextError('TEAM_ACCESS_RESOLVER_MISSING', 'team access resolver is required', 500);
  }
  const token = bearerToken(headers);
  const claims = verifySupabaseJwt(token, { secret, issuer, audience, now: Math.floor(Number(now) / 1000), clockSkewSeconds });
  if (checkSession && !await checkSession({ token, claims })) {
    throw new SupabaseContextError('FINE_SESSION_ENDED', 'OKK 账号会话已结束，请重新登录');
  }
  const resolvedTeamId = normalizeUuid(
    typeof resolveTeamId === 'function'
      ? await resolveTeamId({ actorUserId: claims.sub, claims })
      : teamId,
    'teamId',
  );
  const access = await resolveTeamAccess({ teamId: resolvedTeamId, actorUserId: claims.sub, claims });
  const normalizedAccess = assertAccess(access, {
    allowedRoles: requiredRoles.map((entry) => String(entry).toLowerCase()),
    requiredPlan,
    now: Number(now),
    allowedEntitlementStatuses: allowedEntitlementStatuses.map((entry) => String(entry).toLowerCase()),
  });
  const context = validateStorageContext({
    tenantId: resolvedTeamId,
    actorUserId: claims.sub,
    requestId: normalizeRequestId(requestId ?? headerValue(headers, 'x-request-id')),
    sourceIp: normalizeSourceIp(sourceIp),
  });
  return Object.freeze({ context, claims, access: normalizedAccess });
}

/**
 * Resolve a team-local OpenLabStock session into the same StorageContext used
 * by the shared PostgreSQL inventory API. The callback owns token-hash lookup,
 * active-user checks, and team membership checks. This function never accepts
 * a user id, role, or entitlement from the browser.
 *
 * Fine OAuth remains the default path. Callers can select this resolver for a
 * team-local password session without introducing a second tenant context.
 */
export async function resolveLabSessionStorageContext({
  headers = {},
  cookieName = '__Host-okk-lab-session',
  teamId,
  resolveTeamId,
  resolveSession,
  requestId,
  sourceIp,
  now = Date.now(),
  requiredRoles = DEFAULT_ROLES,
  requiredPlan = null,
  allowedEntitlementStatuses = DEFAULT_ENTITLEMENT_STATUSES,
} = {}) {
  if (typeof resolveSession !== 'function') {
    throw new SupabaseContextError('LAB_SESSION_RESOLVER_MISSING', 'Lab session resolver is required', 500);
  }
  const token = normalizeLabSessionToken(cookieValue(headers, cookieName));
  const resolvedTeamId = normalizeUuid(
    typeof resolveTeamId === 'function' ? await resolveTeamId() : teamId,
    'teamId',
  );
  const session = normalizeLabSession(await resolveSession({ token, teamId: resolvedTeamId }));
  if (session.expiresAt <= Number(now)) throw new SupabaseContextError('LAB_SESSION_EXPIRED', 'Lab session has expired');
  const normalizedAccess = assertAccess(session.access, {
    allowedRoles: requiredRoles.map((entry) => String(entry).toLowerCase()),
    requiredPlan,
    now: Number(now),
    allowedEntitlementStatuses: allowedEntitlementStatuses.map((entry) => String(entry).toLowerCase()),
  });
  const context = validateStorageContext({
    tenantId: resolvedTeamId,
    actorUserId: session.actorUserId,
    authMode: 'internal',
    requestId: normalizeRequestId(requestId ?? headerValue(headers, 'x-request-id')),
    sourceIp: normalizeSourceIp(sourceIp),
  });
  return Object.freeze({ context, access: normalizedAccess, session });
}

export { DEFAULT_ROLES, DEFAULT_ENTITLEMENT_STATUSES };
